# Soma stabilisation: final review and release preparation (27 November 2026)

**Nothing is committed, pushed or deployed. No production data, settings or files were changed. No production SQL was run.**

Your request asked both to organise commits (section 12) and not to commit (final restriction). I did not commit. The commits are prepared as six patch files with exact commands (section 10).

| | |
|---|---|
| Code under review | `/Users/priyansh/Desktop/soma-stabilisation`, branch `stabilisation/nov-2026`, base `ac99c7d` (= `origin/main`), uncommitted |
| Release patches | `docs/stabilisation-release/01…06.patch` (64 files, +2076 / −630). They apply cleanly to `ac99c7d` and reproduce the branch exactly |
| Original folder | All 99 original changed or untracked files match the recorded checksums. Only documents under `docs/` were added there |
| Not included | Anything from V1. No migration, schema, dependency or `ugc-skill.ts` change |

## Read before releasing

1. **Public sign-ups are still enabled.** Unresolved (section 6).
2. **The production worker holds no single-instance lock** (queried 26 Nov: no advisory lock at all while the worker was alive). The old code does not claim jobs, so two overlapping workers can submit twice. The new code claims atomically.
3. **In the default submit mode a worker restart still loses in-flight answers.** The provider holds each submit open for 45–90 s. All generations now go through the worker, so a restart in that window leaves the take as "could not confirm" (never re-sent, possibly charged). Shutdown now waits up to 25 s. `VIDEO_SUBMIT_ASYNC=true` shrinks the window to seconds; it is **off** because it has not been tried against the real service.
4. **Release only when no generation is active** (section 11).

---

## 1. Audit findings: final status

Statuses: **FV** fixed and locally verified · **FNR** fixed, not verified against real services · **P** partially fixed · **U** unresolved · **M** requires manual infrastructure action.

| Finding | Status | Note |
|---|---|---|
| Delete destroys project contents | **FV** | Soft delete; browser-checked |
| Projects 38 and 46 already emptied | **U** | Not recovered. Files should still be in storage |
| One R2 error fails the project list | **FNR** | Verified with a faked R2 |
| Page shows "create your first project" on failure | **FV** | |
| Owner column shows the viewer | **FNR** | Real email lookup not exercised |
| Requests hanging 300 s | **P** | Pooler setting and 60 s limits; cause unproven |
| Project list unpaginated, selects everything | **U** | |
| Finished videos marked failed (race) | **FNR** | |
| Poll reads the wrong response path | **FNR** | Per provider documentation; no real request |
| The 16 wrong records | **M** | Script ready, not run |
| Duplicate paid generations | **FV** | Database row lock, no unique index |
| Paid job lost inside a web request | **FNR** | |
| Worker dies mid-submit, row stuck | **FV** | |
| Stale jobs re-queued (second charge) | **FV** | |
| Pending job polled forever | **FV** | 2-hour limit |
| Approve accepts a failed generation | **FV** | |
| Compile: no timeout | **FNR** | |
| Compile: whole video held in memory | **P** | Streamed to disk; the final upload still loads the file |
| Compile: no retry or fallback | **FNR** | |
| FFmpeg blocks the worker | **U** | Kept synchronous for memory safety |
| Compile ignores approvals changed after queuing | **U** | Needs a migration |
| Raw provider errors shown to users | **P** | Generation and compile fixed; Character and Studio unchanged |
| Why the worker restarted on 26 Nov | **M** | Render events and logs |
| One worker loop does everything in series | **P** | Separate loops; prompts still one at a time; FFmpeg pauses all |
| Composition polling writes every 4 s | **P** | Reads only, writes when something becomes ready; not browser-checked |
| Polling in hidden tabs, no error states | **P** | Main screens done; not every request has a timeout |
| Web functions far from the database | **M** | Region setting |
| Downloads proxied through a function | **U** | |
| R2 writes stopped | **M** | Section 7 |
| Silent fallback to Supabase | **P** | Still falls back (protects the file); now logged as an error |
| Public sign-ups enabled | **U / M** | |
| Any user can use admin endpoints | **U** | By design today |
| No database backups; Storage over the free allowance | **M** | |
| Two people overwrite each other's edits | **U** | |
| Brief task queued again on repeat approval | **U** | |
| Leaked-password protection off | **M** | |

