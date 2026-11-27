# Soma stabilisation report (27 November 2026)

Nothing was committed, pushed or deployed. No production data, schema, files, settings or environment variables were changed.

## A. Summary

**Where the code is:** `/Users/priyansh/Desktop/soma-stabilisation`, a separate git worktree on a new local branch `stabilisation/nov-2026`, started from the live commit `ac99c7d`. All changes there are **uncommitted**.

**Fixed:** destructive project deletion; the project list failing on one bad image; false "failed" videos; duplicate paid generations; paid jobs started inside web requests; compile timeout, retry, fallback and memory use; worker loops; database pooler setting; error and retry states.

**Not fixed (needs you or more evidence):** public sign-ups are enabled; the R2 problem; why the worker restarted on 26 November; the cause of the 300-second timeouts; the 16 wrong records (script prepared, not run).

**Checks:**

| Check | Result |
|---|---|
| Tests | 1436 passed, 55 skipped, 0 failed (live `main`: 1399 passed, 55 skipped) |
| TypeScript | 26 errors, the same count as `main` (all in existing test files) |
| Production build | Succeeds |
| Lint | **Not run: the project has no linter configured** |
| Migrations | **None needed; none added** |
| Worker smoke test | Real entry point, mock provider, throwaway database: recovery, submit, shutdown behaved |
| Browser smoke test | Projects page: list, error state, Retry, delete. Other pages were not opened in a browser |
| Real useapi.net, R2, Supabase | **Blocked: not run.** The 55 skipped tests need credentials or external services |

## URGENT, outside the code

1. **Public sign-ups are ON** (`disable_signup = false`, email provider on). The public key ships in the browser, so anyone could register and get full access, including delete and paid generation. Only three accounts exist, all `getsoma.ai`, so there is no sign of misuse. Turn off in Supabase → Authentication → "Allow new users to sign up".
2. **Until release 1 is live, do not delete** projects 35, 41, 42, 43 or 47, or any project with B-roll or a Studio link.

## B. Fix by fix

### 1. Project deletion destroyed work
- **Cause:** deletes ran one at a time without a transaction and missed tables that reference the project.
- **Change:** delete is now a **soft delete in one transaction**. Nothing is removed. It sets `archived_at` to a **negative** number; positive values keep meaning "archived by an admin" and those six projects still show as before. Unsent work (queued videos, pending prompts and compilations, queued Character clips) is cancelled; paid work already in flight finishes. Deleted projects answer 404, and the admin dashboard's "Show archived → Unarchive" restores them.
- **Behaviour change to approve:** the dialog text now says the project can be restored.
- **Files:** `lib/project-deletion.ts` (new), `video-projects/[id]/route.ts`, `lib/api-auth.ts`, the generate/approve/analyze/generate-all routes, `video-projects/page.tsx`.
- **Tests (4, pass):** nothing removed with Studio link, overlay, Character item and compilations; only unsent work cancelled; a forced failure changes nothing and returns a clear error; restore works and admin-archived still lists.
- **Not done:** no recovery of projects 38 and 46. Their files should still be in storage.

### 2. Projects intermittently missing
- **Cause:** one R2 check error rejected the whole list; the page ignored the status and showed "Create your first project".
- **Change:** signing never rejects a batch; the list no longer checks each file in R2; failures only lose the picture; the page checks the status, times out after 30 s, and shows an error with Retry; owner column shows each creator (email lookup with the service key, cached 5 min, 3 s limit).
- **Files:** `lib/object-store/index.ts`, `video-projects/route.ts`, `video-projects/page.tsx`, `lib/client/fetch-json.ts`, `lib/owner-emails.ts`.
- **Tests (7, pass).** The signing change also protects Studio, Composition and Character screens.

### 3. Finished videos marked failed
- **Cause:** (a) the poller wrote `failed` over a row that was still being saved; (b) it looked for the clip at the wrong place and treated "no link yet" as failure. Confirmed against useapi's documentation: `GET /jobs/{id}` returns `response.media[]`, and a completed job without a URL means "not ready".
- **Change:** rows are claimed before polling; every write requires the row to still be in flight with the same job id; a row with a stored video is never failed; no link means wait; both response shapes are read; jobs are abandoned only after 2 hours.
- **Files:** `services/generation-polling.ts` (new), `providers/useapi/provider.ts`, `worker/index.ts`.
- **Tests (6, pass).** The documented shape has **not** been confirmed against a live response.

