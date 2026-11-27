-- Migration 0031: 1080p upscaling as its own persistent job stage, one-time production/auto-compile markers, compile provenance (follows 0030).
-- NOT YET APPLIED to any production database. Apply only with explicit approval, BEFORE the code that uses it is deployed.
--
-- Additive only; every existing row keeps working.
--   * generation_upscales                 one row per upscale job of a generation: its own status, provider job id, resulting media id and stored file.
--                                         The ORIGINAL generation (video_generations.video_storage_path, 720p) is never changed or replaced.
--                                         A partial UNIQUE index allows at most one live (not failed) upscale per generation and resolution,
--                                         so a duplicate paid upscale cannot be created even by concurrent requests or workers.
--   * video_projects.production_started_at   set exactly once, atomically, by the first approval of Scene 1: only that call starts the remaining production.
--   * video_projects.auto_compile_queued_at  set exactly once, atomically, when the automatic final compilation is queued.
--   * video_compilations.metrics / source_resolution / fallback_reason   how long the join took, whether every clip was an upscaled 1080p file
--                                         ('1080p') or at least one was the original 720p ('720p'), and why FFmpeg was used instead of Flow (if it was).
--
-- ROLLBACK (nothing else depends on these objects until the new code is deployed):
--   DROP TABLE IF EXISTS generation_upscales;
--   ALTER TABLE video_projects DROP COLUMN IF EXISTS production_started_at, DROP COLUMN IF EXISTS auto_compile_queued_at;
--   ALTER TABLE video_compilations DROP COLUMN IF EXISTS metrics, DROP COLUMN IF EXISTS source_resolution, DROP COLUMN IF EXISTS fallback_reason;

DO $$
BEGIN
  IF to_regclass('public.video_generations') IS NULL OR to_regclass('public.video_compilations') IS NULL THEN
    RAISE EXCEPTION 'Migration 0031 needs the core video tables';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS generation_upscales (
  id SERIAL PRIMARY KEY,
  video_generation_id INTEGER NOT NULL REFERENCES video_generations(id),
  resolution TEXT NOT NULL DEFAULT '1080p',
  status TEXT NOT NULL DEFAULT 'queued',   -- queued | submitting | submit_unknown | pending | processing | downloading | completed | failed
  job_id TEXT,
  media_generation_id TEXT,                -- the upscaled clip's id (what concatenation takes)
  storage_path TEXT,                       -- the stored 1080p file (separate from the original generation file)
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT,
  next_poll_at BIGINT,
  claimed_at BIGINT,
  submitted_at BIGINT,
  finished_at BIGINT,
  error_message TEXT,
  metrics JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_upscale_one_live ON generation_upscales (video_generation_id, resolution) WHERE status <> 'failed';
CREATE INDEX IF NOT EXISTS idx_gu_queue ON generation_upscales (next_attempt_at, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_gu_poll ON generation_upscales (next_poll_at) WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_gu_generation ON generation_upscales (video_generation_id);
ALTER TABLE generation_upscales ENABLE ROW LEVEL SECURITY;

ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS production_started_at BIGINT;
ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS auto_compile_queued_at BIGINT;

ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS metrics JSONB;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS source_resolution TEXT;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS fallback_reason TEXT;
