# Soma V1 — Production Workflow & Architecture

*Last updated: 2026-11-30*

---

## Part 1 — Overall Architecture

Soma is a Next.js 14 application that generates short-form UGC-style videos from a user's script. The frontend and API live on **Vercel**; a long-running **Render worker** handles all async processing; **Supabase** provides Postgres and object storage; **UseAPI / Google Flow** (model: `omni-flash-1.2`) generates the actual video clips.

### High-level component diagram

```
┌─────────────────────────────────────────────────────────┐
│                      Vercel (Next.js 14)                 │
│  /app/* pages          /api/v1/* routes                  │
│  /app/v1/* pages   ←→  /app/api/v1/* routes             │
└──────────────────────────┬──────────────────────────────┘
                           │ DB reads/writes (Drizzle ORM)
                           ▼
┌─────────────────────────────────────────────────────────┐
│               Supabase Postgres (project: fkrsembrcztrbqwjpjxs)
│  video_projects · video_screens · video_generations      │
│  generation_upscales · video_compilations               │
│  compilation_scene_selections · video_overlays          │
│  video_compilation_overlays · broll_recommendations     │
│  character_broll_takes · prompt_generation_tasks        │
│  media_edit_plans · v1_pending_changes · notifications  │
└──────────────────────────┬──────────────────────────────┘
                           │
     ┌─────────────────────┤─────────────────────────┐
     │                     │                         │
     ▼                     ▼                         ▼
┌──────────────┐  ┌─────────────────┐  ┌────────────────────┐
│ Render worker │  │ Anthropic Claude │  │ UseAPI / Google    │
│ (soma-slice- │  │ (claude-sonnet- │  │ Flow               │
│  worker)     │  │  4-6 / opus)    │  │ omni-flash-1.2     │
│              │  │                 │  │                    │
│ 6 role loops:│  │ Prompt gen,     │  │ Video generation   │
│ prompts      │  │ script analysis │  │ Upscaling          │
│ video        │  │ B-roll matching │  │ Audio synthesis    │
│ upscale      │  │ dialogue judge  │  │                    │
│ compile      │  │                 │  │                    │
│ broll        │  └─────────────────┘  └────────────────────┘
│ studio       │
└──────────────┘
                           │
                           ▼
                ┌──────────────────────┐
                │  Supabase Storage    │
                │  bucket: videos      │
                │  (MP4, upscaled MP4) │
                └──────────────────────┘
```

### Request routing

| Path prefix | Host | Purpose |
|---|---|---|
| `/v1/*` | Vercel | V1 user-facing pages (Next.js app router) |
| `/api/v1/*` | Vercel | V1 REST API (called by frontend + webhooks) |
| `/video-projects/*` | Vercel | Legacy workflow pages |
| Worker | Render | All async processing; never serves HTTP |

---

## Part 2 — Complete User Journey (V1 Workflow)

### Stage 0 — Project creation
1. User uploads a portrait image and pastes their script.
2. Frontend POSTs to `/api/v1/video-projects` → creates `video_projects` row (`workflow = 'v1'`).
3. Worker's **prompt loop** picks up the `extract_brief` task → calls Claude → stores `creative_brief` on the project.
4. Worker runs `analyze_script` → returns scene count, dialogue per scene, duration hints → stored as `analysis` JSONB on project.

### Stage 1 — Scene 1 approval (the gate)
1. Worker generates candidates for Scene 1 (`scene1_candidates` task type).
2. Worker queues video generation for Scene 1 takes via `video_generations` rows (`status = 'queued'`).
3. **Video loop** picks up queued rows → submits to UseAPI → polls until complete → downloads MP4 → stores in Supabase Storage → marks `status = 'completed'`.
4. If `V1_AUTO_EDIT=true`: worker's **edit sweep** (`editSweep`) runs Whisper on each completed take, verifies the dialogue, stores result in `video_generations.params.edit`. UI shows pass/fail on each take.
5. User reviews takes on `/v1/[id]/scenes`, selects one, approves it.
6. Approval sets `video_screens.approvedGenerationId` and `video_projects.productionStartedAt` (the one-time gate).

