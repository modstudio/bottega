ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_outputs_not_json_string_check" CHECK (jsonb_typeof("outputs") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" ADD CONSTRAINT "lifecycle_stage_attempt_wait_payload_not_json_string_check" CHECK (jsonb_typeof("wait_payload") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_undo_not_json_string_check" CHECK (jsonb_typeof("undo") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" VALIDATE CONSTRAINT "lifecycle_stage_attempt_outputs_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "lifecycle_stage_attempt" VALIDATE CONSTRAINT "lifecycle_stage_attempt_wait_payload_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "lifecycle_resource" VALIDATE CONSTRAINT "lifecycle_resource_undo_not_json_string_check";

