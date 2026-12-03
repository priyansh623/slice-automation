UPDATE video_projects SET skill_version = 'v4' WHERE skill_version NOT IN ('v1', 'v2', 'v3', 'v4');
DROP TABLE IF EXISTS skill_revisions;
DROP TABLE IF EXISTS skills;
DROP TABLE IF EXISTS service_status;
DROP TABLE IF EXISTS claude_usage;
