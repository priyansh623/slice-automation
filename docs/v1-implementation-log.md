# Soma V1 implementation log

## 27 November 2026

### Phase 0: protect and isolate
- Backup: `~/Desktop/soma-v1-backup-2026-11-27/` (`repo/`, checksum manifest of 4,066 files, git status, tracked-changes patch). Verified. Excludes only `node_modules` and `.next`. **Contains `.env.local`**, so treat it as secret.
- Original `~/Desktop/soma-slice-automation`: unchanged (re-verified at the end of this session).
- Working copy: `~/Desktop/soma-v1`, local branch `v1/workflow`, no remote, no Vercel link, no `.env.local`, no copied `storage/` or `data/`. Nothing committed.
- Guard `src/lib/local-safety.ts`: outside Render/Vercel runtime, refuses a non-local database or Supabase, R2 settings, real provider credentials or mocks off, and blocks non-local `fetch`. Used by `db/index.ts` and `validateEnv`.
  - Not covered: scripts under `scripts/` that open their own connection; non-`fetch` clients (R2 is refused by settings instead).
  - Release note: the worker relies on Render's `RENDER_SERVICE_ID`, the web app on `VERCEL_REGION`. Confirm both before any release.
- `.env.development.local.example` added.
- **Blocker: the app and worker have not been run.** No Docker and no PostgreSQL on this machine; local Supabase (database, auth, storage) needs Docker.

### Phase 1: reconciliation with live `b7d480b`
Decision: V1's job system (`services/video-jobs.ts`, `job-policy.ts`) stays. Live `generation-polling.ts` and `job-rules.ts` are not brought over; their behaviour must be checked against V1 during the worker merge.

Brought over (clean): soft delete, owner emails, storage signing resilience, screen error states and polling helpers on unconflicted screens, Studio guards, overlay run fix, lock connection warning, database options and worker session connection, concat stream and compile error modules, related tests.
Merged by hand: `db/index.ts`, project list route (soft delete, resilient signing, owners, V1 paging), project read route; soft delete now also cancels queued upscales.

**Still to merge by hand (live fixes NOT yet in V1):**
| File | Live behaviour missing |
|---|---|
| `worker/index.ts` | wait for lock during deploy, drain on shutdown, deleted-project checks, stuck-work log |
| `worker/compilation.ts` | timeouts, single retry, streamed decode, plain errors |
| `providers/useapi/provider.ts` | `response.media`, async job id, streamed download |
| `services/video-workflow.ts` | compare against V1 queueing and duplicate protection |
| routes `analyze`, `generate-all`, `approve`, `generate` | deleted-project guards |
| screens: projects, breakdown, scenes, scenes layout, compile, composition, review | retry states |
| `compilation-versions.integration.test.ts` | updated expectations |
Live tests `stability-generation`, `stability-deleted`, `worker-startup-recovery` are not yet ported.

### Tests
1,566 passed, 54 skipped, 0 failed. TypeScript: the 26 known errors. `next build` compiles. All in memory with fakes; no real service contacted.

### Not started
Phases 2 to 5. Migrations 0030–0033 are still unapplied anywhere and still lack rollback files.

Missing functionality (from the audit): section editing of prompts, unapproved first cut, upscale-at-export, character identity replacement on Nano Banana Pro, Omni character video, three B-roll takes, notifications, final approval record, per-task progress screen, per-project Google Flow folder (cause of shared grouping not yet investigated), silence removal.

### Findings that need a decision or input
1. B-roll recommendation skill: not provided. Boundary not yet written.
2. Silence removal: documented concatenation only trims clip start/end (`trimStart`/`trimEnd`); it does not detect silence. No API for detection has been identified.
3. The brief says no FFmpeg for silence removal; existing overlay compositing and the compile fallback still use FFmpeg. Assumed acceptable.
4. Character face replacement on Nano Banana Pro is unproven and needs an approved paid test.
5. The brief says upscale at approval; V1 currently upscales behind an every-scene approval gate. To be changed in Phase 2.

## 27 November 2026 (second session): Phase 1 completed

Supersedes the "still to merge" table above.