### 4. Duplicate paid generations
- **Change:** every generation is queued through one function that locks the scene row: at most one active job per scene and prompt version. A new take is allowed once the previous finishes. Generate All uses the same lock.
- **Limit:** protection is a database row lock, not a unique index (that would need a migration).
- **Tests (4, pass).**

### 5. Paid jobs lost inside web requests
- **Change:** Generate records a job and answers at once; the worker claims it, sends it, **saves the provider job id before downloading**, then stores the video. A lost or timed-out answer becomes "could not confirm" and is **never re-sent**. Busy answers wait for Retry-After, up to 30 minutes. A prompt version from another scene is refused; only completed videos can be approved.
- **User-visible difference:** errors such as "busy" or "refused" now appear on the take, not as an immediate message.
- **Files:** `services/video-workflow.ts`, `services/job-rules.ts` (new, with the reasoning for every timing), generate and approve routes.
- **Tests (6, pass).**

### 6. Compilation reliability
- **Change:** 4-minute timeout (production median is about 45 s); answer streamed to disk and truncated answers rejected; one retry **only** when the provider refused the request (429, 503, 596), never after a timeout; FFmpeg fallback only when all clips are stored and there are at most 6; plain messages for users, detail in logs; start, duration and memory logged. Earlier versions are untouched on failure.
- **Files:** `worker/compilation.ts`, `worker/concat-stream.ts`, `worker/compilation-error.ts`, `compilation-overlay-run.ts`.
- **Tests (7 new, pass).** One existing file, `compilation-versions.integration.test.ts`, was changed: "failed" cases now fail both paths, and it expects the plain message instead of the raw provider error.
- **Not established:** why the worker restarted on 26 November.

### 7. Worker architecture
- Separate loops for prompts, submission, polling and compilation; submissions fill 3 slots without waiting (`VIDEO_SUBMIT_CONCURRENCY`), polls 4 at a time, projects take turns; prompt tasks are claimed atomically; abandoned work is recovered every minute and at startup; a heartbeat line every 5 minutes; crashes log the cause, memory and what was running; one unhandled-rejection source (prompt lease renewal) fixed.
- **Limits:** prompt tasks are still one at a time. **FFmpeg still runs synchronously and pauses the other loops** while it runs. I left it that way: six clips peak near 431 MB of 512 MB, and running other work alongside would raise the crash risk. Loop independence is by structure; the slot limit and fairness are tested, the loops themselves are not.

### 8. Database
- The app connects through the transaction pooler (port 6543): prepared statements are now off there; connections are replaced every 10 minutes. The 2-minute server statement timeout is unchanged. Five read routes now give up after 60 s instead of 300 s.
- **Not established:** the cause of the 300-second timeouts. This may help; it is not proven.

### 9. Storage (R2)
- Writes **can** silently fall back to Supabase. The fallback is kept (it protects the file) but now logs an error tagged `R2_WRITE_FAILED`. The registry stays consistent: it records R2 only after a successful R2 write.
- **Cause of the outage: unknown.**

### 10. Frontend
- Polling stops in hidden tabs and never overlaps; the Composition refresh no longer writes every 4 s (it writes once when something becomes ready); breakdown, scenes, compile and review pages show Retry instead of loading forever.
- **Limit:** not every request got a timeout; page data fetching was not restructured, so repeated project reads remain.

### 11. Authentication
- Every API route except `/api/health` requires a signed-in user. Pages are guarded by middleware.
- By design, every signed-in user can use everything, including admin endpoints. Unchanged.
- Public sign-ups: see URGENT.

### Audit items not addressed
A compilation does not notice approvals changed after it was queued (needs a migration); two people can overwrite each other's edits; a repeat Scene 1 approval queues the brief again; no pagination on the project list; web functions are still in US East.

## C. Existing uncommitted work

