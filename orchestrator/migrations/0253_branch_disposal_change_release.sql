CREATE TABLE branch_disposal_new (
  record_id TEXT PRIMARY KEY NOT NULL,
  project_record_id TEXT NOT NULL REFERENCES project(record_id),
  branch TEXT NOT NULL,
  tip TEXT NOT NULL,
  task_key TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('abandoned','superseded','throwaway','change-release')),
  note TEXT NOT NULL,
  archive_ref TEXT NOT NULL,
  archive_expires_at TEXT NOT NULL,
  actor_session TEXT NOT NULL,
  disposed_at TEXT NOT NULL,
  UNIQUE(project_record_id, branch, tip)
);
--> statement-breakpoint
INSERT INTO branch_disposal_new
  (record_id,project_record_id,branch,tip,task_key,reason,note,archive_ref,archive_expires_at,actor_session,disposed_at)
SELECT record_id,project_record_id,branch,tip,task_key,reason,note,archive_ref,archive_expires_at,actor_session,disposed_at
FROM branch_disposal;
--> statement-breakpoint
DROP TABLE branch_disposal;
--> statement-breakpoint
ALTER TABLE branch_disposal_new RENAME TO branch_disposal;
--> statement-breakpoint
CREATE INDEX branch_disposal_expiry ON branch_disposal(archive_expires_at);
