DROP TABLE IF EXISTS character_broll_takes;
DROP TABLE IF EXISTS broll_recommendations;
DELETE FROM video_compilation_overlays WHERE overlay_id IN (SELECT o.id FROM video_overlays o JOIN character_broll_items i ON i.id = o.character_item_id WHERE i.clip_provider = 'v1-omni');
DELETE FROM video_overlays WHERE character_item_id IN (SELECT id FROM character_broll_items WHERE clip_provider = 'v1-omni');
DELETE FROM character_broll_items WHERE clip_provider = 'v1-omni';
ALTER TABLE character_broll_items DROP CONSTRAINT IF EXISTS character_broll_video_needs_approved_image;
ALTER TABLE character_broll_items ADD CONSTRAINT character_broll_video_needs_approved_image CHECK (clip_status = 'not_started' OR image_status = 'approved');
