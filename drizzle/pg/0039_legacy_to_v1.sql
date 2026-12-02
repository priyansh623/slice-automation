-- Moves every project made in the earlier workflow onto the V1 flow, the only one the app has now.
-- Each project's previous values are kept in legacy_workflow_backup; rollback/0039_down.sql puts them back.
-- A moved project whose Scene 1 is approved is marked started and its first cut as already handled, so the worker's
-- first-cut and dialogue-check loops leave it alone (nothing is generated, compiled or charged by this migration).
CREATE TABLE IF NOT EXISTS legacy_workflow_backup (
  video_project_id INTEGER PRIMARY KEY REFERENCES video_projects(id) ON DELETE CASCADE,
  workflow TEXT,
  production_started_at BIGINT,
  auto_compile_queued_at BIGINT,
  migrated_at BIGINT NOT NULL
);
ALTER TABLE legacy_workflow_backup ENABLE ROW LEVEL SECURITY;

INSERT INTO legacy_workflow_backup (video_project_id, workflow, production_started_at, auto_compile_queued_at, migrated_at)
SELECT id, workflow, production_started_at, auto_compile_queued_at, (extract(epoch from now()) * 1000)::bigint
FROM video_projects WHERE workflow IS NULL
ON CONFLICT (video_project_id) DO NOTHING;

UPDATE video_projects p SET
  workflow = 'v1',
  production_started_at = CASE WHEN s1.approved THEN coalesce(p.production_started_at, p.breakdown_approved_at, p.created_at) ELSE p.production_started_at END,
  auto_compile_queued_at = CASE WHEN s1.approved THEN coalesce(p.auto_compile_queued_at, (extract(epoch from now()) * 1000)::bigint) ELSE p.auto_compile_queued_at END,
  updated_at = (extract(epoch from now()) * 1000)::bigint
FROM (
  SELECT vp.id, EXISTS (SELECT 1 FROM video_screens s WHERE s.video_project_id = vp.id AND s.screen_number = 1 AND s.approved_generation_id IS NOT NULL) AS approved
  FROM video_projects vp
) s1
WHERE s1.id = p.id AND p.workflow IS NULL;
