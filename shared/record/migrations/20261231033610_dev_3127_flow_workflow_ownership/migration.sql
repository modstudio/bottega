DO $migration$
DECLARE
  definition text;
  previous_ownership text := $anchor$('workflow_obligation',NULL,'task_flow_stage','stage_record_id','task_flow_stage.stage_record_id'),
    ('workflow_step_text',NULL,'task_flow_stage','stage_record_id','task_flow_stage.stage_record_id'),
    ('workflow_text_copy',NULL,'task_flow_stage','stage_record_id','task_flow_stage.stage_record_id')$anchor$;
  replacement_ownership text := $anchor$('workflow_obligation',NULL,'task_flow_stage','stage_record_id','task_flow_stage.stage_record_id or lifecycle_stage_attempt.stage_attempt_id'),
    ('workflow_obligation',NULL,'lifecycle_stage_attempt','stage_attempt_id','task_flow_stage.stage_record_id or lifecycle_stage_attempt.stage_attempt_id'),
    ('workflow_step_text',NULL,'task_flow_stage','stage_record_id','task_flow_stage.stage_record_id or lifecycle_stage_attempt.stage_attempt_id'),
    ('workflow_step_text',NULL,'lifecycle_stage_attempt','stage_attempt_id','task_flow_stage.stage_record_id or lifecycle_stage_attempt.stage_attempt_id'),
    ('workflow_text_copy',NULL,'task_flow_stage','stage_record_id','task_flow_stage.stage_record_id or lifecycle_stage_attempt.stage_attempt_id'),
    ('workflow_text_copy',NULL,'lifecycle_stage_attempt','stage_attempt_id','task_flow_stage.stage_record_id or lifecycle_stage_attempt.stage_attempt_id')$anchor$;
BEGIN
  SELECT pg_get_functiondef('record_move_project_space(text,text,text,bigint)'::regprocedure)
    INTO definition;
  IF position(previous_ownership IN definition) = 0 THEN
    RAISE EXCEPTION 'record_move_project_space workflow step ownership anchor is missing';
  END IF;
  EXECUTE replace(definition, previous_ownership, replacement_ownership);
END
$migration$;
