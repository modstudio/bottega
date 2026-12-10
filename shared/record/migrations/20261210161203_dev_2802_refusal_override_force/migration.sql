ALTER TABLE "refusal_override" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $migration$
DECLARE
  definition text;
  previous_classification text := $anchor$('landing_override','project'),$anchor$;
  replacement_classification text := $anchor$('landing_override','project'),('refusal_override','project'),$anchor$;
  previous_ownership text := $anchor$('landing_override','project_id',NULL,NULL,'project_id'),$anchor$;
  replacement_ownership text := $anchor$('landing_override','project_id',NULL,NULL,'project_id'),('refusal_override','project_id',NULL,NULL,'project_id'),$anchor$;
BEGIN
  SELECT pg_get_functiondef('record_move_project_space(text,text,text,bigint)'::regprocedure)
  INTO definition;
  IF position(previous_classification IN definition) = 0 OR position(previous_ownership IN definition) = 0 THEN
    RAISE EXCEPTION 'record_move_project_space refusal_override ownership anchors are missing';
  END IF;
  EXECUTE replace(replace(definition, previous_classification, replacement_classification), previous_ownership, replacement_ownership);
END
$migration$;
