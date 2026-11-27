ALTER TABLE video_projects DROP COLUMN IF EXISTS approved_all_at;
DROP INDEX IF EXISTS uq_upscale_one_live;
UPDATE generation_upscales SET status = 'failed' WHERE status = 'cancelled';
CREATE UNIQUE INDEX uq_upscale_one_live ON generation_upscales (video_generation_id, resolution) WHERE status <> 'failed';
