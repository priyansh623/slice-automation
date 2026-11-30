# Soma B-roll system audit (28 Nov)

**Scope and method.** Code: the live app repository (`soma-slice-automation`, commit ac99c7d); V1 differences are in a separate note in section 6. Data: read-only `SELECT`s on the live database. Media: one library clip and several Scene Pack images were opened and looked at. Nothing in code, data, schema or assets was changed.

## 1. Architecture overview

Two separate libraries with different schemas, in one Postgres database, with files in Cloudflare R2.

```
Generic:    broll_clips ─┬─ broll_clip_categories ─ broll_categories (2 levels)
                         └─ broll_clip_brands
            └─> video_overlays (kind='generic') ─> worker makes a silent 720x1280 copy ─> compilation

Character:  studio_packs ─ studio_assets ─ studio_asset_metadata
            └─> character_broll_items ─> image replacement (studio_jobs/outputs) ─> approval
                ─> image-to-video ─> video_overlays (kind='character') ─> compilation
```

- Web app: Next.js. Background work: one worker process (`src/worker/index.ts`).
- Recommendation today is **word and concept matching, not AI**, for generic clips; for Character it is a **Claude call that ranks packs** (not individual images).

## 2. Database schema and relationships

Definitions: `src/db/schema.pg.ts`; SQL: `drizzle/pg/0020–0029`.

| Table | Key | Links | Columns |
|---|---|---|---|
| `broll_clips` | `id` | — | `user_id, title, storage_path, thumbnail_storage_path, signed_url, signed_url_expires_at, thumbnail_signed_url, thumbnail_signed_url_expires_at, mime_type, file_size_bytes, duration_seconds, ai_tags, ai_mood, ai_scene_type, ai_subjects, ai_summary, processing_status, processing_error, claimed_at, review_status, reviewed_at, reviewed_by, user_tags, category, notes, quality_rating, subject, activity, setting, brand, description, created_at, updated_at` (+ legacy `clearance_status`, not read) |
| `broll_categories` | `id`; unique `(slug, brand_scope)` | `parent_id` → self | `name, slug, description, scope('soma'\|'brand'), brand_scope, sort_order` |
| `broll_clip_categories` | `(clip_id, category_id)` | both FKs, cascade | `created_at` |
| `broll_clip_brands` | `id` | `clip_id` FK | `brand_name, role (hero\|incidental\|client_product\|unresolved), note`, legacy `clearance_status` |
| `broll_feedback` | `id` | `clip_id` | `text, next_action` — **0 rows** |
| `studio_packs` | `id`; `import_key` | — | `name, description, profile (jsonb), profile_stale, archived_at` |
| `studio_assets` | `id`; unique `storage_key`, `(id, pack_id)`; `import_key` (IMG-001…) | `pack_id` FK (one pack per image) | `thumb_key, original_filename, mime, size_bytes, width, height, sha256, ingest_group, analysis_status, analysis_error, analysis_attempts, archived_at` |
| `studio_asset_metadata` | `asset_id` | 1:1 with asset | `ai (jsonb), manual (jsonb), imported (jsonb), ai_model, ai_version, ai_analyzed_at, search_tsv (generated)` |
| `storage_objects` | `(bucket, key)` | by path string | `provider, size_bytes, content_type, sha256` |
| `character_broll_items` | `id` | `video_project_id`, `studio_asset_id`, `studio_job_id`, `studio_output_id` | `intended_action, image_status, motion_prompt, clip_status, clip_provider, clip_storage_path, clip_duration_ms …` |
| `video_overlays` | `id` | `broll_clip_id` or `character_item_id`; `anchor_screen_id` | `kind, track, start_offset_ms, duration_ms, source_start_ms, asset_storage_path, status, placement_source` |

Visibility rules:
- Generic (`src/lib/broll-visibility.ts`): at least one category **and** `review_status` not in `on_hold, archived, rejected`.
- Character (`listLibraryAssets`): image and its pack both have `archived_at IS NULL`.

## 3. Generic B-roll data structure

