# Soma: technical audit of the live application

Audit date: 26 November 2026. Read-only: no code, schema, data, settings or deployments were changed. The only production access was `SELECT` queries on Supabase, Supabase advisors, and Vercel deployment and error records.

**What was audited:** commit `ac99c7d` (`origin/main`), which Vercel production is running. Your working tree also holds about 91 uncommitted files (an optimisation pass and the V1 backend, migrations 0030 to 0033). **None of that is live.** Section 12 says which findings it covers.

**Labels:** **Confirmed** = seen in code and in production evidence (or in code with no other possible reading). **Likely** = code supports it and evidence points to it, but one link is unproven. **Potential** = code allows it; no evidence it has happened.

---

## 0. Read this first

| # | Finding | Status |
|---|---|---|
| 1 | Deleting a project that has a linked Studio project **destroys its scenes, videos and compilations, then fails**. Projects 38 and 46 are in that state. Projects 35, 41, 42, 43 and 47 would suffer the same. | Confirmed |
| 2 | Projects "disappear" because **one failed R2 file check fails the whole list request**, and the page then shows the empty "Create your first project" screen. | Confirmed |
| 3 | **16 of the 19 generations marked failed have a finished video stored.** A race overwrites success with failure. | Confirmed |
| 4 | R2 looks unhealthy: no file has been written to it since 25 Nov 12:58 UTC, reads threw errors today, and new files are landing in Supabase. | Confirmed symptom, cause unknown |
| 5 | Supabase is on the **free plan** with about 1.5 GB in Storage (free allowance is 1 GB). The free plan has no automatic database backups. | Confirmed plan and size; check the billing page for enforcement |
| 6 | Today's two compile failures (project 49): the worker process ended mid-job. | Confirmed what, **not why** (Render logs needed) |

**Until finding 1 is fixed: do not delete projects 35, 41, 42, 43 or 47, or any project that has B-roll overlays, Character B-roll items or a Studio link.**

---

## 1. Architecture and how it connects

```
Browser (React client pages, plain fetch, setInterval polling)
   │  Supabase session cookie
   ▼
Vercel: Next.js 15 App Router (functions in iad1, US East)
   │  middleware: auth check for pages      API routes: auth check each request
   ├─ Drizzle + postgres.js ──────────► Supabase Postgres (eu-west-3, Paris)
   ├─ object-store layer ─────────────► Cloudflare R2  and/or  Supabase Storage
   ├─ Anthropic API (analysis, prompts)
   └─ useapi.net (Google Flow): video submit from the Generate route
                     ▲ shared database rows = the job queue
Render: one Node worker (512 MB), single-instance lock
   ├─ main loop, every 5 s, strictly one step after another:
   │     prompt task → queued generations → poll generations → one compilation
   ├─ B-roll loop (overlay preparation, Character videos)
   └─ Studio loops (image analysis, image generation)
```

- **No message queue.** Web and worker communicate only through status columns (`video_generations.status`, `prompt_generation_tasks.status`, `video_compilations.status`).
- **Frontend:** pages under `src/app` (`/video-projects`, `/video-projects/new`, `/video-projects/[id]` breakdown, `/broll`, `/screens/[n]`, `/composition`, `/compile`, `/review`, `/studio/*`, `/broll/*`, `/admin/*`). No data-fetching library or shared cache; each page fetches for itself. One context (`ProjectContext`) shares the project across scene pages.
- **Auth:** Supabase Auth cookie. `src/middleware.ts` guards pages (6 s timeout, then redirect to `/login`). API routes call `getUser()`. **There are no roles and no ownership checks:** any signed-in user can read, edit and delete any project and use the admin endpoints (`src/lib/api-auth.ts`). This is deliberate per the code comments.
- **Database access** uses the `postgres` role, which bypasses Row Level Security. RLS is therefore not what filters data.
- **Deployment:** two Vercel projects (`slice-automation` and `slice-automation-lhha`) both auto-deploy `main`. Only `slice-automation` showed user traffic errors. `render.yaml` says the worker builds branch `deploy`, which is 44 commits behind `main`; the worker's reported features suggest it runs newer code. **Verify the Render branch.**

