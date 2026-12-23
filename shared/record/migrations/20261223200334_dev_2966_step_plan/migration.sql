ALTER TABLE "project" ADD COLUMN "steps" jsonb;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "screen_users" jsonb;--> statement-breakpoint
ALTER TABLE "task_flow_stage" ADD COLUMN "step_plan" jsonb;