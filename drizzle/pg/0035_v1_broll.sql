-- V1 B-roll: what the recommendation skill asked for, and the character takes made for it. Additive. Rollback: rollback/0035_down.sql
CREATE TABLE IF NOT EXISTS broll_recommendations (
  id SERIAL PRIMARY KEY,
  video_project_id INTEGER NOT NULL REFERENCES video_projects(id),
  video_screen_id INTEGER NOT NULL REFERENCES video_screens(id),
  kind TEXT NOT NULL CHECK (kind IN ('generic', 'character')),
  asset_ref TEXT NOT NULL,                 -- exactly what the skill named (library clip id or reference repository image id)
  start_offset_ms INTEGER NOT NULL CHECK (start_offset_ms >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
  details JSONB,                           -- anything else the skill returned
  status TEXT NOT NULL,                    -- placed | missing | unplaced | generating | ready | failed
  note TEXT,
  overlay_id INTEGER,
  character_item_id INTEGER REFERENCES character_broll_items(id),
  identity_status TEXT,                    -- character only: queued | working | ready | failed
  identity_attempts INTEGER NOT NULL DEFAULT 0,
  identity_image_path TEXT,
  selected_take_id INTEGER,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_broll_rec ON broll_recommendations (video_screen_id, kind, asset_ref, start_offset_ms);
CREATE TABLE IF NOT EXISTS character_broll_takes (
  id SERIAL PRIMARY KEY,
  recommendation_id INTEGER NOT NULL REFERENCES broll_recommendations(id),
  take_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',   -- queued | submitting | submit_unknown | pending | completed | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  duration_seconds INTEGER NOT NULL,
  job_id TEXT,
  storage_path TEXT,
  error_message TEXT,
  claimed_at BIGINT,
  next_poll_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_broll_take_number ON character_broll_takes (recommendation_id, take_number);
ALTER TABLE broll_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE character_broll_takes ENABLE ROW LEVEL SECURITY;
-- V1 character clips are not made from an approved old-pipeline image: their rows are marked clip_provider = 'v1-omni' and exempt from that gate only.
ALTER TABLE character_broll_items DROP CONSTRAINT IF EXISTS character_broll_video_needs_approved_image;
ALTER TABLE character_broll_items ADD CONSTRAINT character_broll_video_needs_approved_image
  CHECK (clip_status = 'not_started' OR image_status = 'approved' OR clip_provider IS NOT DISTINCT FROM 'v1-omni');