**Counts:** 105 clips, 98 visible. The 7 hidden ones have no category; 4 of them are also archived (3) or on hold (1). Status values present: `unreviewed` 101 (nothing has ever been "approved"). Durations 3–6 s (median 5); **7 have no duration**. Storage keys: `<userUuid>/broll/<file>.mp4|webm`.

**Field coverage (of 105):**

| Filled | Fields |
|---|---|
| 98–105 | `title` 105, `user_tags` 104, `subject` 102, `description` 99, `notes` 99, `duration_seconds` 98 |
| partial | `activity` 77, `setting` 71, `ai_tags` 29, `brand` 27 |
| **empty (0)** | `ai_summary, ai_mood, ai_scene_type, ai_subjects, category, quality_rating, thumbnail_storage_path, reviewed_at` |

`user_tags` is a JSON string array in a text column. `notes` holds JSON (`schema: "broll-classification/v1"`) with `clipId, sourceFilename, confidence, clearance, clientProduct, brands, flags, review`. Flags include `client` (28), `brand` (37), `market` (24), `text` (23), `low_light` (9), and privacy items such as "personal financial data on screen" (1), "staff full name printed" (1).

Real example (clip 2): title "Holding a payments app up to a counter terminal"; subject "Phone at payment terminal counter"; activity "Using phone at terminal"; setting "Cafe"; tags `payment, app, phone payment, cafe, qr code, counter, terminal, client product`; description "At a cafe counter, a hand holds a phone showing a purple payments screen with a keypad toward a point of sale terminal…". I opened this clip: **the description is accurate**. One clip checked; this is not a quality guarantee for the rest.

Most common settings: Street/outdoor 12, Cafe 9, Cab/auto 6, Home living room 6, Car 6, Clothing store 6. Activities: Payment 13, Checking app activity 11, Riding 8, Drink 7.

**Categories** (IDs; visible clips counted per exact category, clips may have 1–3):

| Top (id) | Sub-categories (id: clips) |
|---|---|
| Shopping (12: 0) | In-store browsing 13:6, Checkout & payment 14:5, Product display 15:2, Bags & after purchase 51:7 |
| Food (10: 1) | Café & coffee 16:6, Restaurant dining 17:6, Street food 18:9, At home 52:3 |
| Groceries (1: 2) | Supermarket aisles 19:2, Fresh produce 20:0, Checkout 21:0 |
| Payments (2: 1) | Mobile payment 22:11, Card tap 23:2, Banking app 24:3, Rewards & cashback 49:6 |
| Cards (11: 0) | Card reveal 25:11, Card lifestyle 26:4, Card benefits 27:1 |
| Travel (8: 4) | Airport 28:1, Train & transit 29:1, Road trip 30:2, Cab & ride hailing 50:6 |
| Delivery (6: 0) | Package 31:1, Last-mile 32:0, Courier 33:0, Quick commerce 53:2 |
| Lifestyle (7: 0) | Social outings 34:3, Entertainment 35:7, Relaxation 36:4 |
| Work (5: 0) | Office 37:0, Study 38:2, Collaboration 39:0 |
| UI (9: 1) | App walkthrough 40:9, Dashboard 41:0, Notification 42:0 |
| Home (4: 1) | Interior 46:0, Cooking 47:1, Improvement 48:0 |

No category has a description. Slugs differ from names (`home-living`, `work-education`, `delivery-logistics`, `travel-transport`).

**Not stored for clips:** camera angle, framing, people (count, visibility), objects as a field, actions with timing, orientation/resolution, audio presence, mood, spoken-line suitability.

## 4. Character scene-pack data structure

**Packs** (9 rows; "Cafe", id 1, is archived, which is why the app shows 8 packs and 54 active images of 55):

| id | name | active images | `import_key` |
|---|---|---|---|
| 2 | Eating Out | 11 | cafes-restaurants-eating-out |
| 3 | Home | 6 | home-life |
| 4 | Workspace & Laptop | 6 | workspace-laptop |
| 5 | Gym | 3 | gym-fitness |
| 6 | Travel & Outdoors | 3 | travel-outdoors |
| 7 | Lounge & Relaxed Spaces | 6 | lounge-relaxed-spaces |
| 8 | Plain Backdrop: Portraits & Talking Head | 7 | plain-backdrop-portraits-talking-head |
| 9 | Plain Backdrop: Phone & Payment Moments | 12 | plain-backdrop-phone-payment-moments |

