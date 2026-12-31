ALTER TABLE "workflow_obligation" ADD COLUMN "stage_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_step_text" ADD COLUMN "stage_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_text_copy" ADD COLUMN "stage_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD COLUMN "workflow_version_id" uuid;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD COLUMN "catalogue_version_id" uuid;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD COLUMN "arguments" jsonb;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD COLUMN "step_plan" jsonb;--> statement-breakpoint
ALTER TABLE "workflow_obligation" ALTER COLUMN "stage_record_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_step_text" ALTER COLUMN "stage_record_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_text_copy" ALTER COLUMN "stage_record_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "workflow_obligation_stage_attempt_id_idx" ON "workflow_obligation" ("stage_attempt_id");--> statement-breakpoint
CREATE INDEX "workflow_step_text_stage_attempt_id_idx" ON "workflow_step_text" ("stage_attempt_id");--> statement-breakpoint
CREATE INDEX "workflow_text_copy_stage_attempt_id_idx" ON "workflow_text_copy" ("stage_attempt_id");--> statement-breakpoint
ALTER TABLE "workflow_obligation" ADD CONSTRAINT "workflow_obligation_lxgdEOMWcRvf_fkey" FOREIGN KEY ("stage_attempt_id") REFERENCES "lifecycle_stage_attempt"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_step_text" ADD CONSTRAINT "workflow_step_text_g9ZreBPSsB4F_fkey" FOREIGN KEY ("stage_attempt_id") REFERENCES "lifecycle_stage_attempt"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_text_copy" ADD CONSTRAINT "workflow_text_copy_9HmGN0qiib0s_fkey" FOREIGN KEY ("stage_attempt_id") REFERENCES "lifecycle_stage_attempt"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_workflow_version_id_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "workflow_version"("id");--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_gdqUvm7H65mk_fkey" FOREIGN KEY ("catalogue_version_id") REFERENCES "step_catalogue_version"("id");--> statement-breakpoint
ALTER TABLE "workflow_obligation" ADD CONSTRAINT "workflow_obligation_one_step_check" CHECK (("stage_record_id" IS NULL) <> ("stage_attempt_id" IS NULL));--> statement-breakpoint
ALTER TABLE "workflow_step_text" ADD CONSTRAINT "workflow_step_text_one_step_check" CHECK (("stage_record_id" IS NULL) <> ("stage_attempt_id" IS NULL));--> statement-breakpoint
ALTER TABLE "workflow_text_copy" ADD CONSTRAINT "workflow_text_copy_one_step_check" CHECK (("stage_record_id" IS NULL) <> ("stage_attempt_id" IS NULL));