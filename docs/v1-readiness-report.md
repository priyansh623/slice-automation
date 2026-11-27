# Soma V1 readiness report (28 Nov)

## Verdict
**Not ready for your testing.** The workflow runs end to end only with stand-ins, so it still produces test patterns. No real provider call has been made and nothing has been spent.

## What works with real providers
Nothing has been validated with a real provider.

| Integration | State |
|---|---|
| Google Omni 1.2 Flash (useapi) | Code built to the documented API. Request fields checked against the docs. Never called. |
| Claude (script, prompts, planning) | Existing code. Never called in this environment. |
| Nano Banana Pro identity replacement | Adapter built to the documented API and unit tested with a fake. Off unless `IDENTITY_PROVIDER` is set. **Whether it keeps the scene and swaps only the face is unproven.** The replacement prompt is my own wording. |
| R2 storage | Existing code. No bucket available, never exercised. |

## Tested end to end (local app and worker, stand-in providers)
- Sign-in, new project, three Scene 1 takes, approval, remaining scenes, first cut.
- Held regeneration approved once; chosen take never replaced.
- B-roll add and swap, updated video with overlays, export, MP4 download.
- Picture upload as custom B-roll: stored, listed, placed.
- Script locked after Scene 1 approval.
- Failure drills, 10 of 10 passed: rate limit, double approval, provider failure with automatic retry, lost response (never resent without confirmation), worker killed mid-submission, worker restarted while generating, provider join failure (FFmpeg fallback), approval pressed twice.
- Automated: 1,625 tests passed, 54 skipped. Production build compiles. 26 TypeScript errors, the same count as before V1.

Not covered: the 54 skipped tests, real Supabase auth and storage, R2, video upload, Character B-roll in the app, real concurrency or load.

## Fixed in this phase
- Export status: a video changed after export now says so, on the review screen and in the Projects list ("Changed since export").
- The B-roll screen stayed on "Preparing" until reloaded.
- Picture upload added. Character B-roll reference chooser and cost confirmation added (shown only when a provider is configured).

## Output quality
**Unknown.** Every video so far is a test card and every Claude answer is fixed text. Nothing here says anything about likeness, lip sync, voice consistency, prompt quality or B-roll relevance.

Known limits that will apply to real output:
- Omni clips are 720p; export is that file, not 1080p.
- Omni voice can differ between clips (noted in your UGC skill).
- No silence is removed and no transitions are added.
- If the provider cannot join clips, the app joins them with FFmpeg.

## Blockers
| # | Blocker | What I need from you |
|---|---|---|
| 1 | No provider keys in V1 | Fill in `local/env.real.example` yourself: a new useapi token, the Flow account email, an Anthropic key. |
| 2 | No test R2 bucket | A bucket with "test" or "dev" in its name, a token limited to it, and CORS allowing PUT from `http://127.0.0.1:3100`. |
| 3 | Reference repository not loaded | Your Scene Packs folder is here (55 files), but its importer requires R2. Resolves with 2. |
| 4 | B-roll recommendation skill not found | The skill file. Until then nothing is recommended automatically. |
| 5 | Silence-removal skill not found | The skill file. |
| 6 | Silence removal has no audio timing | A decision. Claude cannot hear audio, and you ruled out FFmpeg silence detection and paid transcription. The skill alone cannot do it unless one of those changes, or you have another timing source. |
| 7 | Approval to spend | A first validation needs about 100 Google Flow credits (a two-scene project plus one character replacement with three videos), plus one image and a little Claude usage. |

Items 4 to 6 do not block validating video generation and character replacement.

Cost reference (useapi docs): 720p is 3 credits per second up to 10 s.

## Start and use the app
One time:

    cd ~/Desktop/soma-v1
    bash local/setup.sh

Each in its own terminal:

    node local/stand-ins.mjs
    set -a; . ./.env.local; set +a; npx next dev --hostname 127.0.0.1 --port 3100
    set -a; . ./.env.local; set +a; npx tsx src/worker/index.ts

Open http://127.0.0.1:3100 and sign in with `local@soma.test` / `local-test-only`. New project → choose a Scene 1 take → watch production → review → Make Changes or B-rolls → approve → download.

For real providers (after blockers 1, 2 and 7): back up `.env.local`, copy `local/env.real.example` over it, fill it in, restart the web app and worker. The stand-ins keep running for sign-in. `SOMA_MAX_PAID_REQUESTS` stops paid requests at the number set (12).

## Also worth knowing
Your **live** Projects list probably shows wrong scene counts: the query that caused it here is unchanged in the original code. Production was not touched or checked.

## Screens against the design
See `v1-visual-differences.md`, `v1-design-vs-build-1.jpg` and `v1-design-vs-build-2.jpg` (design on the left).

Nothing was committed, pushed or deployed. All work is in `~/Desktop/soma-v1`.