## 2. What this final review found and fixed

| Found | Fix |
|---|---|
| `approve-breakdown`, `brief`, `prompt` (costs an AI call), `unapprove` and feedback accepted deleted projects | Refused with 404 |
| Studio could start paid image jobs for a deleted project; delete did not cancel them | Cancelled on delete; never claimed; Studio actions refused |
| A request racing the delete could queue work | Workers and the compile transaction re-check |
| Admin "Archive" could turn a deleted project visible again | It cannot |
| Admin screen did not distinguish deleted from archived | "Deleted by a user" badge and "Restore" |
| Async submit answers use `jobid`, which was not read | Read |
| Worker restart lost in-flight submissions | Drain on shutdown; optional async mode; accepted job id logged before the database write |
| Nothing showed long-waiting work | `STUCK_WORK` log warning |
| A hung storage upload could hold the compile loop | 5-minute limit |
| Crash report did not name the compilation | Added |
| B-roll category and feedback loads treated errors as data; dashboard swallowed network errors; Studio reads had no timeout | Fixed |
| Scenes error screen lost the sidebar; long badge squeezed the project name | Fixed |
| Recovery SQL could commit an unexpected count | Rewritten and tested |

## 3. Changes and files

| Patch | What it does | Files |
|---|---|---|
| **01 foundation** | Prepared statements off on the transaction pooler; 10-minute connection lifetime; one bad file never fails a signing batch; R2 write fallback logged `R2_WRITE_FAILED`; lock warning; fetch and polling helpers; error component; 60 s limit on slow routes | `db/index.ts`, `db/options.ts`*, `worker/lock.ts`, `lib/object-store/index.ts`, `lib/client/*`*, `components/LoadError.tsx`*, three route files, `db-options.test.ts`* |
| **02 deletion and project list** | Transactional soft delete; guards on mutating routes and Studio; list resilience, error state, owner emails; admin badge and Restore. Contains **guard-only** versions of the generate, generate-all and approve routes | `lib/project-deletion.ts`*, `lib/owner-emails.ts`*, `lib/api-auth.ts`, project, list, admin, feedback, breakdown, brief, prompt, unapprove, analyze, compilations routes, `video-projects/page.tsx`, `admin/dashboard/page.tsx`, `lib/studio/{projects,batches,generation}.ts`, `stability-projects` test* |
| **03 screen reliability** | Retry states; polling pauses in hidden tabs and never overlaps; Composition refresh stops writing; B-roll and Studio error handling | breakdown, scenes, scenes layout, compile, review, composition pages; B-roll pages; Studio components and client; Character hook |
| **04 compilation** | 4-minute timeout; streamed decode, truncated answers rejected; one retry only on a refusal; FFmpeg fallback up to 6 stored clips; upload limit; plain messages; lifecycle logging | `worker/compilation.ts`, `concat-stream.ts`*, `compilation-error.ts`*, `compilation-overlay-run.ts`, two tests |
| **05 generation and worker** | Queue first, worker submits; claim before send; unconfirmed never re-sent; conditional polling; `response.media`; duplicate lock; separate loops, fairness, bounded concurrency; drain; crash and stuck logging | `services/video-workflow.ts`, `generation-polling.ts`*, `job-rules.ts`*, `providers/useapi/provider.ts`, `worker/index.ts`, generate, generate-all, approve routes, two tests* |
| **06 recovery** | Guarded SQL, file checklist, SQL test | `docs/stabilisation-recovery*`, `recovery-sql` test* |