### Reconciled
- **Worker:** waits for the lock during a deploy; shutdown stops new passes and waits up to 25 s for running ones; deleted projects' prompt tasks are refused; stuck work logged as `STUCK_WORK`. V1's claim, submit, poll and recovery loops unchanged.
- **Compilation:** one retry only on a 429/503/596 refusal; upload time limit; plain user messages (detail in logs); deleted projects refused. V1 snapshots and stale handling kept. V1 already had the 4-minute join timeout and streamed decoding. Live `concat-stream.ts` removed as a duplicate.
- **Bug found in V1:** a cut-off join answer was accepted as a finished video. Now refused.
- **Bug found in V1:** "completed" without a download link marked the generation failed (the live production race). Now waited for, up to the job age limit. Late answers can no longer overwrite a finished row.
- **Provider:** reference upload and download time limits, streamed downloads. V1 already used `async`, `jobid` and `response.media`.
- **Queueing:** V1's design kept; deleted projects refused at the queue and claim points, upscale, approval, production start and auto-compile.
- **Routes:** every mutating project route refuses a deleted project (checked by a sweep test). Reads too.
- **Screens:** load failure with Retry on Projects, Breakdown, Scenes (layout), Compile, Composition, Review. Not browser-checked. The live quieter-polling changes on these screens were not ported: V1 has its own status polling.
- **Tests:** worker-startup and compilation-versions adapted to the new behaviour. Live `stability-generation` and `stability-deleted` target the live job functions and were not copied; their guarantees are in `video-jobs.integration.test.ts` and the new `stability-v1.integration.test.ts`.
- **Scripts:** every script under `scripts/` now imports `src/lib/script-guard.ts` first. The guard also blocks non-local `node:http(s)` requests (R2). Not covered: external CLIs (`supabase`, `drizzle-kit`, `psql`); never point them at a hosted project.

No live generation-polling architecture was brought into V1.

### Verification
1,575 passed, 54 skipped, 0 failed. TypeScript 26 known errors (scripts config: 30, same as before). `next build` compiles. No migrations added or applied.
**Unverified:** anything needing real PostgreSQL (row locks, advisory locks, concurrent claims), a running worker, or a real provider.

### Phase 2: not started
Groups 1 to 5 remain. Next: Group 1 (state model), including rollback files for 0030–0033, then moving the approval gate: V1 still requires every scene approved and upscaled before compiling, which contradicts the agreed first-cut-first flow.

Note: a type check run inside the original folder rewrote one build cache file there (`dist/scripts/tsconfig.scripts.tsbuildinfo`); it was restored from the backup and all 4,066 files match again.

## 27 November 2026 (third session): Phase 2, first part

Phase 2 is **not complete**.

### Implemented (backend only, no screens)
- Migration `0034_v1_first_cut.sql`: project `workflow`, scene `selected_generation_id`, compilation `kind`, parent and final approval, export outside the one-active-compilation rule, `notifications`.
- Rollback files for 0030–0034 in `drizzle/pg/rollback/`, tested down and up in memory.
- `services/first-cut.ts`: each non-Scene-1 scene's first finished take is selected once; one automatic first cut at 720p with no per-scene approval; manual selection; stale detection; "apply changes" that never duplicates an identical video; final approval; export (1080p upscale of the approved takes, then joined in order) with retry that keeps finished work; notices.
- Routes: `screens/[n]/select`, `apply-changes`, `compilations/[cid]/approve`, `notifications`.
- Worker: V1 sweep and export settling on the compile loop; exports wait for their upscales.
- New projects are created with `workflow = 'v1'`; projects without it keep the earlier behaviour.

### Decisions to confirm
- Export joins the upscaled takes again at 1080p (the upscale endpoint takes a generated clip, not a joined video).
- Notices and their read state are workspace-wide, like projects.

### Known issues / debt
- The earlier V1 every-scene approval gate still exists and is skipped for `workflow = 'v1'`. Remove it and its tests once no screen depends on it.
- The compilations list returns export rows alongside videos, and they take version numbers. Screens must filter by `kind` (or the route must) in Phase 3.
- Existing V1 screens still show the old approval-gated flow, so new projects would not match them until Phase 3.
- A change applied while a video is being made is refused with "apply when it finishes"; it is not queued.
- A required scene that failed blocks the first cut with no notice yet.

### Verification
1,584 passed, 54 skipped, 26 known type errors, build compiles. In memory with fakes. **Not verified:** real PostgreSQL locking and indexes, a running worker, every provider call (including upscale of Omni 1.2 720p output, and joining upscaled clips).

### Remaining Phase 2
- Group 2: three Scene 1 durations from the UGC skill (still the provisional ±2 s), full-script reanalysis after Scene 1 approval, one-operation prompts for the remaining scenes, automatic retry up to three times for failed generations.
- Group 3: all B-roll work (skill adapter, generic recommendations, character identity replacement adapter, three takes).
- Group 4: automatic placement of recommended B-roll; B-roll revisions.
- Silence-removal editing adapter.

