CREATE TEMP TABLE question_flow_reference_snapshot AS SELECT * FROM question;
CREATE TEMP TABLE question_flow_audit_snapshot AS SELECT * FROM question_mutation_audit;
--> statement-breakpoint
DROP TABLE question_mutation_audit;
DROP TABLE question;
--> statement-breakpoint
CREATE TABLE question (
  record_id TEXT NOT NULL PRIMARY KEY, number INTEGER NOT NULL UNIQUE,
  run_record_id TEXT REFERENCES run(record_id) ON UPDATE CASCADE ON DELETE CASCADE,
  workflow_cursor_record_id TEXT,
  workflow_key TEXT, asked_at TEXT NOT NULL, question TEXT NOT NULL, options TEXT, recommendation TEXT,
  why TEXT, answer TEXT, answered_at TEXT, answered_by TEXT, delivery_pending_at TEXT,
  awaiting_operator_at TEXT, relayed_by TEXT, asked_via TEXT CHECK(asked_via IN ('live','reply','workflow')),
  answerer_kind TEXT CHECK(answerer_kind IN ('agent','operator','eval')), answer_channel TEXT,
  overturned_at TEXT, overturned_by TEXT, overturn_reason TEXT, replacement TEXT, filed_as TEXT,
  filed_ref TEXT, filed_at TEXT, closed_at TEXT, close_reason TEXT, revision INTEGER NOT NULL DEFAULT 1,
  workflow_step_ordinal INTEGER, workflow_step_slug TEXT, filed_record_id TEXT, filed_label TEXT,
  answer_basis TEXT, answered_by_name TEXT, overturned_by_name TEXT, workflow_task_record_id TEXT, change_seq INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('choice','yesno','score','text')), typed_options TEXT, criteria TEXT, levels TEXT, answer_value TEXT, answered_by_kind TEXT CHECK (answered_by_kind IN ('architect','jev')), jev_pick TEXT, jev_confidence REAL, jev_probabilities TEXT, jev_model TEXT, jev_input_tokens INTEGER, jev_error TEXT, jev_agreed INTEGER CHECK (jev_agreed IN (0,1)), jev_question_version INTEGER, jev_fits REAL, jev_order_flipped INTEGER CHECK (jev_order_flipped IN (0,1)), answer_override_code TEXT, CHECK((run_record_id IS NOT NULL) <> (workflow_cursor_record_id IS NOT NULL))
);
INSERT INTO question SELECT * FROM question_flow_reference_snapshot;
CREATE TABLE "question_mutation_audit" (
  record_id TEXT NOT NULL PRIMARY KEY,
  question_record_id TEXT NOT NULL REFERENCES question(record_id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('rule','overturn','file','close')),
  actor_session TEXT, at TEXT NOT NULL, reason TEXT
);
INSERT INTO question_mutation_audit SELECT * FROM question_flow_audit_snapshot;
DROP TABLE question_flow_reference_snapshot;
DROP TABLE question_flow_audit_snapshot;
--> statement-breakpoint
CREATE INDEX question_change_seq ON question(change_seq);
CREATE INDEX question_mutation_audit_question ON question_mutation_audit(question_record_id,at);
CREATE INDEX question_run ON question(run_record_id);
CREATE INDEX question_workflow_cursor ON question(workflow_cursor_record_id);
CREATE INDEX question_workflow_task_record_id ON question(workflow_task_record_id);
CREATE TRIGGER question_collect_change_insert AFTER INSERT ON question BEGIN
  UPDATE collect_change_counter SET value=value+1;
  UPDATE question SET change_seq=(SELECT value FROM collect_change_counter)
    WHERE record_id=NEW.record_id;
END;
CREATE TRIGGER question_collect_change_update AFTER UPDATE ON question
WHEN NEW.change_seq=OLD.change_seq BEGIN
  UPDATE collect_change_counter SET value=value+1;
  UPDATE question SET change_seq=(SELECT value FROM collect_change_counter)
    WHERE record_id=NEW.record_id;
END;
