ALTER TABLE "lifecycle_resource" ADD COLUMN "name" text;--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_resource_child_name_unique" ON "lifecycle_resource" ("parent_id","kind","name") WHERE "parent_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "lifecycle_resource" ADD CONSTRAINT "lifecycle_resource_child_name_check" CHECK ("parent_id" IS NULL OR "name" IS NOT NULL);