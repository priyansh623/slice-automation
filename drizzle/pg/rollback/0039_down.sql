UPDATE video_projects p SET
  workflow = b.workflow,
  production_started_at = b.production_started_at,
  auto_compile_queued_at = b.auto_compile_queued_at
FROM legacy_workflow_backup b
WHERE b.video_project_id = p.id;
DROP TABLE IF EXISTS legacy_workflow_backup;