## 2. Project-to-video lifecycle (as deployed)

1. **Create** (`/video-projects/new`): image upload (`/uploads/init`, direct upload), `POST /video-projects`; thumbnail made after the response.
2. **Breakdown:** the page auto-calls `POST /analyze` (Claude, up to 60 s) when there are no scenes. The user edits (`PUT /breakdown`) and approves (`/approve-breakdown`).
3. **B-roll selection** (optional, feature flag).
4. **Scene 1:** write or edit the prompt, then `POST /screens/1/generate`. This **calls the video provider inside the web request**. If the provider answers with a video, the web function downloads and stores it; otherwise the worker polls the job.
5. **Approve Scene 1:** queues a creative-brief task and one prompt task per remaining scene. The worker writes them **one per 5-second pass, across all projects**.
6. **Other scenes:** videos are queued by "Generate all" or generated per scene. The worker submits and polls them one after another.
7. **Review and approve** each scene (`video_screens.approved_generation_id`). Editing a prompt withdraws that approval.
8. **Composition** (optional): B-roll overlays positioned on scenes.
9. **Compile:** `POST /compilations` saves the chosen generation per scene; the worker joins them.
10. **Review and export:** signed URL to watch; download is streamed through a web function.

## 3. Database and storage

**Core tables:** `video_projects` → `video_screens` (deleted scenes kept with a non-positive `screen_number`) → `screen_prompt_versions` → `video_generations`; `video_compilations` + `compilation_scene_selections`; `prompt_generation_tasks`; overlays (`video_overlays`, `video_compilation_overlays`); `studio_*`; `broll_*`; `storage_objects` (says which provider holds each file).

**Size:** 21 MB database, 36 projects, 4 owners, 224 active scenes, 320 generations. Core tables are indexed. Server-side query times are low (about 1 to 24 ms average), so slowness is not the query engine.

**Foreign keys to `video_projects`:** none cascade except `project_testers`. Deletion order is handled by hand in application code.

**Storage:** writes go to the provider chosen by environment variables, with a silent fallback to Supabase when an R2 write fails; reads follow `storage_objects` and fall back to the other provider. Registry holds about 1.1 GB of uploads and 1.7 GB of videos on R2; Supabase Storage holds about 1.1 GB of videos and 0.4 GB of uploads. Deleting a project does not delete its files.

## 4. Frontend API and data-fetching map

| Screen | On load | Polling | Problems |
|---|---|---|---|
| Projects | `GET /video-projects` | none | Every project, every column; no status check |
| Breakdown | project + prompt-tasks; auto `POST /analyze` | 4 s while tasks or generations run | Fetches the heavy project twice a tick at times |
| B-roll | project, selection, whole library, packs | 4 s while Character work runs | Large reads for a few thumbnails |
| Scenes `[n]` | project (layout), scene-data, video URL, deleted scenes, selection, composition | scene-data 5 s; project 4 s while a prompt is written | Composition read signs every clip |
| Composition | `POST /overlays/populate` + composition | **4 s, and the poll writes to the database** | Locked write every tick |
| Compile | project, compilations, overlays | compilations 5 s while running | Project fetched only for scene list |
| Review | project, compilations, then video URL | 5 s while running | Waterfall |
| Studio | project, selection, all packs and all assets | `/studio/config` **every 30 s forever**; batches 3 s | Constant background reads |
| Admin dashboard | dashboard | 30 s | |

Common to all: middleware and each API route both call Supabase Auth; most pages ignore non-OK responses; intervals are not paused when the tab is hidden; no request has a timeout or abort on navigation.

Polling only reflects state. Generation and compilation run in the worker and **continue when the browser is closed**, with one exception: a generation started by the Generate button runs inside the web request (see R4). Reducing frontend polling does not affect processing.

## 5. Workers and jobs

