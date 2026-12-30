ALTER TABLE lifecycle_change NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE lifecycle_stage_attempt NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $migration$
DECLARE
  stage_order text[] := ARRAY[
    'explore','open','plan','provision','implement','review','gate',
    'pull request','land','release','update','clean','close'
  ];
  after_id uuid;
  last_id uuid;
BEGIN
  LOOP
    WITH batch AS MATERIALIZED (
      SELECT id FROM lifecycle_change
      WHERE after_id IS NULL OR id > after_id
      ORDER BY id LIMIT 1000
    ), latest AS (
      SELECT batch.id, max(array_position(stage_order, attempt.stage)) AS position
      FROM batch JOIN lifecycle_stage_attempt attempt ON attempt.change_id = batch.id
      GROUP BY batch.id
    ), updated AS (
      UPDATE lifecycle_change change
      SET current_stage = stage_order[latest.position]
      FROM latest WHERE change.id = latest.id
        AND (change.current_stage IS NULL OR
          array_position(stage_order, change.current_stage) < latest.position)
    )
    SELECT id INTO last_id FROM batch ORDER BY id DESC LIMIT 1;
    EXIT WHEN last_id IS NULL;
    after_id := last_id;
  END LOOP;
END
$migration$;
--> statement-breakpoint
ALTER TABLE lifecycle_stage_attempt FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE lifecycle_change FORCE ROW LEVEL SECURITY;