\* new file

**New optional settings:** `VIDEO_SUBMIT_ASYNC` (default off), `VIDEO_SUBMIT_CONCURRENCY` (3), `VIDEO_POLL_CONCURRENCY` (4).
**Behaviour changes to approve:** delete is restorable and the dialog says so; Generate errors appear on the take rather than at once; an unfinished video cannot be approved; Google Flow failure re-encodes with FFmpeg.

## 4. Unresolved

Public sign-ups; no role checks; R2 cause; worker restart cause; 300 s timeouts cause; FFmpeg pauses the worker; stale-approval compilations; no unique index for duplicates; in-flight loss in default submit mode; prompt tasks one at a time; 16 records not repaired; projects 38 and 46; analytics events are still recorded for deleted projects; read-only routes (scene data, history) still answer for a deleted project in an open tab; no linter exists.

## 5. Tests

| Check | Result | Kind |
|---|---|---|
| Full suite | **1474 passed, 0 failed, 55 skipped** (`main`: 1399 passed, 55 skipped) | in-memory PostgreSQL, faked provider and storage |
| TypeScript | **26 errors, identical to `main`**, all in `signed-url-cache-route.integration.test.ts` | local |
| Production build | Passes | local |
| Each release stage on its own | 01: 1400 · 02: 1411 · 03: 1411 · 04: 1419 · 05: 1471 · 06: 1474 passed; 26 type errors and a passing build at every stage | local |
| Migrations / schema | None added; schema file unchanged | local |
| Lint | Not run: no linter configured | n/a |
| Worker smoke | Starts, recovers, submits, shuts down (mock provider, real local PostgreSQL) | local, mock |
| Browser | Projects list, error and Retry, delete; double-click Generate made **one** job; Generate from an old tab after delete refused; admin badge and Restore with all records intact; compile page loads; scenes error and Retry | local, mock |

**Not browser-checked:** composition, review, Studio, B-roll screens, an actual compile; and the last two cosmetic fixes (sidebar on the error screen, name beside the badge).

### The 55 skipped tests
They are skipped in the normal run and **are not counted as passed**. I ran them separately where possible (before the last three small edits, none of which touches database logic):

| File | Count | Why skipped | Separate run |
|---|---|---|---|
| `studio-postgres.concurrency` | 30 | need `TEST_POSTGRES_URL` (local server) | passed |
| `broll-overlays-migration.postgres` | 7 | same | passed |
| `compilation-concurrency.postgres` | 7 | same | passed |
| `studio-migration-0027.postgres` | 7 | same | 6 passed, **1 fails when the four files run together, identically on untouched `main`**; passes with fewer files |
| `compilation-concurrency.integration` | 3 | need `DATABASE_URL` | **cannot run**: its own fixture is broken on `main` too (`original_script` is null) |
| `broll-classification` | 1 | needs the untracked `broll-import/classification.json` | passed with the file |

### Verification levels
- **Real services:** none. Read-only production queries and Vercel metadata were used as evidence only.
- **Real local PostgreSQL:** the opt-in suites, worker and browser smoke, recovery SQL (in-memory engine).
- **Mocks:** all provider, AI, storage and auth behaviour.
- **Blocked:** useapi.net, R2, Anthropic, Supabase Auth, Render, a staging environment.

## 6. Security and authentication (not resolved)

**With sign-ups on**, anyone can create an account using the public key in the browser bundle, confirm their own email, and then:
- read every project, script, character image and video;
- **spend money**: analysis, prompts, video and image generation, compilation;
- delete (hide) any project, delete B-roll, manage Studio packs;
- change the global hook instruction and compression setting;
- see every team member's email (admin dashboard, and **now also the Projects list** because of the owner fix);
- read remaining provider credits and run connection tests.

Evidence of misuse: none. Three accounts exist, all on the team domain.

**Authorisation by group** (every route requires sign-in except `/api/health`; none checks roles):

