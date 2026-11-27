-- Trim decisions kept apart from the media (originals are never changed). The newest row of a take applies. Additive. Rollback: rollback/0036_down.sql
CREATE TABLE IF NOT EXISTS media_edit_plans (
  id SERIAL PRIMARY KEY,
  video_generation_id INTEGER NOT NULL REFERENCES video_generations(id),
  trim_start_ms INTEGER NOT NULL DEFAULT 0 CHECK (trim_start_ms >= 0),
  trim_end_ms INTEGER NOT NULL DEFAULT 0 CHECK (trim_end_ms >= 0),
  source TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_edit_gen ON media_edit_plans (video_generation_id, id DESC);
ALTER TABLE media_edit_plans ENABLE ROW LEVEL SECURITY;
