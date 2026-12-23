ALTER TABLE "project" ADD CONSTRAINT "project_steps_not_json_string_check" CHECK (jsonb_typeof("steps") <> 'string') NOT VALID;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_screen_users_not_json_string_check" CHECK (jsonb_typeof("screen_users") <> 'string') NOT VALID;--> statement-breakpoint
ALTER TABLE "task_flow_stage" ADD CONSTRAINT "task_flow_stage_step_plan_not_json_string_check" CHECK (jsonb_typeof("step_plan") <> 'string') NOT VALID;
