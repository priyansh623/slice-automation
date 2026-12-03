-- Work done ahead while a person reviews Scene 1 (the plan of the remaining scenes, the choice of B-roll), with what it was based on. Additive. Rollback: rollback/0041_down.sql
CREATE TABLE IF NOT EXISTS prepared_work (
  video_project_id INTEGER NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  basis TEXT NOT NULL,
  result JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (video_project_id, kind)
);
ALTER TABLE prepared_work ENABLE ROW LEVEL SECURITY;
