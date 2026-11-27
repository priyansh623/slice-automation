-- Migration 0030: persistent, phase-aware video generation jobs, candidate batches, persisted script analysis (follows 0029).
-- NOT YET APPLIED to any production database. Apply only with explicit approval, BEFORE the code that uses it is deployed.
--
-- Additive only. Every existing row keeps working (all new columns are nullable or have defaults; no data is changed or deleted).
--   * generation_batches                 groups the generations of one scene that are produced together (e.g. Scene 1 duration candidates).
--   * video_generations.batch_id         the candidate batch a generation belongs to (NULL = a single generation, as before).
--   * video_generations.model/provider/params   what was asked for: model id, provider, and the request parameters (duration, aspect ratio, resolution).
--   * video_generations.attempts / next_attempt_at / next_poll_at   retry count with back-off, and when the provider job is next checked.
--   * video_generations.submitted_at / finished_at / metrics        timings for throughput measurement (queue wait, submit, provider, download, upload).
--   * video_generations.status gains the phases 'submitting', 'submit_unknown' and 'downloading' (text column, no constraint to change).
--   * video_screens.approved_at          when the current take was approved (needed for "approval -> remaining scenes ready" timing).
--   * video_projects.analysis / analysis_script_hash / analysis_at   the persisted result of the one script analysis, and the script it was made for.
--
-- ROLLBACK (safe: nothing else depends on these objects until the new code is deployed):
--   DROP INDEX IF EXISTS idx_vg_queue, idx_vg_job_id, idx_vg_batch, idx_vg_poll;
--   ALTER TABLE video_generations DROP COLUMN IF EXISTS batch_id, DROP COLUMN IF EXISTS model, DROP COLUMN IF EXISTS provider, DROP COLUMN IF EXISTS params,
--     DROP COLUMN IF EXISTS attempts, DROP COLUMN IF EXISTS next_attempt_at, DROP COLUMN IF EXISTS next_poll_at, DROP COLUMN IF EXISTS submitted_at,
--     DROP COLUMN IF EXISTS finished_at, DROP COLUMN IF EXISTS metrics;
--   DROP TABLE IF EXISTS generation_batches;
--   ALTER TABLE video_screens DROP COLUMN IF EXISTS approved_at;
--   ALTER TABLE video_projects DROP COLUMN IF EXISTS analysis, DROP COLUMN IF EXISTS analysis_script_hash, DROP COLUMN IF EXISTS analysis_at;
--   (Rows in the new phases 'submitting' / 'submit_unknown' / 'downloading' must first be set to 'failed' or 'pending' before rolling back the code.)

DO $$
BEGIN
  IF to_regclass('public.video_generations') IS NULL OR to_regclass('public.video_screens') IS NULL THEN
    RAISE EXCEPTION 'Migration 0030 needs the core video tables';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS generation_batches (
  id SERIAL PRIMARY KEY,
  video_screen_id INTEGER NOT NULL REFERENCES video_screens(id),
  prompt_version_id INTEGER NOT NULL REFERENCES screen_prompt_versions(id),
  kind TEXT NOT NULL DEFAULT 'candidates',          -- 'candidates' | 'single' | 'generate_all'
  params JSONB,                                      -- what was requested: { durations: [...], recommendedSeconds, ... }
  created_by UUID,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gb_screen ON generation_batches (video_screen_id);
ALTER TABLE generation_batches ENABLE ROW LEVEL SECURITY;

ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES generation_batches(id);
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS provider TEXT;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS params JSONB;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS next_attempt_at BIGINT;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS next_poll_at BIGINT;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS submitted_at BIGINT;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS finished_at BIGINT;
ALTER TABLE video_generations ADD COLUMN IF NOT EXISTS metrics JSONB;

-- Queue / poll lookups: only rows that can still be worked on are indexed.
CREATE INDEX IF NOT EXISTS idx_vg_queue ON video_generations (next_attempt_at, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_vg_poll ON video_generations (next_poll_at) WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_vg_job_id ON video_generations (job_id) WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vg_batch ON video_generations (batch_id) WHERE batch_id IS NOT NULL;

ALTER TABLE video_screens ADD COLUMN IF NOT EXISTS approved_at BIGINT;

ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS analysis JSONB;
ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS analysis_script_hash TEXT;
ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS analysis_at BIGINT;
