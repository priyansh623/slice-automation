DROP INDEX IF EXISTS idx_vc_selection;
ALTER TABLE video_compilations DROP COLUMN IF EXISTS stale_reason, DROP COLUMN IF EXISTS stale_at, DROP COLUMN IF EXISTS snapshot, DROP COLUMN IF EXISTS selection_key;
