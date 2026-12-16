CREATE TABLE "lifecycle_change" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"task_key" text NOT NULL,
	"attempt" integer NOT NULL,
	"mode" text NOT NULL,
	"current_stage" text,
	"outcome" text,
	"owner_session" text,
	"owner_machine" text,
	"lease_until" timestamp with time zone,
	"epoch" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lifecycle_change_task_attempt_unique" UNIQUE("space_id","project_id","task_key","attempt"),
	CONSTRAINT "lifecycle_change_attempt_check" CHECK ("attempt" >= 1),
	CONSTRAINT "lifecycle_change_current_stage_check" CHECK ("current_stage" IS NULL OR "current_stage" IN ('open','plan','provision','implement','review','gate','pull request','land','release','update','clean','close')),
	CONSTRAINT "lifecycle_change_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('done','abandoned','landed-stage-failed'))
);
--> statement-breakpoint
ALTER TABLE "lifecycle_change" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "lifecycle_claim" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"holder_kind" text NOT NULL,
	"holder_id" text NOT NULL,
	"machine" text NOT NULL,
	"live_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone,
	CONSTRAINT "lifecycle_claim_holder_kind_check" CHECK ("holder_kind" IN ('attempt','session','process'))
);
--> statement-breakpoint
ALTER TABLE "lifecycle_claim" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "lifecycle_resource" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"change_id" uuid NOT NULL,
	"parent_id" uuid,
	"machine" text NOT NULL,
	"kind" text NOT NULL,
	"path" text,
	"branch" text,
	"desired" text NOT NULL,
	"observed" text NOT NULL,
	"observed_at" timestamp with time zone,
	"epoch" bigint NOT NULL,
	"undo" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lifecycle_resource_kind_check" CHECK ("kind" IN ('tree','database','ports','compose','service')),
	CONSTRAINT "lifecycle_resource_desired_check" CHECK ("desired" IN ('present','released')),
	CONSTRAINT "lifecycle_resource_observed_check" CHECK ("observed" IN ('present','absent','unknown'))
);
--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "lifecycle_stage_attempt" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"change_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"epoch" bigint NOT NULL,
	"outputs" jsonb DEFAULT '[]' NOT NULL,
	"error" text,
	"remedy" text,
	"idempotency_key" text,
	"wait_name" text,
	"wait_payload" jsonb,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lifecycle_stage_attempt_unique" UNIQUE("change_id","stage","attempt"),
	CONSTRAINT "lifecycle_stage_attempt_number_check" CHECK ("attempt" >= 1),
	CONSTRAINT "lifecycle_stage_attempt_stage_check" CHECK ("stage" IN ('open','plan','provision','implement','review','gate','pull request','land','release','update','clean','close')),
	CONSTRAINT "lifecycle_stage_attempt_status_check" CHECK ("status" IN ('pending','running','waiting','done','failed','skipped','compensated'))
);
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "lifecycle_change_task_idx" ON "lifecycle_change" ("space_id","project_id","task_key");--> statement-breakpoint
CREATE INDEX "lifecycle_claim_live_resource_idx" ON "lifecycle_claim" ("resource_id") WHERE "cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX "lifecycle_resource_change_idx" ON "lifecycle_resource" ("change_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_stage_attempt_idempotency_unique" ON "lifecycle_stage_attempt" ("change_id","idempotency_key") WHERE "idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "lifecycle_stage_attempt_change_id_idx" ON "lifecycle_stage_attempt" ("change_id","id");--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_claim" ADD CONSTRAINT "lifecycle_claim_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_claim" ADD CONSTRAINT "lifecycle_claim_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_claim" ADD CONSTRAINT "lifecycle_claim_resource_id_lifecycle_resource_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "lifecycle_resource"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_change_id_lifecycle_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "lifecycle_change"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_parent_id_lifecycle_resource_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "lifecycle_resource"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_change_id_lifecycle_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "lifecycle_change"("id");--> statement-breakpoint
CREATE POLICY "lifecycle_change_actor_select" ON "lifecycle_change" AS PERMISSIVE FOR SELECT TO "record_actor" USING ("lifecycle_change"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "lifecycle_change_actor_insert" ON "lifecycle_change" AS PERMISSIVE FOR INSERT TO "record_actor" WITH CHECK (("lifecycle_change"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_change"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_change_actor_update" ON "lifecycle_change" AS PERMISSIVE FOR UPDATE TO "record_actor" USING (("lifecycle_change"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_change"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("lifecycle_change"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_change"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_change_actor_delete" ON "lifecycle_change" AS PERMISSIVE FOR DELETE TO "record_actor" USING (("lifecycle_change"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_change"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_change_reader_select" ON "lifecycle_change" AS PERMISSIVE FOR SELECT TO "record_reader" USING ("lifecycle_change"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "lifecycle_change_owner_select" ON "lifecycle_change" AS PERMISSIVE FOR SELECT TO "record_owner" USING (true);--> statement-breakpoint
CREATE POLICY "lifecycle_claim_actor_select" ON "lifecycle_claim" AS PERMISSIVE FOR SELECT TO "record_actor" USING ("lifecycle_claim"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "lifecycle_claim_actor_insert" ON "lifecycle_claim" AS PERMISSIVE FOR INSERT TO "record_actor" WITH CHECK (("lifecycle_claim"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_claim"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_claim_actor_update" ON "lifecycle_claim" AS PERMISSIVE FOR UPDATE TO "record_actor" USING (("lifecycle_claim"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_claim"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("lifecycle_claim"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_claim"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_claim_actor_delete" ON "lifecycle_claim" AS PERMISSIVE FOR DELETE TO "record_actor" USING (("lifecycle_claim"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_claim"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_claim_reader_select" ON "lifecycle_claim" AS PERMISSIVE FOR SELECT TO "record_reader" USING ("lifecycle_claim"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "lifecycle_claim_owner_select" ON "lifecycle_claim" AS PERMISSIVE FOR SELECT TO "record_owner" USING (true);--> statement-breakpoint
CREATE POLICY "lifecycle_resource_actor_select" ON "lifecycle_resource" AS PERMISSIVE FOR SELECT TO "record_actor" USING ("lifecycle_resource"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "lifecycle_resource_actor_insert" ON "lifecycle_resource" AS PERMISSIVE FOR INSERT TO "record_actor" WITH CHECK (("lifecycle_resource"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_resource"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_resource_actor_update" ON "lifecycle_resource" AS PERMISSIVE FOR UPDATE TO "record_actor" USING (("lifecycle_resource"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_resource"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("lifecycle_resource"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_resource"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_resource_actor_delete" ON "lifecycle_resource" AS PERMISSIVE FOR DELETE TO "record_actor" USING (("lifecycle_resource"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_resource"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_resource_reader_select" ON "lifecycle_resource" AS PERMISSIVE FOR SELECT TO "record_reader" USING ("lifecycle_resource"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "lifecycle_resource_owner_select" ON "lifecycle_resource" AS PERMISSIVE FOR SELECT TO "record_owner" USING (true);--> statement-breakpoint
CREATE POLICY "lifecycle_stage_attempt_actor_select" ON "lifecycle_stage_attempt" AS PERMISSIVE FOR SELECT TO "record_actor" USING ("lifecycle_stage_attempt"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "lifecycle_stage_attempt_actor_insert" ON "lifecycle_stage_attempt" AS PERMISSIVE FOR INSERT TO "record_actor" WITH CHECK (("lifecycle_stage_attempt"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_stage_attempt"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_stage_attempt_actor_update" ON "lifecycle_stage_attempt" AS PERMISSIVE FOR UPDATE TO "record_actor" USING (("lifecycle_stage_attempt"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_stage_attempt"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("lifecycle_stage_attempt"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_stage_attempt"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_stage_attempt_actor_delete" ON "lifecycle_stage_attempt" AS PERMISSIVE FOR DELETE TO "record_actor" USING (("lifecycle_stage_attempt"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "lifecycle_stage_attempt"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "lifecycle_stage_attempt_reader_select" ON "lifecycle_stage_attempt" AS PERMISSIVE FOR SELECT TO "record_reader" USING ("lifecycle_stage_attempt"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "lifecycle_stage_attempt_owner_select" ON "lifecycle_stage_attempt" AS PERMISSIVE FOR SELECT TO "record_owner" USING (true);