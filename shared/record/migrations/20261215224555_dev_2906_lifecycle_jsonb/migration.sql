ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_outputs_json_check" CHECK (jsonb_typeof("outputs") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_wait_payload_json_check" CHECK ("wait_payload" IS NULL OR jsonb_typeof("wait_payload") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_undo_json_check" CHECK ("undo" IS NULL OR jsonb_typeof("undo") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" VALIDATE CONSTRAINT "lifecycle_stage_attempt_outputs_json_check";
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" VALIDATE CONSTRAINT "lifecycle_stage_attempt_wait_payload_json_check";
--> statement-breakpoint
ALTER TABLE "lifecycle_resource" VALIDATE CONSTRAINT "lifecycle_resource_undo_json_check";