### Stage 2 — Remaining scene generation
1. `productionStartedAt` being set triggers `plan_remaining` prompt task → Claude writes prompts for scenes 2-N.
2. Each scene gets a `generate_prompt` task → Claude generates a UseAPI-format prompt → stored as `screen_prompt_versions`.
3. `generate_prompt_video` tasks queue `video_generations` rows for each scene.
4. Video loop generates, downloads, stores each take.
5. `onTakeCompleted()` auto-selects the FIRST finished take for each scene (scenes 2+ only; Scene 1 stays user-chosen).

### Stage 3 — B-roll matching (parallel to Stage 2)
1. `plan_remaining` also triggers the **B-roll loop** (`processOverlayIngest`, `processCharacterClips`, `runCharacterTakePass`).
2. Generic B-roll: skill recommends stock clips keyed to dialogue phrases → stored in `broll_recommendations` → fetched and stored in `video_overlays`.
3. Character B-roll: `character_broll_takes` tracks image → video generation of a character's face, used as overlay.
4. Worker holds the first cut for up to 30 minutes (`V1_BROLL_HOLD_MINUTES`, default 30) waiting for B-roll. After that it proceeds without missing clips.

### Stage 4 — Auto-editing (if `V1_AUTO_EDIT=true`)
1. `editSweep` checks all selected takes against their expected dialogue via Whisper + Claude judge.
2. Scenes that fail (missed/garbled lines) are regenerated automatically (`origin = 'edit_retry'`), up to `MAX_EDIT_RETRIES = 3` times. Failed retries add 2 extra seconds to the requested duration.
3. Scene 1 is never auto-replaced; it shows an error asking the user to pick another take.
4. When all scenes pass: `dialogueState()` returns `ready = true`.

### Stage 5 — First cut assembly
1. `maybeFirstCut()` → `insertCut()` creates a `video_compilations` row (`kind = 'first_cut'`, `status = 'pending'`).
2. `video_projects.autoCompileQueuedAt` is set (prevents double-queuing).
3. **Compile loop** (`processPendingCompilation`) claims the row → renders via FFmpeg: trim pauses (silence-cut), join scenes, composite B-roll overlays.
4. Finished 720p MP4 stored in Supabase Storage → compilation `status = 'completed'`.
5. `notifications` row of type `first_cut_ready` is inserted → frontend polls and shows "first cut ready" state.

### Stage 6 — Review & revisions
1. User watches the 720p first cut on `/v1/[id]/review`.
2. User can swap individual takes (`selectTake`) → marks stale compilations → presses "Apply" → `applyChanges()` queues a revision.
3. If scenes are still being generated or B-roll is incoming, the apply request is remembered (`applyRequestedAt`) and carried out automatically by `applySweep()`.

### Stage 7 — Approval & 1080p export
1. User approves the cut → `approveCut()`:
   - Sets `video_compilations.approvedAt`.
   - Creates a child `video_compilations` row (`kind = 'export'`).
   - Inserts `generation_upscales` rows for every take in the cut.
2. **Upscale loop** submits each take to UseAPI's upscale endpoint → polls → downloads 1080p MP4 → marks `generation_upscales.status = 'completed'`.
3. `settleExports()` checks all upscales done → marks export compilation `status = 'pending'` for compile loop.
4. Compile loop renders the final 1080p video (same pipeline, using upscaled source files).
5. `notifications` row of type `export_ready` → user can download.

---

## Part 3 — Backend Execution & Sequence Diagram

### Worker architecture

The Render worker (`src/worker/index.ts`) runs a single Node.js process. At startup it acquires a Postgres advisory lock (`pg_try_advisory_lock`) to prevent two instances from running simultaneously. During a deploy it waits up to 10 minutes for the old instance to release the lock.

