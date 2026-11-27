DROP TABLE IF EXISTS notifications;
DROP INDEX IF EXISTS uq_vc_one_export;
DROP INDEX IF EXISTS uq_vc_one_active_per_project;
-- Export rows have no meaning without the kind column.
DELETE FROM compilation_scene_selections WHERE compilation_id IN (SELECT id FROM video_compilations WHERE kind = 'export');
DELETE FROM video_compilations WHERE kind = 'export';
ALTER TABLE video_compilations DROP COLUMN IF EXISTS approved_by, DROP COLUMN IF EXISTS approved_at, DROP COLUMN IF EXISTS parent_compilation_id, DROP COLUMN IF EXISTS kind;
CREATE UNIQUE INDEX uq_vc_one_active_per_project ON video_compilations (video_project_id) WHERE status IN ('pending', 'processing');
ALTER TABLE video_screens DROP COLUMN IF EXISTS selected_generation_id;
ALTER TABLE video_projects DROP COLUMN IF EXISTS workflow;
