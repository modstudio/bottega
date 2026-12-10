CREATE TABLE "refusal_override" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"project_id" uuid,
	"machine_id" uuid NOT NULL,
	"code" text NOT NULL,
	"type" text NOT NULL,
	"who" text,
	"session_id" text,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"reason" text NOT NULL,
	"disposition" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"branch" text,
	"tip" text,
	"tree" text,
	"patch_id" text,
	"zero_context_patch_id" text,
	"path_set" jsonb,
	"attribution" text,
	"missing_lenses" jsonb,
	"withheld_fields" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "refusal_override_type_check" CHECK ("type" IN ('user','bypass')),
	CONSTRAINT "refusal_override_disposition_check" CHECK ("disposition" IN ('false-positive','disproportionate','accepted')),
	CONSTRAINT "refusal_override_reason_check" CHECK (length(btrim("reason")) > 0),
	CONSTRAINT "refusal_override_attribution_check" CHECK ("attribution" IS NULL OR "attribution" IN ('operator','architect-ceiling')),
	CONSTRAINT "refusal_override_missing_lenses_check" CHECK ("missing_lenses" IS NULL OR jsonb_typeof("missing_lenses") = 'array')
);
--> statement-breakpoint
ALTER TABLE "refusal_override" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "refusal_override_code_idx" ON "refusal_override" ("code","type","disposition");--> statement-breakpoint
ALTER TABLE "refusal_override" ADD CONSTRAINT "refusal_override_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "refusal_override" ADD CONSTRAINT "refusal_override_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id");--> statement-breakpoint
ALTER TABLE "refusal_override" ADD CONSTRAINT "refusal_override_machine_id_machine_id_fkey" FOREIGN KEY ("machine_id") REFERENCES "machine"("id");--> statement-breakpoint
CREATE POLICY "refusal_override_space_select" ON "refusal_override" AS PERMISSIVE FOR SELECT TO public USING ("refusal_override"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid OR "refusal_override"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "refusal_override_space_insert" ON "refusal_override" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("refusal_override"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "refusal_override"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "refusal_override_space_update" ON "refusal_override" AS PERMISSIVE FOR UPDATE TO public USING (("refusal_override"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "refusal_override"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("refusal_override"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "refusal_override"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "refusal_override_space_delete" ON "refusal_override" AS PERMISSIVE FOR DELETE TO public USING (("refusal_override"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "refusal_override"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
ALTER TABLE "refusal_override" ADD CONSTRAINT "refusal_override_missing_lenses_not_json_string_check" CHECK (jsonb_typeof("missing_lenses") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "refusal_override" ADD CONSTRAINT "refusal_override_path_set_not_json_string_check" CHECK (jsonb_typeof("path_set") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "refusal_override" ADD CONSTRAINT "refusal_override_withheld_fields_not_json_string_check" CHECK (jsonb_typeof("withheld_fields") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "landing_override" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "project" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
INSERT INTO "refusal_override"
  ("id","space_id","project_id","machine_id","code","type","who","session_id","subject_kind","subject_id","reason",
   "disposition","at","branch","tip","tree","patch_id","zero_context_patch_id","path_set","attribution","missing_lenses",
   "withheld_fields","created_at","updated_at")
SELECT o."id",o."space_id",o."project_id",o."machine_id",'pull-request.override-without-operator',
  CASE o."attribution" WHEN 'architect-ceiling' THEN 'bypass' ELSE 'user' END,
  o."session_id",o."session_id",'branch',COALESCE(p."name",'') || ':' || o."branch" || '@' || o."tip",o."reason",
  'accepted',o."at",o."branch",o."tip",o."tree",o."patch_id",o."zero_context_patch_id",o."path_set",o."attribution",
  o."missing_lenses",o."withheld_fields",o."created_at",o."updated_at"
FROM "landing_override" o LEFT JOIN "project" p ON p."id"=o."project_id"
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "project" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "landing_override" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "refusal_override" VALIDATE CONSTRAINT "refusal_override_missing_lenses_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "refusal_override" VALIDATE CONSTRAINT "refusal_override_path_set_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "refusal_override" VALIDATE CONSTRAINT "refusal_override_withheld_fields_not_json_string_check";