Each role runs in its own `setInterval` loop:

| Role | Interval | Main functions |
|---|---|---|
| `prompts` | 5 s | `processPromptTasks()` — Claude calls for all task types |
| `video` | 5 s | `runVideoLoop()` — submit/poll/download video generations and upscales |
| `upscale` | 10 s | `runUpscaleLoop()` — dedicated upscale job processing |
| `compile` | 10 s | `productionSweep`, `retrySweep`, `editSweep`, `v1Sweep`, `applySweep`, `settleExports`, `processPendingCompilation` |
| `broll` | 15 s | `processOverlayIngest`, `processCharacterClips`, `runCharacterTakePass` |
| `studio` | 30 s | Studio analysis tasks |

### Generation lifecycle (video_generations.status transitions)

```
queued → submitting → submit_unknown?
              ↓
           pending (UseAPI accepted)
              ↓
          processing (UseAPI running)
              ↓
         downloading (file fetch in progress)
              ↓
          completed ──► onTakeCompleted() → auto-select → maybeFirstCut()
              ↓
           failed (errorMessage set)
```

### Compilation lifecycle

```
pending → (compile loop claims) → processing
       ↓
   completed (outputStoragePath set)
       ↓ (user approves)
   export compilation pending → (upscales finish) → processing → completed
```

---

## Part 4 — Editing Architecture (Claude, Whisper, FFmpeg, Storage)

### Whisper transcription pipeline (`src/lib/edit/audio.ts`)

1. MP4 downloaded from Supabase Storage to a temp directory (`makeWorkDir()`).
2. FFmpeg extracts PCM audio (16kHz mono float32).
3. Whisper (`whisperTranscriber`) transcribes → returns `Word[]` with timestamps.
4. `frameLevels()` computes 20ms frame energy levels → used for silence detection.
5. `keepSegments()` identifies speech segments (pauses filtered).
6. `verifyDialogue()` compares transcript against expected line → verdict: `passed | failed | unsure`.

### Claude judge (`auto-edit.ts:claudeJudge`)

When Whisper returns `unsure` (near-match, possible brand-name or Hinglish spelling difference):
- Calls `callClaude()` with the original line, what was heard, and issue notes.
- Returns `passed` or `failed`.
- Cost: one Claude API call per uncertain take (not per scene per run — result cached in `video_generations.params.edit`).

### FFmpeg render pipeline (`src/lib/edit/render.ts`)

- `renderScene()`: trims each take using the detected speech segments → outputs `.mov`.
- `joinScenes()`: concatenates scene `.mov` files → base MP4.
- `addBroll()`: composites overlay clips onto the base video at computed timecodes → final MP4.
- `checkFinal()`: runs quality checks on the finished video (duration, codec, resolution).

### B-roll placement algorithm (`src/lib/edit/pauses.ts`, `auto-edit.ts`)

1. Dialogue phrases matched to scene word timestamps via `phraseStartMs()`.
2. Each insert mapped through `mapTime()` (accounting for trimmed pauses).
3. `placeInserts()` resolves collisions across tracks (up to 2 tracks).
4. Auto inserts: start after the hook period, end at the nearest clause break (`clauseEnds()`).
5. User-placed inserts: fixed position, not auto-adjusted.

### Storage layout (Supabase Storage bucket: `videos`)

```
videos/
  {projectId}/
    generations/
      {generationId}.mp4          ← 720p take
    upscales/
      {upscaleId}.mp4             ← 1080p take
    compilations/
      {compilationId}.mp4         ← 720p first cut / revision
    exports/
      {compilationId}.mp4         ← 1080p final export
```

---

## Part 5 — Integration Between Editing Pipeline and Main App

### How the UI knows editing state

