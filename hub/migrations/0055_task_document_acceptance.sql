PRAGMA defer_foreign_keys = ON;
--> statement-breakpoint
CREATE TABLE task_document_acceptance (
  record_id TEXT NOT NULL PRIMARY KEY,
  task_key TEXT NOT NULL,
  task_record_id TEXT NOT NULL REFERENCES task(record_id) ON UPDATE CASCADE ON DELETE CASCADE,
  number INTEGER NOT NULL,
  role TEXT CHECK (role IN ('requirements', 'plan', 'research', 'acceptance', 'handoff')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(task_record_id, number)
);
--> statement-breakpoint
INSERT INTO task_document_acceptance
  (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
SELECT record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at
FROM task_document;
--> statement-breakpoint
DROP TABLE task_document;
--> statement-breakpoint
ALTER TABLE task_document_acceptance RENAME TO task_document;
--> statement-breakpoint
CREATE UNIQUE INDEX task_document_one_role ON task_document(task_record_id, role) WHERE role IS NOT NULL;
--> statement-breakpoint
CREATE INDEX task_document_task ON task_document(task_record_id, number);
--> statement-breakpoint
CREATE INDEX task_document_task_record_id ON task_document(task_record_id);
