-- Migration 0033: every compilation carries an immutable snapshot of the approved selections it was made from (follows 0032).
-- NOT YET APPLIED to any production database. Apply only with explicit approval, after 0032 and BEFORE the code that uses it is deployed.
--
-- Additive only; no row is changed or deleted.
--   * video_compilations.selection_key   stable identifier of the selection: hash of the ordered (scene id, approved generation id) pairs.
--   * video_compilations.snapshot        { projectId, selectionKey, scenes: [{ sceneId, sceneNumber, position, generationId, upscaleId, ... }], upscaling }
--   * video_compilations.stale_at / stale_reason   set when the project's approved selection no longer matches the snapshot. A stale compilation is kept
--                                        as a historical version but is never the project's current final video.
-- Existing compilations have NULL for all four and behave exactly as before (never stale).
--
-- ROLLBACK:
--   ALTER TABLE video_compilations DROP COLUMN IF EXISTS selection_key, DROP COLUMN IF EXISTS snapshot, DROP COLUMN IF EXISTS stale_at, DROP COLUMN IF EXISTS stale_reason;

DO $$
BEGIN
  IF to_regclass('public.video_compilations') IS NULL THEN RAISE EXCEPTION 'Migration 0033 needs the video_compilations table'; END IF;
END $$;

ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS selection_key TEXT;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS snapshot JSONB;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS stale_at BIGINT;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS stale_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_vc_selection ON video_compilations (video_project_id, selection_key) WHERE stale_at IS NULL;