| Group | Routes | Should be restricted? |
|---|---|---|
| Admin | `/admin/settings` (GET, PUT), `/admin/dashboard`, `/admin/credits`, `/admin/connection-test`, `/admin/feedback`, `/admin/projects/[id]/archive` (includes Restore) | **Yes**: strongest candidates |
| Destructive | `DELETE /video-projects/[id]`, `DELETE /broll/[id]`, category delete, Studio pack and project archive, tester management | Consider |
| Spends money | analyze, prompt, generate, generate-all, compile, Studio batches, retry, regenerate, Character start, B-roll analyse | Safe only if sign-up is closed |
| Everything else | shared workspace by design | No change if sign-up is closed |

**Recommendation:** turn off sign-ups (Supabase → Authentication). A role check for admin routes is a separate, later decision.

## 7. R2 and Render findings

**R2 (cause unknown, not healthy)**
- Last registered R2 write: 25 Nov 12:58:44 UTC. New files on 26 Nov went to Supabase. Reads threw `UnknownError`.
- Vercel's R2 and storage variables were last changed about 17 Nov or earlier, so **a Vercel configuration change does not explain it**.
- The worker reports `r2_ready: true`; that only means variables are present, not that R2 works.
- Registry consistency: every file referenced by a project, video or compilation is registered in R2 or present in Supabase; none is in neither. Whether each R2-registered object still exists was **not** checked.
- Code: an R2 failure never writes an R2 registry row; the file goes to Supabase; if both fail the operation fails. If registration fails after a good R2 write, an unused copy is left in R2.
- **Check:** Cloudflare billing and notices; the API token (revoked, expired, permissions: object read and write on both buckets); bucket names; R2 status for 25–26 Nov; worker logs for `R2 write … failed`.

**Render**
- `render.yaml` says branch `deploy`, but the running worker reports a field (`clipProvider`) that exists only on `main` (added 17 Nov). So it is **built from `main` or later code, not `deploy`**. The exact commit and branch setting are **not confirmed**.
- No advisory lock held: `DATABASE_DIRECT_URL` on Render is probably a pooler URL or missing.
- The repo's `render.yaml` lists no `R2_*` or `STORAGE_*` variables; the dashboard may.

**Vercel (`slice-automation`, names only)**
Present: database, Supabase, `USEAPI_TOKEN`, `ANTHROPIC_API_KEY`, `GOOGLE_FLOW_EMAIL`, `R2_*` (5), `STORAGE_WRITE_PROVIDER`, `STORAGE_WRITE_PROVIDER_BROLL`, `BROLL_OVERLAYS_ENABLED`, `STUDIO_PROVIDER`. Absent: `STORAGE_FAILOVER` (defaults on), `SUPABASE_BUCKET_UPLOADS` (code default). Values were not read. The second project `slice-automation-lhha` was not inspected.

**Confirm manually**
1. Render: branch, auto-deploy on/off, last deployed commit, instance type.
2. Render: `DATABASE_DIRECT_URL` is host `db.<ref>.supabase.co`, port **5432** (or the session pooler).
3. Render: `STORAGE_WRITE_PROVIDER`, `STORAGE_WRITE_PROVIDER_BROLL`, `R2_*`, `STUDIO_PROVIDER`, `BROLL_OVERLAYS_ENABLED` match Vercel.
4. Both Vercel projects: which one the team uses; remove or protect the other.

## 8. Recovery SQL

`docs/stabilisation-recovery.sql` (in the branch; patch 06):
- preview query listing all 16 with state;
- **group A:** 13 on existing scenes (91, 137, 193, 226, 228, 244, 248, 250, 251, 306, 330, 356, 358);
- **group B (optional):** 3 on deleted scenes (258, 261, 352);
- exact ids, status, message, stored path and media id guards;
- if eligible or updated rows differ from the list length, an error is raised and nothing changes;
- running again changes nothing;
- touches no scene, approval, file or compilation.