## 27 November 2026 (fourth session): scene production, B-roll backend, export and Flow investigation

### Implemented (backend only)
- **Scene 1:** approving the breakdown queues the prompt and three takes. Durations are the skill's recommendation and its neighbouring lengths (4/6/8/10). The skill recommends one length; it does not define three. Nothing is selected for you.
- **After Scene 1 approval:** one model call re-reads the script with the skill and returns all remaining scenes (dialogue, duration, prompt); refused unless every word is covered and lengths are the skill's. Scenes are updated, added or set aside, never destroyed; takes queued together.
- **Retries:** only a failure the provider itself reports; three attempts in all; input refusals are not repeated; unconfirmed and timed-out jobs are never resent.
- **B-roll (`0035_v1_broll.sql` + rollback):** skill boundary `lib/broll-v1/skill.ts` (no logic registered); generic placement from the existing library only, missing stays empty; character takes (three, more on request), first finished fills the place, later choice swaps it; optional, failures reported and skipped.
- **Identity replacement:** interface and documented request shape only. **No real provider is connected**, so character takes stay queued in practice.
- **Export:** off unless `EXPORT_STRATEGY=upscale-takes`; approval is recorded either way. See `v1-export-options.md`.
- **Flow projects:** cannot be separated with the documented API. See `v1-flow-projects.md`.

### Limits and unverified
- The scene plan is one model answer with an 8,192-token limit; a long script could be cut off (it is then refused, not half-applied).
- A failed plan or Scene 1 task is not retried automatically.
- Only image templates are handled; video templates in the repository are not.
- A generic overlay that fails to prepare still blocks the cut (earlier behaviour).
- B-roll recommended while a first cut is already running is not in it.
- Real behaviour of the model's plan, the identity replacement, Omni takes, overlay compositing of V1 clips and upscaling is **unverified**. Nothing has run on PostgreSQL or a worker.

### Remaining Phase 2
Silence-removal editing adapter; section-level prompt editing; scene prompt regeneration after a script change; per-task progress read for the screens; removal of the old every-scene gate.

### Tests
1,593 passed, 54 skipped, 26 known type errors, build compiles.

## 27 November 2026: export decided (option D)
- Export is the approved 720p compilation itself (`lib/export-strategy.ts`, default `original`): approval records who and when, nothing is queued, rendered or upscaled; the existing download route streams the stored file. A failed download is requested again. Earlier approved videos stay downloadable after later edits.
- `upscale-takes` remains behind `EXPORT_STRATEGY` and is not enabled. This replaces the earlier "export off" entry.
- Not verified: a download from real storage.

## 27 November 2026 (fifth session): silence workflow, section editing, script change, progress

### Completed (backend only)
- **Silence removal workflow** (`services/silence-edits.ts`, `0036_v1_media_edits.sql` + rollback): Claude with your skill decides start/end trims; stored apart from media; applied by the provider join (`trimStart`/`trimEnd`); B-roll timing accounts for trimmed lengths; no FFmpeg substitute (a failed trimmed join fails the video). **Nothing is trimmed today:** there is no skill and no audio timing source.
- **Section editing:** `GET/PUT screens/[n]/prompt-sections` (Character, Dialogue, Expression, Audio); saves a new version; refuses an outdated base version; generates nothing.
- **Script change:** `PUT script`: only scenes whose words changed get a new prompt version; takes, selections and approvals kept; removed scenes set aside; nothing paid is queued.
- **Progress:** `GET progress`: each task with stage, attempt and error in five rows; no percentages.
- **Existing projects:** a test confirms projects without `workflow = 'v1'` are not swept, retried, planned or changed.

### Old approval flow: NOT removed
You asked for removal once V1 is fully integrated. The screens are not integrated yet and still use it, so it stays. It is skipped for V1 projects. "Old approval flow" is taken to mean V1's unreleased every-scene gate; the live workflow existing projects use is kept.

### Outstanding
- Frontend integration (all eight screens), then removal of the old gate.
- After a script change a rewritten scene still holds its old take (old words) until you generate and select a new one; the app does not yet flag it, and the existing video is not marked outdated.
- Pauses inside a clip cannot be cut by the join; only start and end.
- Trim values in fractions of a second are assumed to be accepted by the join (documentation gives a 0-60 range only).
- B-roll offsets are measured from the start of the trimmed scene.
- Earlier items: identity replacement, Flow project separation, long scene plans, failed planning tasks not retried.
- Unverified: PostgreSQL, a running worker, every provider and model behaviour.

