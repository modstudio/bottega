ALTER TABLE refusal_override ADD COLUMN ruling_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX refusal_override_ruling_id ON refusal_override(ruling_id) WHERE ruling_id IS NOT NULL;
