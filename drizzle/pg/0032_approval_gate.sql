-- Migration 0032: the project-wide approval gate (follows 0031).
-- NOT YET APPLIED to any production database. Apply only with explicit approval, after 0031 and BEFORE the code that uses it is deployed.
--
-- Additive / index-only. No row is changed or deleted.
--   * video_projects.approved_all_at   set (compare-and-set, under the project row lock) when EVERY active scene has an explicitly approved, completed generation;
--                                      cleared when any approval is withdrawn or replaced. 1080p upscales are queued only while it is set.
--   * uq_upscale_one_live              now also ignores 'cancelled' upscales (a queued upscale whose approval was withdrawn before it was sent), so the
--                                      same generation can be approved again later without a duplicate-key error. Still one live upscale per generation.
--
-- ROLLBACK:
--   UPDATE generation_upscales SET status = 'failed' WHERE status = 'cancelled';
--   DROP INDEX IF EXISTS uq_upscale_one_live;
--   CREATE UNIQUE INDEX uq_upscale_one_live ON generation_upscales (video_generation_id, resolution) WHERE status <> 'failed';
--   ALTER TABLE video_projects DROP COLUMN IF EXISTS approved_all_at;

DO $$
BEGIN
  IF to_regclass('public.generation_upscales') IS NULL THEN
    RAISE EXCEPTION 'Migration 0032 needs migration 0031 first';
  END IF;
END $$;

ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS approved_all_at BIGINT;

DROP INDEX IF EXISTS uq_upscale_one_live;
CREATE UNIQUE INDEX uq_upscale_one_live ON generation_upscales (video_generation_id, resolution) WHERE status NOT IN ('failed', 'cancelled');
