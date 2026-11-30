# API request audit (read-only)

Method: every frontend call site (`fetch`, `api()`, `post()`, `patch()`, intervals) was traced to its route and the route's queries. **Timings were NOT measured**: the local QA stack no longer exists and Vercel keeps only 1 hour of runtime logs on this plan. So "impact" below is reasoned from what each request executes, and must be confirmed with timings before changing anything.

## 0. Applies to every screen
| Item | Evidence | Issue |
|---|---|---|
| Page navigation | `src/middleware.ts` calls `supabase.auth.getUser()` for every page route | A network call to Supabase Auth before every page render |
| Every API route | `requireUser()` / inline `createClient()+getUser()` (`api-auth.ts`, all routes) | The same remote Auth call again per request; a page that sends 5 requests pays it 5 times |
| Overlay routes | `overlayGuard` -> `requireProject` does `select *` on the project row, then the route often reads the project again | An extra full-row query per request |

## 1. Screen to API inventory
Legend: R = required on load, I = after interaction, B = background, ? = unnecessary/potentially unnecessary.

| Screen | Component | Endpoint | Trigger | Backend work | Class | Issue |
|---|---|---|---|---|---|---|
| Projects list | page | GET /video-projects | mount | `select *` of ALL projects (full scripts, JSON), screens count query, thumbnail signing (batched), refresh writes for non-R2 images | R | Unbounded, returns every column; refreshed on every visit |
| New project | ImageUpload | upload init/complete + POST /video-projects | interaction | create row, thumbnail | I | fine |
| Details (Breakdown) | page | GET /video-projects/{id} | mount | project + all screens (`select *`), URL cache/sign, ALL prompt versions rows, ALL generation rows, prompt tasks, incompleteScenes | R | Heavy; the same route is the poll |
| | page | GET /prompt-tasks | mount (parallel) | project row (existence check) + all task rows (`select *`) | R | Existence read is redundant |
| | page | POST /analyze | auto when 0 scenes | Claude call | R once | guarded by a ref; ok |
| | page | tasks (+project) | 4 s poll while tasks/gens active | as above | B | When gens are active it fetches BOTH each tick |
| | page | GET /broll-selection | after approval (redirect probe) | auth, guard, selection, previews signing | ? | Used only to see "is the feature on", then the B-roll page fetches it again |
| B-roll landing | useBrollSelection | GET /video-projects/{id} | mount | the heavy project route | ? | Used only for `name` |
| | useBrollSelection | GET /broll-selection | mount | selection, scenes, signing previews | R | duplicate of the probe above |
| | page | GET /broll | mount | WHOLE library, categories, brands, signing every clip | ? | Used for 4 thumbnails + picked clip URLs |
| | page | GET /studio/packs, GET /packs/{first}/assets?limit=4 | mount | pack list + 4 signed thumbs | ? | Only decorative thumbnails; 2 requests in series |
| Generic picker | GenericSelect | GET /broll, GET /broll/categories | mount | as above | R | Re-fetched although the landing just fetched it |
| Character picker | CharacterSelect | GET /studio/packs; assets for EVERY pack (limit 200, paged); POST /broll-selection/recommendations | mount | signing thumbs for every image; recommender (stored answer reused if script unchanged) | R (recommended) / ? (all packs) | All packs loaded up front (recommended first since PR #32) |
| Scenes `[n]` | layout | GET /video-projects/{id} | mount | heavy project route | R | |
| | page | GET /screens/{n}/scene-data | mount and every scene switch | joins prompt/generation rows | R | |
| | page | GET /screens (deleted list) | mount | requireProject + deleted scenes | ? | Needed only when Undo / deleted scenes is opened |
| | page | GET /screens/{n}/video?generationId | after scene-data | signing one video | R | Sequential after scene-data; could be returned by it |
| | useCharacterProduction | GET /broll-selection + GET /composition | mount and every scene switch | composition = screens `select *`, ALL generations `select *`, overlays, titles, signs EVERY scene clip and overlay asset, two worker-status reads, listItems | ? | Scenes needs only the Character items + readiness, not the whole timeline |
| | same | both again | 4 s poll while Character work is active | as above | B | Heavy read per tick |
| | page | scene-data | 5 s poll while a generation is pending | | B | |
| | page | project | 4 s poll while a scene is being written | | B | |
| Composition | page | POST /overlays/populate then GET /composition | mount | populate: project lock + selection + overlays + spans + (unconditional) `write(broll_selection)`; composition as above | R | |
| | page | populate + composition | 4 s poll while anything is preparing/generating | | B | A write transaction under the project lock every 4 s |
| | LibraryPicker | GET /broll | open | | I | ok (conditional render) |
| Compile | page | GET project, GET /compilations, GET /overlays | mount | | R / ? | /overlays fetched only to count overlays; project only for scenes |
| | page | /compilations | 5 s poll while running | | B | ok |
| Review | page | GET project, GET /compilations, then GET /compilations/{c}/video | mount | | R | project fetched for scene count; signed URL waits on the list (waterfall) |
| | page | /compilations | 5 s poll while running | | B | ok |
| B-roll library | broll/page | GET /broll, /categories, /feedback | mount | full library + signing | R | |
| Studio | ProjectFlow | GET /studio/config | mount + every 30 s, always | worker-status read + budget read | B | Polls forever, even when the user is on a step that does not need it |
| | ProjectFlow | packs + all assets of all packs (limit 60 paging) | step 2 | | R | |
| | RepositoryView | asset refresh | 5 s while analysis pending | up to 20 requests per tick | B | |
| Admin dashboard | page | GET /admin/dashboard | mount + 30 s | | B | polls while open |

## 2. Unnecessary / duplicate requests (code-evidenced)
1. Heavy `GET /video-projects/{id}` used only for a name (B-roll landing) or a scene count (Review, Compile).
2. `GET /broll-selection` twice in a row (redirect probe on Details, then B-roll page).
3. `GET /composition` from the Scenes screen, on entry, on every scene switch and every 4 s while Character work runs, only to read Character items and readiness.
4. `GET /broll` whole library on the landing page for 4 thumbnails; fetched again by the Generic picker and the Composition picker.
5. `GET /screens` (deleted scenes) on every Scenes mount.
6. `POST /overlays/populate` repeated every 4 s on Composition while busy; it writes `broll_selection` every time even when nothing changed.
7. `/studio/config` every 30 s regardless of the Studio step.
8. Details poll fetches both tasks and the project every tick when videos are generating.
9. Auth check duplicated: middleware + each API route.

## 3. Can be deferred
Deleted-scenes list (until Undo opens); landing-page pack/clip thumbnails (after first paint, or from a small endpoint); scene video signed URL (return with scene-data); Studio config (only on the steps that gate on it); recommendations (already stored, but start them only when the picker opens).

## 4. Caching / dedup opportunities
Short-lived shared client cache for `/video-projects/{id}`, `/broll`, `/broll/categories`, `/studio/packs` (stale-while-revalidate within a session); one lightweight "project summary" endpoint (name, scene count, flags); a Character-only read for Scenes; verifying the Supabase session locally (signed JWT) in middleware/routes instead of a network `getUser()` on each call; skipping the `broll_selection` write in populate when unchanged; selecting only needed columns in project/screens/generations reads.

## 5. Bottlenecks (separated; NOT measured)
- Network/auth latency: one Supabase Auth round trip per request, multiplied by request count per screen. Likely a large share of "everything feels slow", especially Scenes (about 6 requests on entry) and the B-roll landing (about 5).
- Backend/database: `/composition` and `/video-projects/{id}` read whole tables for a project (all generations/prompt versions, `select *`) and are polled; `/broll` is unbounded.
- Frontend rendering: library grids with many `<video>` elements (lazy-loaded since PR #32 for the Generic picker only); landing/Studio pickers load every pack image.
- External providers: Higgsfield/Flow generation time is outside the app; only Claude (`/analyze`, recommendations, motion prompt) is called synchronously, and only on explicit actions or once per project.

## 6. Proposed plan (impact vs risk)
1. Measure first: add per-route timing logs (server) and record per-screen request counts in a real session (read-only instrumentation, then decide).
2. Low risk, high value: lightweight summary read for name/scene count; Character-only read for Scenes; defer deleted-scenes; drop the redundant broll-selection probe.
3. Medium risk, high value: local JWT verification instead of per-request `getUser()` (touches auth; needs care with revocation).
4. Medium: shared client cache with short TTL; bound `/broll` (limit + thumbnails endpoint).
5. Low: skip unchanged `broll_selection` write; narrow selected columns; gate `/studio/config` polling.
No workflow, provider or schema change is needed for any of these.
