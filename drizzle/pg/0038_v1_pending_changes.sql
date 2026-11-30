-- Paid scene regenerations chosen on Make Changes are held here until the person approves them. Nothing is queued from this table by itself.
-- Additive. Rollback: rollback/0038_down.sql
CREATE TABLE IF NOT EXISTS v1_pending_changes (
  id SERIAL PRIMARY KEY,
  video_project_id INTEGER NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  video_screen_id INTEGER NOT NULL UNIQUE REFERENCES video_screens(id) ON DELETE CASCADE,
  duration_seconds INTEGER NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS v1_pending_changes_project_idx ON v1_pending_changes (video_project_id);
ALTER TABLE v1_pending_changes ENABLE ROW LEVEL SECURITY;
