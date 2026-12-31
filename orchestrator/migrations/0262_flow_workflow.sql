ALTER TABLE lifecycle_change ADD COLUMN workflow_version_id TEXT REFERENCES workflow_version(record_id);
--> statement-breakpoint
ALTER TABLE lifecycle_change ADD COLUMN catalogue_version_id TEXT REFERENCES step_catalogue_version(record_id);
--> statement-breakpoint
ALTER TABLE lifecycle_change ADD COLUMN arguments TEXT;
--> statement-breakpoint
ALTER TABLE lifecycle_change ADD COLUMN step_plan TEXT;
--> statement-breakpoint
CREATE INDEX lifecycle_change_workflow_version_idx ON lifecycle_change(workflow_version_id);
--> statement-breakpoint
CREATE INDEX lifecycle_change_catalogue_version_idx ON lifecycle_change(catalogue_version_id);
--> statement-breakpoint
CREATE TABLE workflow_obligation_rebuilt (
  record_id TEXT NOT NULL PRIMARY KEY,
  cursor_record_id TEXT REFERENCES workflow_cursor(record_id) ON UPDATE CASCADE ON DELETE CASCADE,
  step_ordinal INTEGER NOT NULL, step_slug TEXT NOT NULL, floor TEXT NOT NULL,
  require_pull_request INTEGER NOT NULL DEFAULT 0 CHECK(require_pull_request IN (0,1)),
  expected_exit_code INTEGER NOT NULL DEFAULT 0, expected_status TEXT NOT NULL DEFAULT 'done',
  floor_deferrable INTEGER NOT NULL DEFAULT 1 CHECK(floor_deferrable IN (0,1)), reason TEXT NOT NULL,
  session_id TEXT, created_at TEXT NOT NULL, satisfied_at TEXT, satisfied_step_ordinal INTEGER,
  satisfied_step_slug TEXT, satisfied_evidence TEXT, abandoned_at TEXT, abandoned_reason TEXT,
  operator_ruling INTEGER NOT NULL DEFAULT 0 CHECK(operator_ruling IN (0,1)),
  stage_attempt_id TEXT REFERENCES lifecycle_stage_attempt(id) ON DELETE CASCADE,
  CONSTRAINT workflow_obligation_one_step_check
    CHECK ((cursor_record_id IS NULL) <> (stage_attempt_id IS NULL))
);
--> statement-breakpoint
INSERT INTO workflow_obligation_rebuilt (rowid, record_id, cursor_record_id, step_ordinal, step_slug, floor, require_pull_request, expected_exit_code, expected_status, floor_deferrable, reason, session_id, created_at, satisfied_at, satisfied_step_ordinal, satisfied_step_slug, satisfied_evidence, abandoned_at, abandoned_reason, operator_ruling)
SELECT rowid, record_id, cursor_record_id, step_ordinal, step_slug, floor, require_pull_request, expected_exit_code, expected_status, floor_deferrable, reason, session_id, created_at, satisfied_at, satisfied_step_ordinal, satisfied_step_slug, satisfied_evidence, abandoned_at, abandoned_reason, operator_ruling
FROM workflow_obligation;
--> statement-breakpoint
DROP TABLE workflow_obligation;
--> statement-breakpoint
ALTER TABLE workflow_obligation_rebuilt RENAME TO workflow_obligation;
--> statement-breakpoint
CREATE INDEX workflow_obligation_open ON workflow_obligation(cursor_record_id,satisfied_at);
--> statement-breakpoint
CREATE INDEX workflow_obligation_stage_attempt_id_idx ON workflow_obligation(stage_attempt_id);
--> statement-breakpoint
CREATE TABLE workflow_step_text_rebuilt (
  record_id TEXT NOT NULL PRIMARY KEY,
  cursor_record_id TEXT REFERENCES workflow_cursor(record_id) ON UPDATE CASCADE ON DELETE CASCADE,
  step_ordinal INTEGER NOT NULL, step_slug TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
  stage_attempt_id TEXT REFERENCES lifecycle_stage_attempt(id) ON DELETE CASCADE,
  CONSTRAINT workflow_step_text_one_step_check
    CHECK ((cursor_record_id IS NULL) <> (stage_attempt_id IS NULL))
);
--> statement-breakpoint
INSERT INTO workflow_step_text_rebuilt (rowid, record_id, cursor_record_id, step_ordinal, step_slug, body, created_at)
SELECT rowid, record_id, cursor_record_id, step_ordinal, step_slug, body, created_at
FROM workflow_step_text;
--> statement-breakpoint
DROP TABLE workflow_step_text;
--> statement-breakpoint
ALTER TABLE workflow_step_text_rebuilt RENAME TO workflow_step_text;
--> statement-breakpoint
CREATE INDEX workflow_step_text_cursor ON workflow_step_text(cursor_record_id,step_ordinal);
--> statement-breakpoint
CREATE INDEX workflow_step_text_stage_attempt_id_idx ON workflow_step_text(stage_attempt_id);
--> statement-breakpoint
CREATE TABLE workflow_text_copy_rebuilt (
  record_id TEXT PRIMARY KEY,
  workflow_text_record_id TEXT NOT NULL UNIQUE,
  cursor_record_id TEXT REFERENCES workflow_cursor(record_id) ON UPDATE CASCADE ON DELETE CASCADE,
  task_document_reference TEXT NOT NULL,
  copied_at TEXT NOT NULL,
  stage_attempt_id TEXT REFERENCES lifecycle_stage_attempt(id) ON DELETE CASCADE,
  CONSTRAINT workflow_text_copy_one_step_check
    CHECK ((cursor_record_id IS NULL) <> (stage_attempt_id IS NULL))
);
--> statement-breakpoint
INSERT INTO workflow_text_copy_rebuilt (rowid, record_id, workflow_text_record_id, cursor_record_id, task_document_reference, copied_at)
SELECT rowid, record_id, workflow_text_record_id, cursor_record_id, task_document_reference, copied_at
FROM workflow_text_copy;
--> statement-breakpoint
DROP TABLE workflow_text_copy;
--> statement-breakpoint
ALTER TABLE workflow_text_copy_rebuilt RENAME TO workflow_text_copy;
--> statement-breakpoint
CREATE INDEX workflow_text_copy_cursor_idx ON workflow_text_copy(cursor_record_id);
--> statement-breakpoint
CREATE INDEX workflow_text_copy_stage_attempt_id_idx ON workflow_text_copy(stage_attempt_id);