Packs 2–9 have a `description` and a `profile`: `{tags, brand{slice, thirdParty}, objects, concepts, activities, environments, imageCount, analysedCount}`, built by counting image metadata (no model call; `computePackProfile` in `lib/studio/recommend.ts`).

**Images:** PNG, about 1536×2752, up to 8.2 MB; all have a WebP thumbnail. Keys `studio/assets/<uuid>.png`, `studio/assets/thumbs/<uuid>.webp`.

**Per-image metadata is rich.** 54 images have an `imported` layer; `manual` is empty for all; `ai` exists for 1. Effective value per field = manual → imported → ai.

```ts
interface StudioImported {
  fields: { description: string; environment: string; activity: string; camera_angle: string; framing: string;
            lighting: string; character_position: string; objects_props?: string; tags: string[] };      // 54 (objects_props 51)
  composition: { pose: string; gaze: string; face_visibility: string; subject_position: string;
                 subject_scale: string; hand_interaction: string };                                      // 54
  operational: { flags: string[]; brand?: unknown; review?: unknown[]; near_duplicates?: string[] };
  technical: { width: number; height: number; format: string; sha256: string; /* … */ };
  source: object; lineage: object; version: number; status: string;                                       // status = 'needs_human_review' for all 54
}
```

Value examples: camera_angle (eye level, slightly high, slightly low, high, rear 3/4); framing (medium, medium long, medium close up, close up, long full body); pose (standing, seated…); gaze (to camera, down at phone…); face_visibility (full, partial…, not visible). Flags: CROPPED_SUBJECT 20, HAND_OBJECT_INTERACTION 21, FACE_PARTIAL 15, NEAR_DUP_COMPOSITION 13, BRAND_UI 11, MULTI_PERSON_BG 8, FACE_NOT_VISIBLE 3.

**Important:** the data is marked as an unreviewed draft. By design, person descriptions, pose, gaze and position are **excluded** from search (`search_tsv`, migration 0027) and from the pack-ranking prompt (`lib/studio/recommend.ts`, header).

## 5. Asset storage and retrieval

- Everything is in R2 (`storage_objects`: 386 videos-bucket, 355 uploads-bucket rows, all `provider='r2'`). Library originals are in the **uploads** bucket; prepared overlay copies and generated clips in **videos**.
- Access: `getStorage()` (`lib/object-store/index.ts`) → signed URLs. Generic: 24 h, cached in `broll_clips.signed_url` (`lib/broll-signed-url.ts`). 36 clips currently have a cached link.
- Frontend: generic tiles are `<video preload="metadata">` of the **full file** (there are no thumbnails or low-res previews). Scene images use `thumbUrl` (WebP).
- Overlay use: `worker/overlay-ingest.ts` makes a silent 720×1280, 30 fps copy; the original is never modified.

**Media inspection.** A person or program with storage credentials can download any file (I did, read-only). **No AI service in the app looks at video.** What exists:

| Where | What the model sees | Used for the current library? |
|---|---|---|
| `services/broll-processing.ts` | title, plus a thumbnail **if one exists** (none do) | `processPendingBrollClips` has no caller outside its own file and tests |
| `POST /api/v1/broll/bulk/analyze` → `lib/broll-bulk/analyzer.ts` | a few JPEG frames sampled **by the browser** at upload; stores nothing itself | Suggests metadata for bulk upload |
| `lib/studio/analyzer.ts` | one downscaled still image (Claude), structured output | Scene images; 54 are `skipped` (imported data used), 1 `completed` |

So a recommender today can work only from metadata, unless it fetches images or extracts frames itself.

## 6. Existing APIs and reusable services

**Generic**

