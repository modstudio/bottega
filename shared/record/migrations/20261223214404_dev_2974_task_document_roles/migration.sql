ALTER TABLE "hub_task_document" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
DECLARE
  offending text;
BEGIN
  SELECT string_agg(
           format('space %s task %s (%s) role %s: documents %s', space_id, task_key, coalesce(task_id::text, 'unlinked'), role, ids),
           '; ' ORDER BY space_id, task_key, role)
    INTO offending
    FROM (
      SELECT space_id, task_id, min(task_key) AS task_key, role,
             string_agg(id::text, ', ' ORDER BY id) AS ids
        FROM hub_task_document
       WHERE role IS NOT NULL AND deleted_at IS NULL
       GROUP BY space_id, task_id, CASE WHEN task_id IS NULL THEN task_key END, role
      HAVING count(*) > 1
    ) duplicates;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'dev_2974_task_document_roles changed nothing: a task holds more than one document for a role; clear the role on all but one with `bottega task doc set <KEY>/<n> --no-role --version <token>`, then migrate again. Offending rows: %', offending;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "hub_task_document" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "hub_task_document_one_role_unique" ON "hub_task_document" ("task_id","role") WHERE "role" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "hub_task_document_unlinked_one_role_unique" ON "hub_task_document" ("space_id","task_key","role") WHERE "task_id" IS NULL AND "role" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
ALTER TABLE "hub_task_document" DROP CONSTRAINT "hub_task_document_role_check", ADD CONSTRAINT "hub_task_document_role_check" CHECK ("role" IS NULL OR "role" IN ('requirements', 'plan', 'research', 'handoff'));
