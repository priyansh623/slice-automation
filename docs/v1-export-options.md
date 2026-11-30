# V1 export (27 November 2026)

**Decided: option D.** The export is the approved 720p compilation, downloaded unchanged. `upscale-takes` stays off. No paid call has been made.
The notes below are kept for introducing 1080p later.

## What the provider documents (useapi.net, read today)
- `POST /videos/upscale` takes the `mediaGenerationId` of a clip made by `POST /videos`; up to 15 s; free to 10 s at 1080p.
- `POST /videos/concatenate` returns the video as base64 only, **with no mediaGenerationId**. So a joined video cannot be passed to upscale.
- A video can be uploaded (`POST /assets`, mp4, 100 MB), but upscaling an uploaded video is **not documented**.
- Upscaled clips can be joined and keep their resolution. Transitions and audio handling of the join are not documented.

## Does "upscale each take, join again" keep the approved composition?
| Aspect | Finding from our code and the documentation |
|---|---|
| Scene order and takes | Same: the export uses the approved cut's recorded takes |
| B-roll placement | Same rows are copied. Placement is by scene start; the compositor refuses if clip lengths and the joined length differ by more than its tolerance |
| B-roll quality | B-roll assets are normalised to 720x1280 and would be stretched to 1080p |
| Re-encoding | With B-roll, FFmpeg re-encodes the picture (audio copied if AAC) |
| Trimming | Nothing is trimmed today. If silence trims are added, the same trims must be sent with the upscaled clips |
| Timing and audio | Upscaled clip length and audio are **unverified** |
| Fallback | If the join fails, FFmpeg re-joins at the stored resolution, which differs from the provider's join |
| Memory | 1080p overlay compositing on a 512 MB worker is likely to run out of memory (it already did at 720p) |

## Options
| Option | Same composition? | Quality | Cost and risk |
|---|---|---|---|
| A. Upscale takes, join, draw B-roll (implemented, switched off) | Expected, not proven | Provider upscale of scenes; B-roll stretched | Several upscales; needs a larger worker |
| B. Upload the approved video, upscale it | Exactly the approved pixels | Best match | **Not documented**; needs an approved test. Limit 15 s per upscale makes it unusable for longer videos |
| C. Scale the approved file ourselves | Identical by construction | No added detail | Free; FFmpeg re-encode; memory |
| D. Export the approved 720p file | Identical | 720p | Free, no work |

To validate 1080p later: one approved test of option A comparing duration, audio and B-roll positions with the approved video.