| Route / function | Purpose |
|---|---|
| `GET /api/v1/broll` | All clips with categories and signed URLs |
| `GET/PATCH/DELETE /api/v1/broll/[id]`, `/[id]/categories`, `/[id]/status`, `/[id]/trim` | One clip |
| `GET /api/v1/broll/categories?brand=` | Category tree |
| `GET /api/v1/video-projects/[id]/broll-library?page&pageSize&q&categoryId&screenId` | **Best existing retrieval:** paged, searched, script-ordered (`lib/broll-picker.ts`) |
| `lib/broll-search.ts` `searchClips(query, clips, categories)` | Pure function: concept lexicon + weights title 5, activity 4, tag 4, brand/subject/setting/description 3, category 2; returns reasons. Searches across all categories |
| `lib/broll-recommend.ts` `recommendClips(scenes, clips, categories)` | Ranks clips per scene using the search concepts; no AI, never selects |

**Character**

| Route / function | Purpose |
|---|---|
| `GET /api/v1/studio/packs`, `/packs/[id]/assets?q&after&limit` | Packs; images with full-text search **within one pack** |
| `GET /api/v1/video-projects/[id]/character-library?page&packIds` | All active images, packs in a given order. No text search |
| `lib/studio/recommend.ts` `recommendPacks(script, packs)` | Claude ranks **packs** with reasons and moments |
| `POST …/broll-selection/recommendations` | Runs that for a project |
| `GET/PUT …/broll-selection`, `POST …/character-start`, `/character-remove` | Picks saved as IDs (`video_projects.broll_selection`) |
| `…/character-broll/[cid]/[action]` | Regenerate / approve / reject image, motion prompt, start video |
| `…/overlays`, `/overlays/populate`, `…/composition` | Timeline |

**Generation integrations (live app)**
- Face/person replacement: Higgsfield Grok Imagine 2.0 (`lib/studio/higgsfield-provider.ts`). Inputs in order: scene image, then character image. Live data: 13 successful jobs.
- Image-to-video: Higgsfield Kling v3 standard (`lib/overlays/clip-provider.ts`), 5 s, silent. **A video job cannot exist before a person approves the image** (API, module and a database CHECK).
- Motion prompt: Claude (`suggestMotionPrompt`, `lib/overlays/character.ts`).
- Scene videos: useapi / Google Flow Omni (`providers/useapi/provider.ts`).

**V1 (local, not live) differs:** Character B-roll uses Nano Banana Pro + Omni with **no image approval step** (`src/services/broll-v1.ts`, `lib/broll-v1/nano-banana.ts`); the library route also returns category counts and a Scene Pack filter; there is an empty plug-in point for your skill:

```ts
// V1: src/lib/broll-v1/skill.ts
interface BrollSkillInput { script: string; scenes: Array<{ sceneNumber: number; dialogue: string; durationMs: number }> }
interface BrollRecommendation { sceneNumber: number; kind: 'generic'|'character'; assetId: number; startMs: number; durationMs: number; category?: string; action?: string; details?: Record<string, unknown> }
interface BrollRecommender { recommend(input: BrollSkillInput): Promise<BrollRecommendation[]> }
```

`assetId` means `broll_clips.id` (generic) or `studio_assets.id` (character). Nothing is registered, so nothing is recommended. The two live-app flows above are not what V1 calls.

## 7. Information available to an AI recommender today

- **Generic:** id, title, description, subject, activity, setting, brand, tags, categories (with hierarchy), brand roles, duration (mostly), classification notes (confidence, flags, review text). Enough to shortlist by meaning.
- **Character:** pack name, description, profile; per image description, environment, activity, objects, camera angle, framing, lighting, position, composition, flags, near-duplicates, thumbnail.
- **Script side:** full script, per-scene dialogue and duration (`video_screens.dialogue`, `duration_seconds`).
- **Pixels:** only if the recommender is given them (thumbnail for images; frames it extracts for clips).

## 8. What is missing