The `/api/v1/[id]/progress` route aggregates:
- `prompt_generation_tasks` rows → task state per scene
- `video_generations` per scene → `params.edit` verdict
- `broll_recommendations` → B-roll progress
- `video_compilations` → first cut / revision / export status
- `notifications` → first_cut_ready, export_ready events

The frontend `/v1/[id]/progress` page polls this route and renders a progress card per step, including the dialogue check row (`checks.length > 0` when auto-edit is on).

### Notifications table

`notifications` rows are inserted by worker functions and read by the frontend poll. They are **append-only** (`onConflictDoNothing`), deduplicated by `(videoProjectId, type, subjectId)`. Types:
- `first_cut_ready` — first compilation done
- `cut_ready` — revision done
- `cut_failed` — compilation failed
- `take_ready` — a new take of a scene is available (auto-selected or regenerated)
- `take_failed` — a take failed the dialogue check terminally
- `export_ready` — 1080p export ready to download
- `export_failed` — upscale or export render failed

### Edit prompt flow (`?edit=N` deep link)

When a scene fails auto-edit terminally, the progress page shows an "Edit prompt" button that navigates to `/v1/[id]/scenes?edit=N`. The scenes page detects the `edit` search param and auto-opens the prompt editor for that scene number, allowing the user to rewrite the dialogue/prompt and trigger a new generation.

---

## Part 6 — Database & Storage Architecture

### Core tables and relationships

```
video_projects (1)
  ├── video_screens (N)              — one per scene
  │     ├── screen_prompt_versions   — versioned prompts
  │     └── video_generations (N)    — takes per scene
  │           └── generation_upscales — 1080p upscale per take
  ├── video_compilations (N)         — first_cut | revision | export
  │     ├── compilation_scene_selections — which take per scene
  │     └── video_compilation_overlays  — B-roll placed in this cut
  ├── video_overlays (N)             — available B-roll for this project
  ├── broll_recommendations (N)      — skill's recommended clips
  ├── character_broll_takes (N)      — character image→video jobs
  ├── prompt_generation_tasks (N)    — Claude work queue
  ├── notifications (N)              — event log
  ├── media_edit_plans (N)           — trim/silence-cut decisions
  └── v1_pending_changes (N)         — pending duration adjustments
```

### Key column notes

| Column | Notes |
|---|---|
| `video_projects.workflow` | `'v1'` = new flow, `null` = legacy flow |
| `video_projects.productionStartedAt` | Set once when Scene 1 is approved; gates all V1 logic |
| `video_projects.autoCompileQueuedAt` | Prevents double-queuing the first cut |
| `video_projects.applyRequestedAt` | Remembered "apply changes" request; cleared when carried out |
| `video_screens.selectedGenerationId` | The take in the current cut (auto-selected for scenes 2+) |
| `video_screens.approvedGenerationId` | The take the user explicitly approved (Scene 1 only) |
| `video_generations.params.edit` | Cached `TakeCheck` result (Whisper + verdict) |
| `video_compilations.kind` | `first_cut` | `revision` | `export` |
| `video_compilations.staleAt` | Set when selections change after this cut was made |
| `video_compilations.selectionKey` | Hash of scene→generation mapping; prevents duplicate cuts |

### Advisory lock

`SELECT pg_try_advisory_lock(1)` on worker startup. If held by another worker, retries every 30 s for up to 10 minutes then exits. This ensures only one worker processes jobs at a time regardless of Render's rolling deploy behaviour.

---

## Part 7 — Production Deployment & Infrastructure

### Services

| Service | Host | Branch | Deploy trigger |
|---|---|---|---|
| Next.js app | Vercel | `main` | Push to main |
| Render worker | Render | `deploy` | Manual push to deploy |
| Database | Supabase | — | Migrations via Drizzle |

### Worker deploy flow

1. Merge to `main` on GitHub.
2. Fast-forward `deploy` branch to `main` → push.
3. Render detects push → builds (`npm install`) → starts new instance (`npx tsx src/worker/index.ts`).
4. New instance waits up to 10 minutes for advisory lock.
5. Old instance finishes current work → releases lock.
6. New instance acquires lock → begins processing.