Tested against a throwaway database (3 tests). **Not run on production.** Before running, complete `docs/stabilisation-recovery-checklist.md`: a stored path is not proof the file exists.

## 9. Staging test plan

**Needs a staging setup that does not exist as far as I know:** separate Supabase project (migrations 0001–0029), separate R2 buckets, a staging worker and web deployment. Steps marked 💰 call paid services: **get approval first**.

| # | Do | Expect |
|---|---|---|
| 1 | Create a project (name, script, image) | Appears in the list with your email as owner |
| 2 💰 | Let the breakdown run | Scenes appear; no duplicate analysis on refresh |
| 3 | Approve the breakdown | Moves to the next step |
| 4 💰 | Write the Scene 1 prompt; Generate | Returns at once; take shows queued/processing, then a playable video. Worker log: `accepted by the provider as job …` |
| 5 💰 | Approve Scene 1; generate another scene | Same; other prompts are written |
| 6 💰 | Double-click Generate | **One** new take; worker log shows one submit |
| 7 💰 | Start a generation, then restart the worker while it is processing. Do once in default mode, once with `VIDEO_SUBMIT_ASYNC=true` | Default, restarted before an answer: after 12 min "could not confirm", not re-sent. Async: the take completes |
| 8 | Check the useapi.net job list for step 7 | **Exactly one** job per take |
| 9 💰 | Approve every scene; Compile | One version, correct order, plays |
| 10 | Set a wrong `USEAPI_TOKEN` on the staging worker; compile 2–6 clips; restore the token | Version completes via FFmpeg; log says why. With 7+ clips: fails with a plain message; earlier version still current |
| 11 | Keep a scene tab open; in a second tab delete the project | Gone from the list |
| 12 | In the old tab: Generate, edit the prompt, approve, compile | — |
| 13 | | Each is refused ("Not found"); no new job at the provider |
| 14 | Admin dashboard → Show archived → Restore | Badge "Deleted by a user" before restore |
| 15 | Open the project | Scenes, prompts, takes, approvals and videos intact |

Also: while step 7 runs, open a second project and confirm its work proceeds.

## 10. Commit plan (not executed)

From the main repository. This builds a new branch from the patches and leaves both existing folders untouched.

```bash
cd /Users/priyansh/Desktop/soma-slice-automation && git worktree add -b stabilisation/release ../soma-release ac99c7d
```
```bash
cd /Users/priyansh/Desktop/soma-release && D=/Users/priyansh/Desktop/soma-slice-automation/docs/stabilisation-release && ln -s /Users/priyansh/Desktop/soma-slice-automation/node_modules node_modules
```

For each patch, in order:

```bash
git apply --index "$D/01-foundation.patch" && git commit -m "fix(stability): database pooler settings, storage signing resilience, client fetch helpers"
```
```bash
git apply --index "$D/02-deletion-and-project-list.patch" && git commit -m "fix(stability): non-destructive project deletion; project list survives storage errors"
```
```bash
git apply --index "$D/03-screen-reliability.patch" && git commit -m "fix(stability): retry states and quieter polling"
```
```bash
git apply --index "$D/04-compilation.patch" && git commit -m "fix(stability): compilation timeout, streaming, retry and fallback"
```
```bash
git apply --index "$D/05-generation-and-worker.patch" && git commit -m "fix(stability): job-first generation, safe polling, independent worker loops"
```
```bash
git apply --index "$D/06-recovery-and-docs.patch" && git commit -m "chore(stability): guarded data-recovery script, checklist and test"
```

Add your usual co-author line. Then verify:

```bash
npx vitest run && npx tsc --noEmit; npx next build
```

Expect 1474 passed, 55 skipped, 26 type errors, build success. Review with `git diff main...stabilisation/release`. Do not `git add -A` (the `node_modules` link is untracked).

## 11. Release sequence (not executed)