| Work | Where | Concurrency | Retry and recovery |
|---|---|---|---|
| Analysis | web request | per request | user retries |
| Prompt tasks | worker main loop | **1 per pass, global** | stale "processing" returned to pending at startup |
| Video submit | web request, or worker for queued rows | sequential, no claim | 429 → back to queued with no backoff |
| Video polling | worker main loop | sequential, downloads inline | no maximum job age |
| Compilation | worker main loop | 1 at a time | interrupted → marked failed at startup (good) |
| Overlay / Character | B-roll loop | 1 | claim and stale-claim recovery (good) |
| Studio | Studio loops | 1–4 | claims, budgets, recovery (good) |

The Studio and B-roll code is noticeably more careful than the core video loop.

---

## 6. Issue A: projects do not consistently appear

### A1. One failed R2 check fails the whole list (Confirmed, backend + frontend)
- **What:** the list request returns an error; the page shows no projects or the "Create your first project" screen. A refresh later works.
- **Where:** `src/app/api/v1/video-projects/route.ts` → `storage.signedReadUrls('uploads', …)` for original images; `src/lib/object-store/index.ts` (`signedReadUrls` calls `r2.head` for every R2 file inside `Promise.all` with no catch); `r2-provider.ts` `head` throws on any non-404 error; `src/app/video-projects/page.tsx`.
- **Why:** thumbnail signing is wrapped in a catch, but when it fails every project falls through to the second signing call, which is **not** wrapped. One bad HEAD out of about 25 rejects the request. The page does `fetch().then(r => r.json())` with no `r.ok` check; an empty error body throws, the catch sets `loading=false`, and the list stays `[]`, which renders as "you have no projects".
- **Evidence:** Vercel runtime errors for `/api/v1/video-projects`, today 12:27, 12:28, 12:37, 13:33, 17:43 UTC: `Failed to read metadata of uploads/….png from R2: UnknownError`, stack `head → signedReadUrls → video-projects/route`. Vercel only retained errors for 7 days; this group first appears today.
- **Impact:** users think their work is gone.
- **Fix:** a thumbnail failure must never fail the list (catch per file, return `null` image); do not HEAD per file on a list; on the page check `r.ok`, show "Couldn't load, Retry", never the empty state on error.
- **Files:** the route, `object-store/index.ts`, `video-projects/page.tsx`. **Risk:** low.

### A2. Requests that hang for 300 seconds (Confirmed symptom, cause unproven)
- **Evidence:** `Task timed out after 300 seconds`, 10 times, 3 users, 3–26 Nov, on `/video-projects/[id]`, `/screens/[n]/scene-data`, `/broll-selection`, `/studio/projects`. These routes mostly just read the database.
- **Impact:** a screen stays on its skeleton until the user refreshes.
- **Likely candidates (unproven):** `src/db/index.ts` uses the transaction pooler (port 6543) without `prepare: false`; no client query timeout; connections going stale after a function is frozen; up to 10 connections per function instance against 60 database connections.
- **Needed:** function logs at the moment of a timeout (Vercel Hobby keeps 1 hour; use Pro or a log drain) and Supabase pooler logs.
- **Fix:** request and statement timeouts, `prepare: false`, fail fast with a retryable error. **Files:** `src/db/index.ts`. **Risk:** low to medium; test under load.

### A3. Other weaknesses on the same path (Potential)
- A 401 or a 6 s auth timeout returns `{error}`; the page stores it as the project list and `projects.filter` crashes.
- No caching or retry: one transient error is shown as final.
- No pagination and `select *` (including full scripts) for every project: fine at 36, degrades later.
- Ruled out: **RLS and user filtering.** The list is not filtered by user and the connection bypasses RLS.

### A4. Related bug found on this screen (Confirmed)
Every project's **Owner column shows the person looking at it** (`ownerEmail: user.email` in the route). Low risk to fix.

## 7. Issue B: video compilation failures