All 99 changed and untracked files in the original folder are **byte-identical** to before this task (checked by checksum); nothing was stashed, reset or restored. `.claude/launch.json` was changed for the browser test and put back exactly. Three documents were added to `docs/` there (audit, this report, recovery script).

Reused from the V1 work as ideas, reimplemented without its schema: claim-before-submit, "unconfirmed" handling, `response.media` parsing, the streamed concatenation decoder. Its job system was **not** used: it needs migrations 0030–0033 and new statuses.

**Conflict to plan for:** the V1 work edits many of the same files. After stabilisation ships, V1 must be rebased onto it by hand; it should not be merged as it stands.

## D. Infrastructure blockers

| Where | What to check |
|---|---|
| Supabase | Disable sign-ups; usage against the free plan (about 1.5 GB stored); move to a plan with backups; leaked-password protection |
| Cloudflare R2 | Billing, status, token validity and permissions, bucket names; why no writes since 25 Nov 12:58 UTC |
| Render | Events and logs 26 Nov 13:25–13:35 UTC (`[compilation]`, `[memory]`); **which branch it builds** (`render.yaml` says `deploy`, 44 commits behind); that `DATABASE_DIRECT_URL` is a direct (5432) connection; storage variables |
| Vercel | Storage variables on **both** projects; whether `slice-automation-lhha` is needed; longer log retention; region next to the database |
| useapi.net | One real generation and compile on staging to confirm response shapes and that the FFmpeg fallback is acceptable |

## E. Database changes

No migrations and no schema changes. One new meaning: `video_projects.archived_at < 0` = deleted by a user. **Rollback note:** if release 1 is reverted, projects deleted while it was live reappear in the list (nothing is lost).

Data repair for 16 records: `docs/stabilisation-recovery.sql` (preview query, guarded update; **not run**). Run it only after release 3, with your approval.

## F. Remaining risks

1. **Memory** on the 512 MB worker, especially the new FFmpeg fallback on 6 clips while Studio analysis runs.
2. Submissions are now capped at 3 at once (before, the web side was uncapped). Large "Generate" bursts queue briefly.
3. "Could not confirm" takes need a person to check Google Flow.
4. A tab left open on a deleted project can still edit prompts (it cannot start paid generation or compiles).
5. Nothing was verified against the real provider, R2 or the production database engine.
6. A single worker remains a single point of failure, with no alerting.

## G. Release plan

Commit on `stabilisation/nov-2026` as separate commits, each deployed and watched for a day. Confirm the Render branch first.

| # | Release | Deploy | Contents | Reversible |
|---|---|---|---|---|
| 0 | Dashboard only | none | Disable sign-ups; backups; check R2 | yes |
| 1 | Deletion + project list | web | items 1 and 2 | yes (see E) |
| 2 | Database + frontend | web, then worker | `db/options.ts`, `db/index.ts`, route limits, retry states, polling | yes |
| 3 | Generation + worker loops | **worker first, then web** | items 3, 4, 5, 7, `lock.ts` | yes |
| 4 | Compilation + storage logging | worker | items 6 and 9 | yes |
| 5 | Data repair | SQL | the 16 records | guarded update |

Why worker first in release 3: the new worker copes with jobs made by the old web app; the old worker should not receive jobs queued by the new web app.

Releases 3 and 4 share `worker/` files; split them by file and hunk when committing, and run the full tests on each commit. I have **not** tested the intermediate states, only the whole set.

## H. Review checklist

- [ ] Sign-ups disabled
- [ ] Soft delete with a negative `archived_at` is acceptable, and the new dialog wording
- [ ] Owner emails visible to all team members is acceptable
- [ ] Errors for Generate appearing on the take, not instantly, is acceptable
- [ ] Concurrency 3 / 4, and the timings in `services/job-rules.ts`
- [ ] FFmpeg fallback when Google Flow fails is wanted (it re-encodes; memory risk)
- [ ] The changed compile tests
- [ ] Render branch, direct database URL and storage variables confirmed
- [ ] A staging run: generate, regenerate, double-click, kill the worker mid-job, compile, delete and restore
- [ ] Recovery SQL reviewed; files spot-checked
