DO $migration$
DECLARE
  definition text;
  previous_classification text := $anchor$('refusal_override','project'),$anchor$;
  replacement_classification text := $anchor$('refusal_override','project'),('lifecycle_change','project'),('lifecycle_stage_attempt','project'),('lifecycle_resource','project'),('lifecycle_claim','project'),$anchor$;
  previous_ownership text := $anchor$('refusal_override','project_id',NULL,NULL,'project_id'),$anchor$;
  replacement_ownership text := $anchor$('refusal_override','project_id',NULL,NULL,'project_id'),('lifecycle_change','project_id',NULL,NULL,'project_id'),('lifecycle_stage_attempt','project_id',NULL,NULL,'project_id'),('lifecycle_resource','project_id',NULL,NULL,'project_id'),('lifecycle_claim','project_id',NULL,NULL,'project_id'),$anchor$;
BEGIN
  SELECT pg_get_functiondef('record_move_project_space(text,text,text,bigint)'::regprocedure)
  INTO definition;
  IF position(previous_classification IN definition) = 0 OR position(previous_ownership IN definition) = 0 THEN
    RAISE EXCEPTION 'record_move_project_space lifecycle ownership anchors are missing';
  END IF;
  EXECUTE replace(replace(definition, previous_classification, replacement_classification), previous_ownership, replacement_ownership);
END
$migration$;
