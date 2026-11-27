-- V1 "first cut, then approve" flow. Additive. Existing projects keep workflow = NULL and behave as before.
--  * video_projects.workflow = 'v1' marks projects that use the new flow.
--  * video_screens.selected_generation_id is the take that is in the cut (approval of Scene 1 and later choices are recorded separately).
--  * video_compilations.kind: NULL (legacy), 'first_cut', 'revision' or 'export'; approved_at / approved_by record the final approval.
--  * An export runs beside edits, so it does not take the one-active-compilation slot.
--  * notifications: one row per event.
-- Rollback: drizzle/pg/rollback/0034_down.sql
ALTER TABLE video_projects ADD COLUMN IF NOT EXISTS workflow TEXT;
ALTER TABLE video_screens ADD COLUMN IF NOT EXISTS selected_generation_id INTEGER REFERENCES video_generations(id);
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS parent_compilation_id INTEGER REFERENCES video_compilations(id);
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS approved_at BIGINT;
ALTER TABLE video_compilations ADD COLUMN IF NOT EXISTS approved_by UUID;

DROP INDEX IF EXISTS uq_vc_one_active_per_project;
CREATE UNIQUE INDEX uq_vc_one_active_per_project ON video_compilations (video_project_id) WHERE status IN ('pending', 'processing') AND kind IS DISTINCT FROM 'export';
-- One export per approved video (a failed one is retried in place, never duplicated).
CREATE UNIQUE INDEX IF NOT EXISTS uq_vc_one_export ON video_compilations (parent_compilation_id) WHERE kind = 'export';

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  video_project_id INTEGER NOT NULL REFERENCES video_projects(id),
  type TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  message TEXT NOT NULL,
  read_at BIGINT,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_event ON notifications (video_project_id, type, subject_id);
CREATE INDEX IF NOT EXISTS idx_notification_unread ON notifications (created_at DESC) WHERE read_at IS NULL;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
