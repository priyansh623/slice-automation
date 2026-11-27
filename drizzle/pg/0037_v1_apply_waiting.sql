-- "Apply changes" pressed while something it needs is still being made: remembered here and done by the worker when it is ready.
-- Additive. Rollback: rollback/0037_down.sql
ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS apply_requested_at BIGINT;