### Needs your decision
1. **Audio timing:** Claude cannot hear audio. Recommended: add word-level timestamps from a transcription service (a new, possibly paid provider, needs your approval), then give Claude those. Alternative: ship without silence removal.
2. The silence-removal skill and the B-roll skill.
3. Should scenes added or rewritten by a script change generate automatically?
4. Approval to test identity replacement (paid).
5. Docker installation, to run the app and database locally.

### Tests
1,602 passed, 54 skipped, 26 known type errors, build compiles.

## 28 November 2026: Phase 3 frontend integration (first pass)
See `v1-phase3-screens.md`. V1 screens under `/v1/[id]`, state read `GET …/v1`, confirm-before-paid generation after script changes, character B-roll adding disabled. Not browser-checked. Old approval gate kept.

## 28 November 2026: Apply changes waits
Remembered on the project (`0037_v1_apply_waiting.sql` + rollback) and carried out by the worker. Selected takes are used; a regeneration of a scene that already has a selected take is not waited for.

## Approved design implemented (28 Nov)
Design: `docs/design-final/`. Seven decisions applied: breakdown is a view on Scene 1; confirmation before Apply; script fixed after Scene 1 approval; Character B-roll button kept (not connected); `#5B3DF5` in V1 only, sidebar unchanged; custom B-roll upload kept; no Undo.
Backend: migration 0038 `v1_pending_changes` (+ rollback), `services/pending-changes.ts`, `/pending` route, automatic Scene 1 after analysis, script and breakdown edits refused after approval.
Tests changed for the new rules: script-change test now runs before approval; the analysis lifecycle test now expects Scene 1 to be queued.
Screens were checked by rendering them with sample data (no database, no sign-in). The app has not been run end to end.
Open: see "remaining" in the final report: character B-roll provider, B-roll and silence skills, direct upload needs R2, uploaded clips have no category (not listed again), overlay edits save immediately, swap is two requests, desktop only.

## Review fixes (28 Nov)
- Make Changes shows B-roll cards and their bar (`BROLL_CARDS` in `app/v1/[id]/scenes/page.tsx`). Note: the design notes say scenes only and mark that code unreachable; built at the user's request.
- Uploads ask for a library category and send a checksum, so the clip is listed later.
- Swapping is one transaction (`swapOverlays`, `POST overlays/swap`) that refuses a stale or repeated request.

B-roll cards and bar removed from Make Changes at the user's request (scenes only, as the design notes say).

## First end-to-end run, local (see local/README.md)
Passed: sign-in, new project, Scene 1 takes, approval, remaining scenes, first cut, held regeneration approved once, selection not replaced, take switch, B-roll add and swap, updated video with 3 overlays, export and download (MP4), script locked, upload refused cleanly without R2.
Fixed: Producing stopped refreshing before the first cut; timeline used the newest take instead of the chosen one; notice panel covered header buttons; duplicate React keys and a flex style conflict on the B-roll screen.
Open: Projects list shows wrong progress for V1 projects; custom upload untested (needs R2).
Added for local runs only: `localFlowBaseUrl` (ignored on the real hosts), `local/`.

Notifications: compact two-line bar above the screen with one action per type (lib/v1/notice-action.ts); checked in the browser for all types.

Projects list: V1 statuses and ready-scene counts (lib/v1/project-list.ts). Also fixed a pre-existing query bug that made total/approved scene counts wrong; the original repository has the same line.

## Readiness phase
Done: capped real-provider mode (`SOMA_REAL_PROVIDERS`, `SOMA_MAX_PAID_REQUESTS`); Nano Banana Pro adapter (unvalidated, off by default); character reference chooser; picture B-roll upload; export-outdated status; refresh while a clip is prepared; failure drills 10/10 (`local/drills.mjs`).
Blocked: no provider keys, no test R2 bucket (also needed to import Scene Packs), no B-roll recommendation skill, no silence-removal skill or speech-timing source. No real provider call has been made.

Skill v4 (owner, 28 Nov): src/lib/skills/. New V1 projects use it; ugc-skill.ts unchanged. App computes lengths from characters. Not run against Claude yet. Not covered: Extend for sentences over 15 s, per-take pacing text, B-roll handoff context.
