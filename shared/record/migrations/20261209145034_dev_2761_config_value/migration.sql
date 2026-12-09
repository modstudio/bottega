CREATE TABLE "config_value" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"user_id" uuid,
	"project_id" uuid,
	"reach_space_ids" uuid[],
	"path" text NOT NULL,
	"variable" text NOT NULL,
	"type" text NOT NULL,
	"mode" text DEFAULT 'default' NOT NULL,
	"environment" text DEFAULT 'local' NOT NULL,
	"plain_value" text,
	"envelope" bytea,
	"dek_id" uuid,
	"hint" text,
	"row_version" integer NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "config_value_scope_path_unique" UNIQUE NULLS NOT DISTINCT("space_id","user_id","project_id","path","mode","environment"),
	CONSTRAINT "config_value_path_variable_check" CHECK ("path" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*/[a-z0-9]+(?:-[a-z0-9]+)*(?:/[a-z0-9]+(?:-[a-z0-9]+)*)?$' AND "variable" ~ '^[A-Z0-9_]+$'),
	CONSTRAINT "config_value_mode_environment_check" CHECK ("mode" IN ('live','test','default') AND "environment" IN ('local')),
	CONSTRAINT "config_value_storage_class_check" CHECK ((
        "type" IN ('url','username','email','text','integer','boolean') AND
        "plain_value" IS NOT NULL AND "envelope" IS NULL AND "dek_id" IS NULL AND "hint" IS NULL
      ) OR (
        "type" IN ('api-key','access-key','client-secret','private-key','webhook-secret','token','password','connection-url','encryption-key') AND
        "plain_value" IS NULL AND "envelope" IS NOT NULL AND "dek_id" IS NOT NULL AND "hint" IS NOT NULL
      )),
	CONSTRAINT "config_value_reach_check" CHECK ("reach_space_ids" IS NULL OR ("user_id" IS NOT NULL AND "project_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "config_value" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "config_value_space_variable_idx" ON "config_value" ("space_id","variable");--> statement-breakpoint
ALTER TABLE "config_value" ADD CONSTRAINT "config_value_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "config_value" ADD CONSTRAINT "config_value_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "config_value" ADD CONSTRAINT "config_value_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id");--> statement-breakpoint
ALTER TABLE "config_value" ADD CONSTRAINT "config_value_space_dek_fk" FOREIGN KEY ("space_id","dek_id") REFERENCES "secret_dek"("space_id","id");--> statement-breakpoint
CREATE POLICY "config_value_actor_select" ON "config_value" AS PERMISSIVE FOR SELECT TO "record_actor" USING (("config_value"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND ("config_value"."user_id" IS NULL OR "config_value"."user_id" = nullif(current_setting('app.user_id', true), '')::uuid));--> statement-breakpoint
CREATE POLICY "config_value_actor_insert" ON "config_value" AS PERMISSIVE FOR INSERT TO "record_actor" WITH CHECK (("config_value"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND ("config_value"."user_id" IS NULL OR "config_value"."user_id" = nullif(current_setting('app.user_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "config_value"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "config_value_actor_update" ON "config_value" AS PERMISSIVE FOR UPDATE TO "record_actor" USING (("config_value"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND ("config_value"."user_id" IS NULL OR "config_value"."user_id" = nullif(current_setting('app.user_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "config_value"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("config_value"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND ("config_value"."user_id" IS NULL OR "config_value"."user_id" = nullif(current_setting('app.user_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "config_value"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "config_value_actor_delete" ON "config_value" AS PERMISSIVE FOR DELETE TO "record_actor" USING (("config_value"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND ("config_value"."user_id" IS NULL OR "config_value"."user_id" = nullif(current_setting('app.user_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "config_value"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "config_value_reader_backstop" ON "config_value" AS RESTRICTIVE FOR SELECT TO "record_reader" USING (false);--> statement-breakpoint
CREATE POLICY "config_value_owner_select" ON "config_value" AS PERMISSIVE FOR SELECT TO "record_owner" USING (true);