Pushing to `main` deploys **both** Vercel projects and probably Render at once. Release **one commit per step**, and watch each for a day.

**Before anything:** disable sign-ups; confirm section 7 items; take a database export (no automatic backups); turn Render auto-deploy **off** so you choose when the worker updates.

| Step | Commit | Web | Worker | Check after |
|---|---|---|---|---|
| 1 | 01 foundation | deploy | manual deploy | Pages load; no `prepared statement` errors; lock warning absent |
| 2 | 02 deletion and list | deploy | deploy (Studio claim filter) | Delete and restore a test project; list loads |
| 3 | 03 screens | deploy | not needed | Retry states; polling |
| 4 | 04 compilation | (no change) | deploy | One compile; `[compilation]` logs |
| 5 | 05 generation | deploy | deploy | One generation end to end; one provider job |
| 6 | 06 recovery | none | none | Then the checklist, then the SQL with approval |

Your listed order put generation before compilation. The patches put compilation first because the generation commit uses a value the compilation commit introduces; in this order every stage was tested.

**Before steps 4 and 5, nothing may be running:**

```sql
SELECT status, count(*) FROM video_generations WHERE status IN ('queued','pending','processing') GROUP BY status;
SELECT status, count(*) FROM video_compilations WHERE status IN ('pending','processing') GROUP BY status;
```

Both should return no rows. For step 5 deploy the **worker first**, then the web.

**Combinations:** the six cumulative stages were each tested with web and worker at the same commit. **Mixed web and worker versions were not run.** By reading the code they are compatible in both directions, which is why the quiet-queue rule above matters.

## 12. Risks and rollback

**Remaining risks:** memory on 512 MB, especially FFmpeg fallback with 6 clips; unverified provider behaviour; in-flight loss on restart in default mode; single worker with no alerting; the lock being ineffective until the database URL is corrected; submissions capped at 3 at once.

**Rollback** (revert newest first with `git revert <commit>`, redeploy; no schema to undo):

| Revert | Caution |
|---|---|
| 05 | **Only when no generation is `processing`.** The old worker re-queues `processing` rows older than 2 h and would submit them again. Run the queries above first |
| 04 | Safe; wait for compilations to finish |
| 03 | Safe |
| 02 | Projects deleted meanwhile **reappear** in the list (nothing lost). Delete becomes destructive again |
| 01 | Safe |
| Recovery SQL | To undo, set those ids back to `failed` with the original message |

If `VIDEO_SUBMIT_ASYNC` is turned on and anything looks wrong, remove it and restart the worker.

## Addendum (26 Nov, 19:45 UTC): three open decisions

**Correction to section 6.** Closing the app is not enough: a signed-in user can also write to the database directly with the public key.
`anon` and `authenticated` hold INSERT and UPDATE on the core tables, and the row policies let a user write rows they own. The worker connects with a
role that ignores those policies and processes every `queued` row, so a registered stranger could queue generations and AI prompt tasks without using
the app. Established from grants, policies and code; **not exploited or tested**. The app itself never reads or writes tables through the Supabase
client, so revoking these grants should not affect it (needs a migration, a staging check and approval). Existing accounts: 3, newest 4 Nov.
Direct storage access: buckets are private and `storage` has no policies, so it is not exposed this way.

**Restart recovery.** useapi documents no way to list or search jobs and no idempotency key, so a job id lost in the default mode cannot be recovered.
With `async: true` the id is returned at once and the job is processed in the background. A synchronous request dropped while the captcha is being
solved is reported failed after 30 minutes; behaviour after that point is not documented. `replyRef` is not currently sent; `replyUrl` webhooks exist.

**R2 and Render.** Still failing: list-page R2 errors at 18:32 UTC on 26 Nov; no R2 write since 25 Nov 12:58. No advisory lock held. Dashboard access
is required to go further.

## Addendum 2 (27 Nov): R2 root cause, a fix to patch 01, and the async test