### The path
Compile page sends `{scenes: approved generation per scene, knownSceneIds}` → route validates (2–10 scenes, ownership of rows, completed, FFmpeg limit of 6 when a clip lacks a media id), locks the project, refuses a second active compilation (also a unique index), inserts the row and selections, snapshots overlays → worker claims it → **all clips have media ids:** useapi.net concatenate (base64 in JSON, held in memory several times) **else** FFmpeg on downloaded files → overlays composited if any → upload → `completed` with the next version number → pages poll every 5 s; Review requests a signed URL.

**Good already:** earlier versions are never touched by a failure; one active compilation per project is enforced; interrupted jobs are not silently re-run.

### History: 16 failed of 36 (Confirmed from production rows)
| Count | Error | When | State today |
|---|---|---|---|
| 12 | clip "missing its media ID" (projects 15, 18; users retried up to 9 times) | 5–6 Nov | Addressed since (FFmpeg fallback, media id now saved). No recurrence |
| 2 | same, older wording, job waited hours | 4 Nov | Same |
| **2** | **"The worker restarted while this compilation was running"** | **today 13:28 and 13:30, project 49** | **Open** |

### B1. Today's failures (Confirmed event, cause NOT established)
- **Evidence:** compilations 47 and 48 (5 clips, all with media ids, no overlays, 15.6 MB of source clips) each ended after 51–54 s. The current worker process started at about 13:31:47 UTC, the same second compilation 48 was marked failed. No web deployment happened today. Successful concat jobs normally take 36–52 s, so the process died around the time the response is received or uploaded.
- **Also different today:** project 49's clips were stored in Supabase, not R2 (finding 4). Whether that is related is unknown.
- **Hypotheses, none proven:** (a) out of memory on the 512 MB instance (clips are small, so this is less likely on size alone); (b) manual restarts or redeploys while someone was changing R2 settings; (c) an unhandled error ending Node (there is no `unhandledRejection`/`uncaughtException` handler).
- **Collect:** Render **Events** for 26 Nov 13:25–13:35 (it says "ran out of memory", "deploy" or "exited"), Render logs for `[compilation]` and `[memory]` lines for jobs 47 and 48, and the worker's storage variables.
- **Then:** project 49 can be compiled again once the cause is known; its approved clips are intact.

### B2. Fragility in the code (Confirmed in code; Potential as causes)
| What | Where | Impact | Fix | Risk |
|---|---|---|---|---|
| Concatenate `fetch` has no timeout | `worker/compilation.ts` | A hung call freezes generation polling for **every** project | Timeout; move compile to its own loop | Low–medium |
| Whole response parsed as JSON then decoded in memory | same | Memory spike on long videos | Stream to a file | Low |
| No retry and no FFmpeg fallback when concatenate returns an error | same | One provider blip = failed compile | Retry once, then fall back (≤6 clips) | Medium |
| FFmpeg runs synchronously (`spawnSync`) | `worker/ffmpeg-utils.ts` | Worker does nothing else meanwhile (it does have a kill timeout) | Async process | Medium |
| A compilation does not know approvals changed after it was queued | compile path | A finished video built from replaced clips is shown as current | Snapshot key and "stale" flag | Medium (migration) |
| Raw provider errors shown to users | same | Confusing messages | Map to plain messages | Low |

---

## 8. Reliability and data integrity

### R1. Failed delete destroys project contents (Confirmed, **highest priority**)
- **Where:** `DELETE` in `src/app/api/v1/video-projects/[id]/route.ts`.
- **Why:** deletes run one by one with **no transaction**. `studio_projects`, `video_overlays` and `character_broll_items` reference the project and are never handled, so the final delete fails after compilations, generations, prompts and scenes are already gone.
- **Evidence:** Vercel error `violates foreign key constraint "studio_projects_video_project_id_fkey" … id=46`. Projects **38 and 46** have an approved breakdown, 0 scenes, 0 generations, 0 compilations and a Studio link (46 matches the log; 38 is the same pattern). Exposed today: **35** (overlay), **41, 42, 43, 47** (Studio link and/or Character items).
- **Impact:** permanent loss of approved work. Any signed-in user can trigger it on any project.
- **Fix:** wrap in one transaction and handle every referencing table, or better, soft-delete (archive). **Files:** that route. **Risk:** low for the transaction.
- **Recovery for 38/46:** database rows are gone and the free plan has no automatic backup. The video **files were not deleted**, so clips may be recoverable from storage by their key prefixes. Check before any storage cleanup.

