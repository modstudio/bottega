DO $migration$
DECLARE
  definition text;
  previous text := '(''config_secret'',''space''),';
  replacement text := '(''config_secret'',''space''),(''config_value'',''space''),';
BEGIN
  SELECT pg_get_functiondef('record_move_project_space(text,text,text,bigint)'::regprocedure)
    INTO definition;
  IF position(previous IN definition) = 0 THEN
    RAISE EXCEPTION 'record_move_project_space config classification anchor is absent';
  END IF;
  EXECUTE replace(definition, previous, replacement);
END
$migration$;
