DO $migration$
DECLARE
  definition text;
  previous_classification text := $anchor$('refusal_override','project'),$anchor$;
  replacement_classification text := $anchor$('refusal_override','project'),('hub_task_document_revision','parent'),$anchor$;
  previous_ownership text := $anchor$('refusal_override','project_id',NULL,NULL,'project_id'),$anchor$;
  replacement_ownership text := $anchor$('refusal_override','project_id',NULL,NULL,'project_id'),('hub_task_document_revision',NULL,'hub_task_document','document_id','hub_task_document.document_id'),$anchor$;
BEGIN
  SELECT pg_get_functiondef('record_move_project_space(text,text,text,bigint)'::regprocedure)
    INTO definition;
  IF position(previous_classification IN definition) = 0 OR position(previous_ownership IN definition) = 0 THEN
    RAISE EXCEPTION 'record_move_project_space task document revision anchors are absent';
  END IF;
  EXECUTE replace(replace(definition, previous_classification, replacement_classification), previous_ownership, replacement_ownership);
END
$migration$;
--> statement-breakpoint
ALTER TABLE "hub_task_document_revision" FORCE ROW LEVEL SECURITY;
