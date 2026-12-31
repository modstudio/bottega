CREATE TABLE `lifecycle_change` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`task_key` text,
	`number` integer,
	`kind` text,
	`current_at` text,
	`attempt` integer NOT NULL,
	`mode` text NOT NULL,
	`current_stage` text,
	`outcome` text,
	`owner_session` text,
	`owner_machine` text,
	`lease_until` text,
	`epoch` integer DEFAULT 0 NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_lifecycle_change_project_id_project_record_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`record_id`),
	CONSTRAINT "lifecycle_change_kind_check" CHECK(CASE WHEN "number" IS NOT NULL AND "task_key" IS NOT NULL
        THEN "kind" IS NOT NULL AND "kind" IN ('feature','fix','epic','operation')
        ELSE "kind" IS NULL END),
	CONSTRAINT "lifecycle_change_unkeyed_explore_check" CHECK("task_key" IS NOT NULL OR
        ("number" IS NOT NULL AND "kind" IS NULL AND
          "current_stage" IS 'explore')),
	CONSTRAINT "lifecycle_change_attempt_check" CHECK("attempt" >= 1),
	CONSTRAINT "lifecycle_change_current_stage_check" CHECK("current_stage" IS NULL OR "current_stage" IN ('explore','open','plan','provision','implement','review','gate','pull request','land','release','update','clean','close')),
	CONSTRAINT "lifecycle_change_outcome_check" CHECK("outcome" IS NULL OR "outcome" IN ('done','abandoned','landed-stage-failed'))
);
--> statement-breakpoint
CREATE TABLE `lifecycle_claim` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`holder_kind` text NOT NULL,
	`holder_id` text NOT NULL,
	`machine` text NOT NULL,
	`live_until` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`cleared_at` text,
	CONSTRAINT `fk_lifecycle_claim_project_id_project_record_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`record_id`),
	CONSTRAINT `fk_lifecycle_claim_resource_id_lifecycle_resource_id_fk` FOREIGN KEY (`resource_id`) REFERENCES `lifecycle_resource`(`id`),
	CONSTRAINT "lifecycle_claim_holder_kind_check" CHECK("holder_kind" IN ('attempt','session','process'))
);
--> statement-breakpoint
CREATE TABLE `lifecycle_resource` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`change_id` text NOT NULL,
	`parent_id` text,
	`name` text,
	`machine` text NOT NULL,
	`kind` text NOT NULL,
	`path` text,
	`branch` text,
	`desired` text NOT NULL,
	`observed` text NOT NULL,
	`observed_at` text,
	`epoch` integer NOT NULL,
	`undo` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_lifecycle_resource_project_id_project_record_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`record_id`),
	CONSTRAINT `fk_lifecycle_resource_change_id_lifecycle_change_id_fk` FOREIGN KEY (`change_id`) REFERENCES `lifecycle_change`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_lifecycle_resource_parent_id_lifecycle_resource_id_fk` FOREIGN KEY (`parent_id`) REFERENCES `lifecycle_resource`(`id`),
	CONSTRAINT "lifecycle_resource_child_name_check" CHECK("parent_id" IS NULL OR "name" IS NOT NULL),
	CONSTRAINT "lifecycle_resource_kind_check" CHECK("kind" IN ('tree','database','ports','compose','service')),
	CONSTRAINT "lifecycle_resource_desired_check" CHECK("desired" IN ('present','released')),
	CONSTRAINT "lifecycle_resource_observed_check" CHECK("observed" IN ('present','absent','unknown'))
);
--> statement-breakpoint
CREATE TABLE `lifecycle_stage_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`change_id` text NOT NULL,
	`stage` text NOT NULL,
	`step` text,
	`attempt` integer NOT NULL,
	`status` text NOT NULL,
	`epoch` integer NOT NULL,
	`outputs` text DEFAULT '[]' NOT NULL,
	`error` text,
	`remedy` text,
	`idempotency_key` text,
	`wait_name` text,
	`wait_payload` text,
	`started_at` text,
	`ended_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_lifecycle_stage_attempt_project_id_project_record_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`record_id`),
	CONSTRAINT `fk_lifecycle_stage_attempt_change_id_lifecycle_change_id_fk` FOREIGN KEY (`change_id`) REFERENCES `lifecycle_change`(`id`),
	CONSTRAINT "lifecycle_stage_attempt_number_check" CHECK("attempt" >= 1),
	CONSTRAINT "lifecycle_stage_attempt_stage_check" CHECK("stage" IN ('explore','open','plan','provision','implement','review','gate','pull request','land','release','update','clean','close')),
	CONSTRAINT "lifecycle_stage_attempt_status_check" CHECK("status" IN ('pending','running','waiting','done','failed','skipped','compensated'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_change_task_attempt_unique` ON `lifecycle_change` (`project_id`,`task_key`,`attempt`);--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_change_number_attempt_unique` ON `lifecycle_change` (`project_id`,`number`,`attempt`) WHERE "lifecycle_change"."number" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_change_open_number_unique` ON `lifecycle_change` (`project_id`,`number`) WHERE "lifecycle_change"."number" IS NOT NULL AND "lifecycle_change"."outcome" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_change_open_task_unique` ON `lifecycle_change` (`project_id`,`task_key`) WHERE "lifecycle_change"."number" IS NOT NULL AND "lifecycle_change"."outcome" IS NULL;--> statement-breakpoint
CREATE INDEX `lifecycle_change_task_idx` ON `lifecycle_change` (`project_id`,`task_key`);--> statement-breakpoint
CREATE INDEX `lifecycle_claim_live_resource_idx` ON `lifecycle_claim` (`resource_id`) WHERE "lifecycle_claim"."cleared_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_claim_live_holder_unique` ON `lifecycle_claim` (`resource_id`,`holder_kind`,`holder_id`) WHERE "lifecycle_claim"."cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX `lifecycle_resource_change_idx` ON `lifecycle_resource` (`change_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_resource_tree_change_unique` ON `lifecycle_resource` (`change_id`) WHERE "lifecycle_resource"."kind" = 'tree';--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_resource_child_name_unique` ON `lifecycle_resource` (`parent_id`,`kind`,`name`) WHERE "lifecycle_resource"."parent_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_stage_attempt_unique` ON `lifecycle_stage_attempt` (`change_id`,`stage`,`attempt`);--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_stage_attempt_idempotency_unique` ON `lifecycle_stage_attempt` (`change_id`,`idempotency_key`) WHERE "lifecycle_stage_attempt"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `lifecycle_stage_attempt_change_id_idx` ON `lifecycle_stage_attempt` (`change_id`,`id`);--> statement-breakpoint
CREATE INDEX `lifecycle_claim_project_idx` ON `lifecycle_claim` (`project_id`);--> statement-breakpoint
CREATE INDEX `lifecycle_claim_resource_idx` ON `lifecycle_claim` (`resource_id`);--> statement-breakpoint
CREATE INDEX `lifecycle_resource_project_idx` ON `lifecycle_resource` (`project_id`);--> statement-breakpoint
CREATE INDEX `lifecycle_resource_parent_idx` ON `lifecycle_resource` (`parent_id`);--> statement-breakpoint
CREATE INDEX `lifecycle_stage_attempt_project_idx` ON `lifecycle_stage_attempt` (`project_id`);