| Gap | Effect |
|---|---|
| Clip frames/thumbnails | Cannot visually inspect or compare clips without extracting frames |
| `activity` on 28 clips, `setting` on 34 | Uneven matching |
| People, camera, framing, objects, action timing for clips | Cannot match shot type or the moment within a clip |
| 7 clips without duration | Cannot check they fit a slot |
| Human review of image metadata | Marked draft; accuracy unverified |
| Enforced usage rights / privacy | `clearance` and privacy flags exist only as text in `notes`; the app ignores them. A recommender could pick a clip with another brand or personal data |
| Quality score, usage history, feedback | `quality_rating` empty, `broll_feedback` empty; only 15 clips have ever been placed |
| Embeddings / semantic index | None |
| Cross-pack image search API | Search exists per pack only |
| Dialogue timing within a scene | Only scene length is known, so start offsets are guesses |
| Coverage | Several categories have 0–2 clips (Groceries, Delivery, Work, Home) |

## 9. Recommended way to expose the data (recommendations, nothing built)

1. **Give the skill a read-only catalogue, not database access.** One server function returning both libraries in one shape, applying the visibility rules above:
```ts
interface CatalogueItem { kind: 'generic'|'character'; id: number; title: string; description: string; activity?: string; setting?: string;
  objects?: string[]; tags: string[]; categories: string[]; durationSeconds?: number; flags: string[];
  shot?: { angle?: string; framing?: string; faceVisibility?: string; gaze?: string }; previewKey?: string }
```
   About 150 items in total today, so the whole text catalogue fits in one model call; no vector database is needed yet.
2. **Two passes:** (a) shortlist per scene from text, using `searchClips` and the pack profiles; (b) send only the shortlisted thumbnails (images) or 3–4 extracted frames (clips) for the model to compare.
3. **Return IDs into the existing `BrollRecommendation` shape** and let the application validate them; allow "nothing fits".
4. **Decide the hard rules first:** which `notes` flags exclude a clip, and whether competitor brands are ever allowed.
5. Later additions, not existing today: stored thumbnails/frames; filled `activity`/`setting`; structured shot and rights fields; reviewed image metadata.

Note a tension to decide: the Studio deliberately keeps person and pose details out of its search and pack ranking. If your skill uses `composition` (pose, gaze, face visibility), that reverses that choice.

## 10. Reference

Useful read-only queries:

```sql
-- visible generic catalogue
SELECT c.id, c.title, c.description, c.subject, c.activity, c.setting, c.brand, c.user_tags, c.duration_seconds, c.notes,
       array_agg(k.slug ORDER BY k.slug) AS categories
FROM broll_clips c JOIN broll_clip_categories l ON l.clip_id = c.id JOIN broll_categories k ON k.id = l.category_id
WHERE c.review_status NOT IN ('on_hold','archived','rejected')
GROUP BY c.id;

-- active scene images with effective metadata
SELECT a.id, p.name AS pack, a.thumb_key, a.storage_key,
       coalesce(m.manual->>'description', m.imported->'fields'->>'description', m.ai->>'description') AS description,
       coalesce(m.manual->>'activity',    m.imported->'fields'->>'activity',    m.ai->>'activity')    AS activity,
       m.imported->'composition' AS composition, m.imported->'operational'->'flags' AS flags
FROM studio_assets a JOIN studio_packs p ON p.id = a.pack_id LEFT JOIN studio_asset_metadata m ON m.asset_id = a.id
WHERE a.archived_at IS NULL AND p.archived_at IS NULL;
```

(The app's own precedence is the SQL function `studio_effective(ai, manual, imported, field)`.)

Files: `src/db/schema.pg.ts` · `src/lib/broll-{search,recommend,picker,visibility,signed-url,classification,access}.ts` · `src/lib/broll-bulk/` · `src/services/broll-processing.ts` · `src/lib/studio/{repository,recommend,analyzer,analysis-schema,higgsfield-provider,character}.ts` · `src/lib/overlays/{service,selection,arrange,character,clip-provider,composition}.ts` · `src/worker/{overlay-ingest,character-clips,studio}.ts` · `src/app/api/v1/{broll,studio,video-projects/[id]}/…` · `drizzle/pg/0020–0029` · `scripts/{broll-classify,broll-import,broll-bulk-analyze}.ts`, `scripts/studio-import/`.

## Not checked
Accuracy of metadata beyond one clip and a few images; audio in clips; the older `scripts/` classification runs; brand-scoped categories in use (all seen are `soma`).
