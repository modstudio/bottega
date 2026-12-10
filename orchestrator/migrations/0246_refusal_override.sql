CREATE TABLE refusal_override (
  record_id TEXT NOT NULL PRIMARY KEY,
  code TEXT NOT NULL CHECK (length(trim(code)) > 0),
  type TEXT NOT NULL CHECK (type IN ('user','bypass')),
  who TEXT,
  session_id TEXT,
  subject_kind TEXT NOT NULL CHECK (length(trim(subject_kind)) > 0),
  subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  disposition TEXT NOT NULL CHECK (disposition IN ('false-positive','disproportionate','accepted')),
  at TEXT NOT NULL,
  project TEXT,
  project_record_id TEXT REFERENCES project(record_id) ON DELETE RESTRICT,
  branch TEXT,
  tip TEXT,
  tree TEXT,
  patch_id TEXT,
  zero_context_patch_id TEXT,
  path_set TEXT CHECK (path_set IS NULL OR json_valid(path_set)),
  attribution TEXT CHECK (attribution IS NULL OR attribution IN ('operator','architect-ceiling')),
  missing_lenses TEXT CHECK (missing_lenses IS NULL OR (json_valid(missing_lenses) AND json_type(missing_lenses)='array'))
);
--> statement-breakpoint
CREATE INDEX refusal_override_project_id ON refusal_override(project_record_id);
CREATE INDEX refusal_override_branch ON refusal_override(project_record_id,branch,at);
CREATE INDEX refusal_override_code ON refusal_override(code,type,disposition);
--> statement-breakpoint
INSERT INTO refusal_override
  (record_id,code,type,who,session_id,subject_kind,subject_id,reason,disposition,at,project,project_record_id,
   branch,tip,tree,patch_id,zero_context_patch_id,path_set,attribution,missing_lenses)
SELECT record_id,'pull-request.override-without-operator',
  CASE attribution WHEN 'architect-ceiling' THEN 'bypass' ELSE 'user' END,
  session_id,session_id,'branch',project || ':' || branch || '@' || tip,reason,'accepted',at,project,
  project_record_id,branch,tip,tree,patch_id,zero_context_patch_id,path_set,attribution,missing_lenses
FROM landing_override;
--> statement-breakpoint
CREATE TABLE landing_triage_snapshot_refusal_override_snapshot AS SELECT * FROM landing_triage_snapshot;
DROP TABLE landing_triage_snapshot;
--> statement-breakpoint
CREATE TABLE landing_triage_snapshot (
  record_id TEXT NOT NULL PRIMARY KEY, project TEXT NOT NULL,
  project_record_id TEXT REFERENCES project(record_id) ON DELETE RESTRICT,
  branch TEXT NOT NULL, tip TEXT NOT NULL, tree TEXT NOT NULL, pr_number INTEGER CHECK (pr_number > 0),
  review_record_ids TEXT NOT NULL CHECK (json_valid(review_record_ids) AND json_type(review_record_ids)='array'),
  patch_id TEXT NOT NULL, tier INTEGER NOT NULL CHECK (tier BETWEEN 0 AND 3),
  lens_rounds INTEGER NOT NULL CHECK (lens_rounds >= 0), finding_count INTEGER NOT NULL CHECK (finding_count >= 0),
  override_record_id TEXT REFERENCES refusal_override(record_id), session_id TEXT, at TEXT NOT NULL,
  admission_path TEXT NOT NULL DEFAULT 'exact_review' CHECK (admission_path IN ('exact_review','architect_read')),
  read_record_id TEXT REFERENCES review_read(record_id), zero_context_patch_id TEXT, UNIQUE(project,branch,tip)
);
INSERT INTO landing_triage_snapshot
  (record_id,project,project_record_id,branch,tip,tree,pr_number,review_record_ids,patch_id,tier,lens_rounds,
   finding_count,override_record_id,session_id,at,admission_path,read_record_id,zero_context_patch_id)
SELECT record_id,project,project_record_id,branch,tip,tree,pr_number,review_record_ids,patch_id,tier,lens_rounds,
   finding_count,override_record_id,session_id,at,admission_path,read_record_id,zero_context_patch_id
FROM landing_triage_snapshot_refusal_override_snapshot;
DROP TABLE landing_triage_snapshot_refusal_override_snapshot;
--> statement-breakpoint
DROP TABLE landing_override;
--> statement-breakpoint
CREATE INDEX landing_triage_snapshot_project_id ON landing_triage_snapshot(project_record_id);
CREATE INDEX landing_triage_snapshot_pr ON landing_triage_snapshot(project,pr_number);
CREATE INDEX landing_triage_snapshot_override ON landing_triage_snapshot(override_record_id);
CREATE INDEX landing_triage_snapshot_read ON landing_triage_snapshot(read_record_id);
--> statement-breakpoint
-- BACKFILL
UPDATE refusal_override SET project_record_id=(SELECT record_id FROM project WHERE name=refusal_override.project)
WHERE project_record_id IS NULL AND (SELECT COUNT(*) FROM project WHERE name=refusal_override.project)=1;
-- /BACKFILL
