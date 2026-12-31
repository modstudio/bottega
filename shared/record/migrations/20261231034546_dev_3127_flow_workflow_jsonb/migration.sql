ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_arguments_not_json_string_check" CHECK (jsonb_typeof("arguments") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_change" ADD CONSTRAINT "lifecycle_change_step_plan_not_json_string_check" CHECK (jsonb_typeof("step_plan") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "lifecycle_change" VALIDATE CONSTRAINT "lifecycle_change_arguments_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "lifecycle_change" VALIDATE CONSTRAINT "lifecycle_change_step_plan_not_json_string_check";
