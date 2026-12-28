CREATE TABLE task_document_revision (
  record_id TEXT NOT NULL PRIMARY KEY,
  task_record_id TEXT NOT NULL REFERENCES task(record_id) ON UPDATE CASCADE ON DELETE CASCADE,
  document_record_id TEXT NOT NULL,
  replaced_version TEXT NOT NULL,
  role TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  author_name TEXT,
  replaced_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX task_document_revision_document ON task_document_revision(document_record_id, replaced_at);
--> statement-breakpoint
CREATE INDEX task_document_revision_task_record_id ON task_document_revision(task_record_id);