### Environment variables (Render worker)

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key for DB + storage |
| `USEAPI_TOKEN` | UseAPI authentication |
| `ANTHROPIC_API_KEY` | Claude calls |
| `V1_AUTO_EDIT` | `true` to enable Whisper dialogue verification |
| `VIDEO_FINAL_UPSCALE` | `false` to disable 1080p upscaling (default: enabled) |
| `V1_BROLL_HOLD_MINUTES` | Minutes to wait for B-roll before cutting (default: 30) |

### Migrations

Drizzle migrations in `drizzle/pg/`. Applied manually via `supabase db push` or the Supabase MCP `apply_migration` tool. Migrations 0030–0038 were applied to production in this session:

| Migration | What it adds |
|---|---|
| 0030 | Script analysis, scene approval timestamps, prompt task metrics |
| 0031 | `generation_upscales` table; `productionStartedAt` on projects |
| 0032 | `approvedAllAt` on projects (legacy gate) |
| 0033 | `selectedGenerationId` on screens |
| 0034 | `workflow` column on projects; `notifications` table |
| 0035 | `broll_recommendations`, `character_broll_takes` tables |
| 0036 | `media_edit_plans` table |
| 0037 | `applyRequestedAt` on projects |
| 0038 | `v1_pending_changes` table |

---

## Part 8 — Failure Scenarios

| # | Scenario | Detection | Recovery |
|---|---|---|---|
| 1 | **UseAPI video generation fails** | `video_generations.status = 'failed'`, `errorMessage` set | Automatic retry with backoff (up to `attempts` limit); user sees "Try again" button on progress page |
| 2 | **AUDIO_GENERATION_FILTERED** | `errorMessage` contains Google filter message | Fixed by removing pronunciation coaching text ("slyce") from UGC v4 skill; skill must not include brand-name Audio coaching |
| 3 | **Dialogue fails Whisper check** | `params.edit.verdict = 'failed'` | Auto-regenerate up to 3 times; if still failing, terminal error shown; user directed to "Edit prompt" |
| 4 | **Compilation render fails** | `video_compilations.status = 'failed'` | `retrySweep` retries automatically; user can manually retry via "Apply changes" |
| 5 | **Upscale fails** | `generation_upscales.status = 'failed'` | Export compilation marked failed with message; user re-approves to retry (finished upscales kept) |
| 6 | **B-roll not ready within hold window** | `brollStillComing()` returns false after hold expires | First cut proceeds without missing B-roll; user can add B-roll and re-apply |
| 7 | **Worker crash mid-compile** | `claimedAt` stale; compile not progressing | `retrySweep` unclaims stale compilations and re-queues |
| 8 | **Double worker instance** | Advisory lock contested | New instance waits; old instance finishes; at most one active worker at any time |
| 9 | **Stale first cut after selection change** | `video_compilations.staleAt` set | User must press "Apply changes"; apply remembers the request and carries it out when ready |
| 10 | **Claude prompt generation fails** | `prompt_generation_tasks.status = 'failed'` | Error shown on progress page with retry button |
| 11 | **UseAPI submit_unknown** | `status = 'submit_unknown'` | Worker re-polls; if job eventually confirmed, continues; if not, retries submission |
| 12 | **Supabase storage download fails** | Exception in download step | Generation retry; `errorMessage` set |
| 13 | **Apply changes conflicts with running cut** | `insertCut` throws `cut_running` | `applyChanges` remembers the request (`applyRequestedAt`); `applySweep` retries when compile finishes |
| 14 | **Scene 1 dialogue fails** | `params.edit.terminal` set for Scene 1 | Terminal error shown; user must select a different take or generate a new one |

---

## Part 9 — Implementation Status

