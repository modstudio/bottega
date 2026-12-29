CREATE TABLE typed_question_outcome (
  record_id TEXT NOT NULL PRIMARY KEY,
  question_id TEXT NOT NULL,
  question_version INTEGER NOT NULL,
  subject_ref TEXT NOT NULL,
  label_choice TEXT,
  label INTEGER NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX typed_question_outcome_question_subject_idx
ON typed_question_outcome(question_id, subject_ref);
