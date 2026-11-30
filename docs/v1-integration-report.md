# Connecting V1 to the existing Soma setup (28 Nov)

## Found
| Integration | Where it lives | Readable from this machine |
|---|---|---|
| useapi token, Flow account | main app `.env.local`, Vercel, Render | Yes |
| Anthropic key | Vercel and Render. Empty in the main app's local file | No. Vercel returns it empty ("sensitive") |
| R2 account, buckets, keys | Vercel (and presumably Render) | No. Returned empty the same way |
| Scene Packs | Already in the main app: 9 packs, 55 images; 105 B-roll clips; files on R2 | Rows yes; files need R2 |
| Supabase | Project "Slice - Soma Automation" (eu-west-3), 40 tables | Settings yes |

A sibling folder, `soma-workflow/.env.local`, has an Anthropic key that the free models check accepts. It is NOT connected: it is not the main app's configuration.

## Connected
- **useapi / Google Flow:** account health OK, 3,356 credits (2,138 subscription, 1,218 top-up). **Omni 1.2 Flash is listed** with portrait 720p reference-to-video, 3 to 15 s. Free check only; nothing generated. Nano Banana Pro cannot be confirmed without a paid call.

## Not connected
- **Anthropic:** no usable value from the main app.
- **R2:** no values. Code is ready: every write and delete goes under `v1-local/`, existing files are only read, and this is tested with a fake S3 client.
- **Scene Packs:** waiting on R2.
- **Supabase:** V1 still uses a local database and a stand-in sign-in. Production has none of V1's tables or columns (migrations 0030 to 0038).

## Supabase options (needs your decision, nothing done)
1. Keep V1's database local (recommended until release). Nothing in production changes.
2. Apply the 9 migrations to the existing project. They are additive, but it is a production migration and the live app shares the tables.
3. A Supabase development branch. It costs money.

## First validation cost (nothing sent yet)
**Step 1, possible now with useapi alone:** one 3 s Omni 1.2 Flash clip = **9 credits**.

**Step 2, the whole workflow (needs Anthropic):** two-scene script.
| Item | Credits |
|---|---|
| Scene 1 takes (4, 6, 8 s) | 54 |
| Scene 2 (6 s) | 18 |
| Character takes, three of 3 s (needs R2 for the Scene Packs) | 27 |
| One Nano Banana Pro image | not listed by the account; unknown |
| **Total** | **99 plus the image** |
Claude: about 4 requests, roughly 40,000 input tokens (an estimate from the skill's size; not priced here). Automatic retries of a failed take add credits; the request caps limit this.

Prices are the account's own list: 3 credits per second up to 10 s at 720p.

## How it is wired
`local/connected.mjs` reads only the named settings and passes them to one process. No secret is written to a file or printed. `vercel env run` was used; it hands its child all production variables, and everything except the five R2 names is dropped. Paid generation and Claude requests are refused unless a number is given on the command line. The database must be local. No existing env file, production setting, record or file was changed.

## First real validation (approved, 9 credits)
One Omni 1.2 Flash request, 3 s, 720p portrait, reference image `Scene Packs/1/main_image.png`. Accepted, completed and downloaded through the app's own provider code. Balance 3,356 to 3,347.
- File: `v1-omni-validation-3s.mp4`: 720x1280, 24 fps, H.264, 3.0 s, AAC audio (quiet: mean -30.8 dB).
- Frames: same face, hair, shirt, bracelet, laptop, phone and wall as the reference; the hand moves from chin to keyboard, he smiles and his mouth moves; no on-screen text.
- Not verified: the spoken words, lip sync and voice (needs a person to listen). One clip says nothing about consistency across scenes.
- Not exercised: the worker's queue, storage, joining, Claude prompts.

## Claude validation (approved key from `soma-workflow`, 2 requests)
Script analysis: two scenes of 6 s, no typos. Scene 1 prompt: detailed, matches the reference photo (`v1-real-scene1-prompt.md`).
Found: Claude opened the prompt with a note to the reader saying the line fits 4 s, not 6. The app would have sent that note to the video model; now removed (also on this test project). The original repository has the same handling.
Three takes (4, 6, 8 s) are queued and NOT sent.

## First full real run (approved)
Two scenes through the app: script analysis, Scene 1 prompt, three takes (4, 6, 8 s), the 6 s take approved by the owner, Scene 2 planned (4 s), generated, joined by Google Flow, approved and downloaded (`v1-real-export.mp4`: 720x1280, 24 fps, 10.0 s).
Spend: 66 Google Flow credits (3,347 to 3,281); joining cost none. 3 Claude requests. No failures or retries.
**Quality problem: a hard jump at the scene join.** Scene 1 ends closer in, arms resting on the table; Scene 2 restarts from the reference photo (wider, hand on chin), because every scene is generated from the same image. The 6 and 8 s takes also drift closer during the clip, and the laptop logo is missing in some frames.
Not verified: speech, lip sync, voice match between scenes (needs listening).
Not covered: R2 (outputs are stored locally), Character B-roll, Nano Banana Pro, B-roll recommendations, silence removal, regeneration and B-roll overlays with real media.

## R2 and libraries connected
R2 values added by the owner to `local/secrets.env`. Write, read and delete under `v1-local/` work in both buckets. Records copied read-only from the main database with `local/copy-libraries.mjs`: 9 packs, 55 scene images, 105 B-roll clips (98 visible), 49 categories, 215 storage records. Files stay where they are in R2. Both load in the app. Not tested: browser video upload to R2, Nano Banana Pro.

## Character B-roll, first real run (approved: one video)
Scene image `8/showing_credit_card`, character `1/main_image`. Nano Banana Pro replaced the face and hair and kept the scene, pose, clothes and card (`v1-character-compare.jpg`); no credits charged. One 3 s Omni video: 9 credits (3,281 to 3,272), stored under `v1-local/`, placed on Scene 1's timeline. The app normally makes three takes; two were removed for this test.
Not done: applying it into a new assembled video.