| Feature | Status | Notes |
|---|---|---|
| V1 workflow flag (`workflow = 'v1'`) | ✅ Deployed | |
| Script analysis (Claude) | ✅ Deployed | `analyze_script` task |
| Creative brief extraction | ✅ Deployed | `extract_brief` task |
| Scene 1 candidate generation | ✅ Deployed | `scene1_candidates` task |
| Remaining scene prompt generation | ✅ Deployed | `plan_remaining` + `generate_prompt` |
| Auto scene selection (scenes 2+) | ✅ Deployed | `onTakeCompleted()` |
| First cut auto-compile | ✅ Deployed | `maybeFirstCut()` |
| B-roll hold window | ✅ Deployed | `V1_BROLL_HOLD_MINUTES` |
| Generic B-roll matching | ✅ Deployed | `processOverlayIngest` |
| Character B-roll generation | ✅ Deployed | `processCharacterClips` |
| B-roll overlay compositing | ✅ Deployed | `addBroll()` in FFmpeg pipeline |
| Whisper dialogue verification | ✅ Deployed | `V1_AUTO_EDIT=true` on Render |
| Claude dialogue judge | ✅ Deployed | `claudeJudge()` for `unsure` verdicts |
| Auto-regenerate failed takes | ✅ Deployed | `settleScene()`, up to 3 retries |
| Edit prompt deep link (`?edit=N`) | ✅ Deployed | Progress page → Scenes page |
| 1080p upscaling pipeline | ✅ Deployed | `generation_upscales`; on by default |
| `settleExports()` | ✅ Deployed | Gates export compile on upscales |
| Apply changes / revision flow | ✅ Deployed | `applyChanges()`, `applySweep()` |
| Notifications table | ✅ Deployed | Migration 0034 |
| Silence-cut / pause trim | ✅ Deployed | `keepSegments()`, `renderScene()` |
| UGC v4 skill (no "slyce" coaching) | ✅ Deployed | Fixed AUDIO_GENERATION_FILTERED |

---

## Part 10 — Technical Concerns

### Critical

| Issue | Detail |
|---|---|
| **Single advisory lock = single point of failure** | If the worker crashes without releasing the lock, new instances wait up to 10 minutes then fail to start. No automatic lock release on crash — requires manual Postgres intervention (`SELECT pg_advisory_unlock(1)`) or waiting for session termination. |
| **No idempotency on UseAPI submissions** | `submit_unknown` status exists but recovery relies on re-polling an unknown job ID. If the job was accepted but the job ID was lost, it may be charged twice on retry. |

### High

| Issue | Detail |
|---|---|
| **Whisper runs in-process** | Whisper model is loaded in the worker process for each take check. Memory pressure on Render's instance could cause OOM on concurrent projects. No timeout on transcription. |
| **B-roll hold is wall-clock** | If the worker restarts during the 30-minute B-roll hold, `brollStillComing()` rechecks from current time, potentially cutting early or never proceeding if B-roll generation hangs. |
| **Claude cost on every uncertain take** | `claudeJudge()` is called per uncertain take, not per project. High-volume usage could accumulate significant Claude API spend without a circuit breaker. |
| **No export retry UI** | When an export fails (upscale error), the user must re-approve the cut to retry. The error message explains this but the UX is non-obvious. |

### Medium

| Issue | Detail |
|---|---|
| **`applyRequestedAt` is a single timestamp** | Only one pending apply request is remembered at a time. Rapid successive apply presses collapse into one, which is correct, but the first press may be on a stale state. |
| **Compilation `selectionKey` collision** | The dedup key is a hash of scene→generation pairs. If a collision occurs (theoretical), a cut could be skipped. |
| **Signed URL cache** | `baseImageSignedUrl` cached on the project row. If the cache is stale, image references in generated prompts may 403. TTL is checked but only refreshed on demand. |
| **No rate limiting on UseAPI submissions** | The video loop submits as fast as jobs complete. Under heavy multi-project load this could exhaust UseAPI concurrent job limits. |