**R2: cause found (Cloudflare audit log, times IST).** 25 Nov 19:09:55 the account token was updated (covering `soma-landing-page` too); 19:10:50 it was
**rolled**, which issues a new secret. That is 13:40:50 UTC; the last successful R2 write was 12:58:44 UTC. `Soma Slice Storage` is the only account
token. Vercel's R2 variables have not changed since mid-November, so the app still holds the old secret. Final proof is that updating it works.
Buckets are healthy (356 and 380 objects, matching the registry; no billing issue). Unreadable meanwhile, because they exist only in R2: about 87 clips
(about 33 approved) and 10 final videos in projects 26, 34, 35, 39, 43, 44, 45, 47, 48. Nothing is lost.

**Correction to patch 01.** As first written, an R2 credential failure would have produced broken R2 links instead of falling back to the Supabase copy
that live code uses. Fixed, with a test for that failure; patches regenerated; all six stages pass (final: 1474 passed, 55 skipped).

**Async test: not run (needs approval).** `omni-flash`, 4 s, 360p, one reference image: 4 credits by the provider's table (7 at 720p).
Note: the provider's page says `omni-flash`, the model the application uses by default, **retires on 5 December 2026** and will then run as
`omni-flash-1.2`, whose pricing differs (24 credits for 8 s at 720p against 12 today). Check `VIDEO_DEFAULT_MODEL` and plan for this.

**Render: not checked.** It requires sign-in.

## Addendum 3 (27 November): R2 fixed; Render inspected (read only)

**R2.** Credentials updated and Vercel redeployed. Playback verified from R2 (project 47: scene 1 take and final video). A new write reaching R2 is **not yet verified**.

**Render worker (`slice-automation`, background worker).** 0.5 CPU / 512 MB, Virginia (database is in Paris). Branch `main` at `ac99c7d`, auto-deploy "On Commit", build `npm ci`, start `npx tsx src/worker/index.ts`, no pre-deploy command. Idle memory about 28% (about 145 MB).

- **Compile crash cause:** "Out of memory (over 512MB)" events at 13:29 and 13:31 UTC on 26 November, matching compilations 47 and 48.
- **Deploy overlap:** old and new workers both reported for about 90 s at the 26 November 20:11 UTC handover, and the advisory lock was not held afterwards. Live code does not claim jobs atomically: merge or change variables only when nothing is generating.
- **Variables (names only):** the five `R2_*` and `STORAGE_WRITE_PROVIDER` are present. `VIDEO_DEFAULT_MODEL` is not set.
- **Not verified:** the port in `DATABASE_DIRECT_URL` (should be 5432; value not revealed); that the worker holds the latest R2 secret; the worker log lines for the crash window (they did not load).

## Addendum 4 (27 November): asynchronous generation proven with the real provider

One approved job, run from this computer with the stabilisation branch's provider code and `VIDEO_SUBMIT_ASYNC=true`: `omni-flash`, 4 s, 360p, portrait, one reference image. The test script added `resolution: 360p`; the app sends none.

| Step | Result |
|---|---|
| Reference upload | 200 in 9.8 s |
| Submit | **201 in 12.3 s**, `jobid` (lowercase), `status: created`, no video yet |
| First poll (30 s later) | `completed`; clip under `response.media`; video link and media id parsed |
| Provider time | 33 s from created to completed |
| File | H.264 + AAC, 360x640, 4.03 s, 1.2 MB (`docs/async-proof.mp4`) |

- Submit is not instant: a worker killed during those ~12 s still would not know the job id.
- The job id contains the Google account email, so treat job ids in logs as personal data.
- Credit cost not confirmed from the API: it reported 3935 remaining both at submit and at completion, with no earlier balance to compare.
- Not covered: a worker restart between submit and poll, a failed job, a 720p job, and the production worker (live code has no async switch; the stabilisation code has it off by default).
