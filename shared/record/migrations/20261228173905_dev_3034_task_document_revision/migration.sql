CREATE TABLE "hub_task_document_revision" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"replaced_version" text NOT NULL,
	"role" text,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"author_name" text,
	"replaced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hub_task_document_revision" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "hub_task_document_revision_document_idx" ON "hub_task_document_revision" ("document_id","replaced_at");--> statement-breakpoint
ALTER TABLE "hub_task_document_revision" ADD CONSTRAINT "hub_task_document_revision_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "hub_task_document_revision" ADD CONSTRAINT "hub_task_document_revision_2tIndni5Hq8v_fkey" FOREIGN KEY ("document_id") REFERENCES "hub_task_document"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "hub_task_document_revision_space_select" ON "hub_task_document_revision" AS PERMISSIVE FOR SELECT TO public USING ("hub_task_document_revision"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid OR "hub_task_document_revision"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "hub_task_document_revision_space_insert" ON "hub_task_document_revision" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("hub_task_document_revision"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "hub_task_document_revision"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "hub_task_document_revision_space_update" ON "hub_task_document_revision" AS PERMISSIVE FOR UPDATE TO public USING (("hub_task_document_revision"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "hub_task_document_revision"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("hub_task_document_revision"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "hub_task_document_revision"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "hub_task_document_revision_space_delete" ON "hub_task_document_revision" AS PERMISSIVE FOR DELETE TO public USING (("hub_task_document_revision"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "hub_task_document_revision"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));