### Low

| Issue | Detail |
|---|---|
| **`tsconfig.tsbuildinfo` in git** | Causes merge conflicts on deploy branch. Should be in `.gitignore`. |
| **Worker role intervals are fixed** | No adaptive backoff under load; roles spin even when there is nothing to do. |
| **Notifications table grows unbounded** | No TTL or cleanup on old notification rows. |

---

## Part 11 — Founder Summary

### What Soma V1 is

Soma takes a user's script and a portrait photo and produces a complete short-form UGC video — the kind a brand would use for Instagram or TikTok. The person only has to do two things: pick the best take for Scene 1, and approve the finished cut. Everything else is automatic.

### How it works end-to-end (plain English)

1. **Script in, brief out.** When a project is created, Claude reads the script and writes a "creative brief" — the brand voice, key messages, and scene breakdown. This shapes every video generation.

2. **Scene 1 is the person's choice.** The system generates 3–5 takes of the first scene. The person watches them, picks the one they like, and taps "Start production." That tap is the only mandatory human input after the initial upload.

3. **The machine takes over.** Claude writes video generation prompts for every remaining scene. UseAPI generates the clips. The first finished take of each scene is automatically selected. B-roll is matched from a library and from a generated character image. The system waits up to 30 minutes for B-roll to arrive before cutting without it.

4. **Dialogue is verified.** If auto-editing is on (`V1_AUTO_EDIT=true`), Whisper listens to every take and checks that the speaker said the right line completely. If a take fails, the system generates up to 3 more attempts. If those also fail, the person is told which scene needs a prompt edit.

5. **The first cut assembles itself.** Once all scenes are ready and dialogue checks pass, FFmpeg: trims silence from the edges of each take, joins the scenes, and lays B-roll on top at the right moments. The result is a 720p preview.

6. **Revise without re-generating.** The person watches the 720p cut. They can swap individual scenes (choosing from already-generated takes), and hit "Apply" — the system reassembles without regenerating anything that didn't change.

7. **Approve → 1080p.** One tap approves the cut. The system upscales every take to 1080p in the background, then renders a final 1080p export. The person downloads it.

### What is live today

The full pipeline is deployed and running in production. Auto-editing is on (`V1_AUTO_EDIT=true`). Upscaling is on by default. The Google audio filter bug (caused by "slyce" pronunciation coaching in the skill) has been fixed. Migrations 0030–0038 are applied to production Supabase.

### What to watch

The main operational risk is the single-instance advisory lock — if the Render worker crashes unexpectedly, no new jobs are processed until the Postgres session times out (or the lock is manually released). Consider adding a lock-release health check or a watchdog that calls `pg_advisory_unlock(1)` if the worker process dies without cleanup.

---

```
End-to-end flow (simplified)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Upload photo + script
        │
        ▼
  [Claude] analyze script → scene list, creative brief
        │
        ▼
  [UseAPI] generate 3-5 takes of Scene 1
        │
        ▼
  [Whisper] check each take (if V1_AUTO_EDIT)
        │
  Person picks Scene 1 ◄──────────────────────────────────────┐
        │                                                       │
        ▼                                                       │ fails 3 retries
  [Claude] write prompts for scenes 2-N             [Person edits prompt]
        │                                                       ▲
        ├──► [UseAPI] generate each scene ──► [Whisper] check ─┘
        │
        ├──► [B-roll loop] match + generate character clips
        │
        ▼
  All scenes selected + dialogue passed + B-roll ready
        │
        ▼
  [FFmpeg] trim + join + composite → 720p first cut
        │
        ▼
  Person reviews → optionally swaps takes → Apply
        │
        ▼
  Person approves cut
        │
        ▼
  [UseAPI] upscale all takes to 1080p
        │
        ▼
  [FFmpeg] render 1080p export
        │
        ▼
  Person downloads

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```