### R2. Successful videos marked failed (Confirmed)
- **Where:** `pollInFlightGenerations` in `src/worker/index.ts`; `submitQueuedGeneration` / `submitVideoGeneration` in `src/services/video-workflow.ts`.
- **Why:** the poller reads a row while the submit path is still storing the file (row is `processing`, no path yet). The provider says "completed" with no URL, so the poller writes `failed`, **without checking the row has since changed**. Whichever write is last wins.
- **Evidence:** 41 rows carry "Video completed but URL was not returned by provider"; 25 ended `completed` (error never cleared) and **16 ended `failed` although they have a stored file and media id**. Total failed generations: 19.
- **Why no URL (Likely):** `pollJob` looks for `media` at the top of the response; the provider's job endpoint documents it under `response.media`. If so, polled jobs can never deliver a URL. Confirm from the worker's `[useapi] pollJob response` log lines.
- **Impact:** users regenerate and pay again; the real failure rate is far lower than shown.
- **Fix:** update only if the status is still what was read; never fail a row that has a file; claim rows before submitting; correct the response parsing after confirming. Then, **with your approval**, correct the 16 rows.
- **Files:** `worker/index.ts`, `video-workflow.ts`, `providers/useapi/provider.ts`. **Risk:** medium (core loop); testable.

### R3. Duplicate paid generations (Confirmed duplicates; path Likely)
- Three pairs of the same scene and prompt version created 11–13 s apart.
- `/generate` has no de-duplication; "Generate all" checks then inserts without a lock.
- **Fix:** database-level guard on active jobs per scene and prompt. **Risk:** medium (must still allow deliberate extra takes).

### R4. Paid job can be lost with no record (Potential)
`submitVideoGeneration` calls the provider **before** inserting a row, inside a web request (generations: median 44 s, 90th percentile 208 s; limit 300 s). A timeout, crash or closed function loses the job and the charge. **Fix:** insert first, submit from the worker. **Risk:** medium.

### R5. Other risks (Potential unless stated)
| Risk | Where | Impact | Fix |
|---|---|---|---|
| Worker dies mid-submit: row stuck `processing` with no job id, never recovered | worker + workflow | Permanent spinner | Recover as "unknown, confirm retry" |
| Jobs `processing` over 2 h are re-queued even with a job id | `recoverStaleTasks` | Second charge | Re-poll instead |
| Pending job polled forever | poll loop | Stuck scene | Maximum age |
| Approve accepts any generation of the scene, including failed | approve route (Confirmed in code) | Compile refused later | Require completed |
| Shared workspace, no locking on edits | all edit routes | Two people overwrite each other | Version check on save |
| One-click permanent delete by any user | projects page | Loss | Soft delete |
| Brief task is queued again on each Scene 1 approval | approve route | Repeated Claude work | Idempotent queueing |
| No database backups on the free plan | Supabase | Unrecoverable loss | Paid plan with backups |
| Whether anyone can sign up is unverified; every account has full access | Supabase Auth settings | Exposure | Confirm sign-ups are off |

Advisors: 26 tables with RLS and no policy (they are closed to the public API, which is safe) and leaked-password protection is off.

---

## 9. Performance and throughput

Current volume is small (busiest hour: 23 generations). **Today, lost and repeated work costs more approved videos than raw speed.**

