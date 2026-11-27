# V1 frontend integration (28 November 2026)

**Not checked in a browser.** The app cannot run here (no local database or sign-in). Verified only by type check, build, and tests of the requests and data.
The screens are functional and plain: they do not follow the Soma design yet.

New-workflow projects open under `/v1/[id]`; `video-projects/[id]/layout.tsx` redirects them. Other projects keep the old screens, unchanged.
All V1 requests are in `src/lib/v1/client.ts`; a test checks each one against a real route and method. Paths below are under `/api/v1/video-projects/[id]/`.

| Screen | Does | Calls | Incomplete |
|---|---|---|---|
| 1 Create (existing page) | Creates the project, then redirects | `POST /video-projects` | Unchanged page |
| 2 Breakdown | Edit dialogue and length, approve, retry analysis, change script | `v1`, `progress`, `analysis`, `breakdown`, `approve-breakdown`, `script` | Cannot add or remove scenes; typo suggestions not shown |
| 3 Scene 1 | Waits for all takes, compare, choose, edit prompt or one section, generate | `screens/1/candidates`, `approve`, `prompt`, `prompt-sections`, `generate`, `generations/[gid]/retry` | Plain placeholder instead of shimmer on the character image; take lengths shown are the requested ones, not measured |
| 4 Production | Five rows from task statuses, attempts and errors; retries | `progress`, `v1` (retry), `apply-changes` | — |
| 5 First cut | Player, length (measured by the player), scene and B-roll counts | `compilations/[cid]/video`, `approve` | — |
| 6 Make changes | Scenes, current take on Play, alternatives on open, select, edit, regenerate, confirm paid takes after a script change | `takeUrl`, `candidates`, `select`, `v1` (generate) | No add, delete or restore scene |
| 7 B-roll | Per-scene list, add, replace and remove library clips, start, length and trim by number, character takes | `composition`, `broll-library`, `character-library`, `overlays`, `broll-takes` | No visual timeline or dragging, no library search box; adding character B-roll switched off |
| 8 Preparing / final review | Progress for the queued video, then review, approve, download | `progress?`, `approve`, `compilations/[cid]/download` | A failed download shows the browser's error; press Download again |

## API mismatches and limitations
1. Resolved: **Apply changes waits** for generating scenes, B-roll being prepared and an earlier video still being made (migration `0037`); the worker then starts it. A failed or never-queued scene is still reported at once.
2. **The Projects list still judges status by approvals**, so V1 projects can show "In production" after the video is finished, and "Compiled" ignores approval.
3. Notifications appear only inside a project's screens.
4. B-roll editing needs `BROLL_OVERLAYS_ENABLED`.
5. Video length is not stored by the backend.
6. If a B-roll skill recommends character B-roll before a provider is connected, its takes wait queued and **would run once one is connected**. This needs a confirmation step before connecting.
7. Leaving and returning is safe: all work is in database jobs, and screens only read.

## Requests
A screen reads the project and progress once; only the progress read repeats (every 4 s, only while work runs, paused when hidden). Takes, libraries and video links are read when opened. Review and Scene 1 ask for the media they show on arrival.

## Old approval flow: NOT removed
Removal was conditional on the screens being confirmed to use the new flow. They are written to, but unconfirmed in a browser.

## Needs your decision
1. Decided: Apply changes waits (done).
2. Apply the Soma design now, or after the local run?
3. Install Docker so the screens can be run and checked locally.
4. Still open: silence-removal and B-roll skills; audio timing for Claude; face-replacement test; Google Flow project setting.
