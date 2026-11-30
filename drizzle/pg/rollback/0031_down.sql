DROP TABLE IF EXISTS generation_upscales;
ALTER TABLE video_projects DROP COLUMN IF EXISTS auto_compile_queued_at, DROP COLUMN IF EXISTS production_started_at;
ALTER TABLE video_compilations DROP COLUMN IF EXISTS fallback_reason, DROP COLUMN IF EXISTS source_resolution, DROP COLUMN IF EXISTS metrics;
