-- The old application does not know these statuses.
UPDATE video_generations SET status = 'failed' WHERE status IN ('submitting', 'submit_unknown', 'downloading', 'cancelled');
DROP INDEX IF EXISTS idx_vg_batch, idx_vg_job_id, idx_vg_poll, idx_vg_queue;
ALTER TABLE video_generations DROP COLUMN IF EXISTS batch_id, DROP COLUMN IF EXISTS model, DROP COLUMN IF EXISTS provider, DROP COLUMN IF EXISTS params,
  DROP COLUMN IF EXISTS attempts, DROP COLUMN IF EXISTS next_attempt_at, DROP COLUMN IF EXISTS next_poll_at, DROP COLUMN IF EXISTS submitted_at,
  DROP COLUMN IF EXISTS finished_at, DROP COLUMN IF EXISTS metrics;
DROP TABLE IF EXISTS generation_batches;
ALTER TABLE video_screens DROP COLUMN IF EXISTS approved_at;
ALTER TABLE video_projects DROP COLUMN IF EXISTS analysis_at, DROP COLUMN IF EXISTS analysis_script_hash, DROP COLUMN IF EXISTS analysis;
