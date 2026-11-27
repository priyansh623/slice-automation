# API efficiency: before / after (local measurements)

Setup: isolated local QA copy, production build, local Postgres, fake storage / auth / providers. Project 8: 8 scenes x 3 generations, 64-clip library, 3 Scene Packs (49 images).
Timings are server work only (no Supabase or network latency), so use request counts and sizes as the evidence; do not read the milliseconds as production times.

| Screen | Requests before -> after | Notes |
|---|---|---|
| Projects list (10 projects) | 1 (20.8 KB) -> 1 (5.9 KB) | 10 per page, newest first, name search + status filter in the database; scripts no longer sent |
| Breakdown (scenes exist) | 2 -> 2 | never starts analysis again; analysis is a queued job started by Create Project |
| Details -> B-roll (nothing generated) | 8 -> 3 | project and selection no longer read twice; library, packs, assets no longer read |
| B-roll landing | 5 (~106 KB) -> 1 (3.6 KB) | no library, no packs, no project read |
| Generic picker | 7 (~155 KB) -> 3 (~24 KB) | 20 clips per page from the server, library not downloaded (was downloaded twice) |
| Character picker | 10 (~75 KB) -> 4 (7.8 KB for the page of 15) | 15 images per page, 3 x `assets?limit=200` gone |
| Scenes, first entry | 6 (~27 KB) -> 4 (~14 KB) | no composition, no deleted list, narrow project read (7 KB -> 3.3 KB) |
| Scenes, switching scene | 5 -> 3 | selection/composition/deleted-list no longer re-read |
| Composition, every 4 s while busy | 2 requests + 1 DB write -> 1 request, 0 writes | no `populate` in the cycle |
| Compile / Review load | project 7 KB -> summary 1.3 KB | |
| Scenes, while a video generates | scene-data 7.8 KB / 5 s + project 7 KB / 4 s -> `status` 1.3 KB at 3 s, 6 s, 12 s | stops when nothing is active; none while the tab is hidden |

Measured: `video_projects` row updates over 25 s of Composition polling: 5 before, 0 after.

## Not done / needs your decision
- Supabase Realtime not used (needs RLS policies = migration); the status endpoint is used instead.
- The typos found by the breakdown travel on the finished job (`prompt_generation_tasks.error_message` as JSON). A real column would be cleaner but needs a migration.
- "Generate all" keeps the Scene 1 rule: the other scenes need the creative brief that comes from the approved Scene 1, so they are reported as blocked until it is approved.
- New env limits (defaults): `PROMPT_CONCURRENCY=3`, `VIDEO_MAX_INFLIGHT=10`.
