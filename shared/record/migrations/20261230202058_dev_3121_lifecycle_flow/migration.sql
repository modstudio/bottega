ALTER TABLE "lifecycle_change" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD COLUMN "current_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ALTER COLUMN "task_key" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_change_number_attempt_unique" ON "lifecycle_change" ("project_id","number","attempt") WHERE "number" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_change_open_number_unique" ON "lifecycle_change" ("project_id","number") WHERE "number" IS NOT NULL AND "outcome" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_change_open_task_unique" ON "lifecycle_change" ("project_id","task_key") WHERE "number" IS NOT NULL AND "outcome" IS NULL;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_kind_check" CHECK (CASE WHEN "number" IS NOT NULL AND "task_key" IS NOT NULL
        THEN "kind" IS NOT NULL AND "kind" IN ('feature','fix','epic','operation')
        ELSE "kind" IS NULL END);--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_unkeyed_explore_check" CHECK ("task_key" IS NOT NULL OR
        ("number" IS NOT NULL AND "kind" IS NULL AND
          "current_stage" IS NOT DISTINCT FROM 'explore'));--> statement-breakpoint
ALTER TABLE "lifecycle_change" DROP CONSTRAINT "lifecycle_change_current_stage_check", ADD CONSTRAINT "lifecycle_change_current_stage_check" CHECK ("current_stage" IS NULL OR "current_stage" IN ('explore','open','plan','provision','implement','review','gate','pull request','land','release','update','clean','close'));--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" DROP CONSTRAINT "lifecycle_stage_attempt_stage_check", ADD CONSTRAINT "lifecycle_stage_attempt_stage_check" CHECK ("stage" IN ('explore','open','plan','provision','implement','review','gate','pull request','land','release','update','clean','close'));