| Bottleneck | Evidence | Fix | Files | Risk |
|---|---|---|---|---|
| Web functions in US East, database in Paris | deployment region `iad1`, database `eu-west-3`. Every sequential query pays a transatlantic round trip (typically 70–90 ms; not measured here) | Run functions in the Paris region | Vercel setting | Low; verify other latencies |
| Project route does many sequential steps plus an auth call | `video-projects/[id]/route.ts` | Parallelise, select needed columns | route | Low |
| One worker loop does everything in series | `worker/index.ts` | Separate loops; bounded parallel polls and downloads | worker | Medium |
| One prompt per pass for all projects | `processPromptTasks` (`break`) | Bounded concurrency | worker | Medium (API limits) |
| Generate button holds a request for the whole generation | R4 | Queue and return | route, workflow | Medium |
| Heavy repeated reads and a write every 4 s | section 4 | Narrow status endpoint, stop writing on read | pages, overlays | Medium |
| Downloads proxied through a web function | download route | Redirect to signed URL with attachment header | route | Low |
| Signing every library clip and per-file R2 HEADs | library, composition, list | Paginate, skip HEAD | object-store | Low–medium |

Local measurements from an earlier optimisation pass (request counts and sizes, not production timings) are in `docs/api-optimisation-report.md`.

## 10. Several projects at once

**It works at today's volume but is not reliable under contention.**
- Different projects' rows do not corrupt each other; compilation has proper locking.
- But all projects share **one worker doing one thing at a time**: one slow download, hung concatenate or FFmpeg run delays everyone's polling, and prompts are written one at a time.
- There is a single worker instance by design (lock), so more instances will not help without changing job claiming.
- Provider "busy" responses re-queue immediately with no backoff.
- 512 MB is shared by video, compilation, B-roll and image analysis. A crash interrupts all of them together.
- No heartbeat or alert for the core video loop, so a stopped worker is noticed by users first.

## 11. Prioritised recommendations

**Now, without code (today)**
1. Stop deleting projects, at least 35, 41, 42, 43 and 47 and any with B-roll or a Studio link.
2. Find out why R2 stopped accepting writes (Cloudflare dashboard: billing, token, status; storage variables on both Vercel projects and Render).
3. Check the Supabase usage and billing page; move to a paid plan for backups and headroom.
4. Pull Render events and logs for 26 Nov 13:25–13:35.
5. Confirm Supabase sign-ups are disabled.

**P0: protect work and trust (small, separate releases)**

| Order | Change | Risk |
|---|---|---|
| 1 | Make delete transactional (or archive) | Low |
| 2 | Project list never fails on storage; page shows error with Retry | Low |
| 3 | Stop the poller overwriting successful generations; then repair the 16 rows with approval | Medium |
| 4 | Concatenate timeout and a crash handler that logs the cause | Low |

**P1: reliability** — fix poll parsing (after confirming), de-duplicate generation, queue generation instead of running it in the request, database timeouts and `prepare: false`, compile retry/fallback and its own loop, monitoring and alerting (log retention longer than 1 hour).

**P2: speed** — move functions next to the database, parallel worker loops, narrow reads and quieter polling, pagination, direct downloads.

**P3: product** — V1 approval workflow and the new design.

Each P0 should ship alone, with tests, so a regression is easy to find and undo.

## 12. What the uncommitted work already covers

| Finding | Covered in the working tree? |
|---|---|
| R1 delete data loss | **No** |
| A1 list failure | **No** (list is paginated, but the same uncaught signing call remains) |
| A2 database timeouts | **No** |
| R2 race, R3, R4 | Yes, by the new job system (queued submits, claiming, response parsing) |
| Separate worker loops, concatenate timeout and fallback, stale compilations | Yes |

**Do not deploy that work as the fix for these issues.** It is large, needs four migrations (0030–0033), changes the approval workflow users know, has not been run against the real provider, and the current UI was not built for it. Recommended: fix P0 on top of `main` in small releases, then stage the V1 work separately.

## 13. Not verified, and what is needed

| Unknown | Needed |
|---|---|
| Why the worker ended today | Render events and logs |
| Why R2 fails | Cloudflare dashboard, environment variables |
| Cause of 300 s timeouts | Longer log retention, pooler logs |
| Render branch and region; web environment variables | Dashboard access |
| Real provider job response shape | Worker log lines |
| Real page-load timings | Browser traces or monitoring |
| The V1 design handoff | You mentioned you will provide it. Only the older design-system notes in `docs/design-system-handoff/` were seen, so UX intent was not assessed against the application |
