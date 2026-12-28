CREATE TABLE "ssh_host" (
	"id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"name" text,
	"machine_id" uuid CONSTRAINT "ssh_host_machine_id_unique" UNIQUE,
	"addresses" jsonb NOT NULL,
	"logins" jsonb NOT NULL,
	"ssh_public_key" text NOT NULL,
	"host_key" text NOT NULL,
	"tunnel_public_keys" jsonb NOT NULL,
	"wake_provider" text,
	"signer" text NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"signature" bytea NOT NULL,
	CONSTRAINT "ssh_host_space_name_unique" UNIQUE("space_id","name"),
	CONSTRAINT "ssh_host_identity_check" CHECK (("machine_id" IS NOT NULL AND "name" IS NULL) OR ("machine_id" IS NULL AND "name" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "ssh_host" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ssh_host" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_space_id_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "space"("id");--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_machine_id_machine_id_fkey" FOREIGN KEY ("machine_id") REFERENCES "machine"("id");--> statement-breakpoint
CREATE POLICY "ssh_host_space_select" ON "ssh_host" AS PERMISSIVE FOR SELECT TO public USING ("ssh_host"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid OR "ssh_host"."space_id" = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  ));--> statement-breakpoint
CREATE POLICY "ssh_host_space_insert" ON "ssh_host" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("ssh_host"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "ssh_host"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "ssh_host_space_update" ON "ssh_host" AS PERMISSIVE FOR UPDATE TO public USING (("ssh_host"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "ssh_host"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ))) WITH CHECK (("ssh_host"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "ssh_host"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "ssh_host_space_delete" ON "ssh_host" AS PERMISSIVE FOR DELETE TO public USING (("ssh_host"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid) AND (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = "ssh_host"."space_id"
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  )));--> statement-breakpoint
CREATE POLICY "ssh_host_owner_delete" ON "ssh_host" AS PERMISSIVE FOR DELETE TO "record_owner" USING ("ssh_host"."space_id" = nullif(current_setting('app.space_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_addresses_not_json_string_check" CHECK (jsonb_typeof("addresses") <> 'string') NOT VALID;--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_logins_not_json_string_check" CHECK (jsonb_typeof("logins") <> 'string') NOT VALID;--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_tunnel_public_keys_not_json_string_check" CHECK (jsonb_typeof("tunnel_public_keys") <> 'string') NOT VALID;--> statement-breakpoint
ALTER TABLE "ssh_host" VALIDATE CONSTRAINT "ssh_host_addresses_not_json_string_check";--> statement-breakpoint
ALTER TABLE "ssh_host" VALIDATE CONSTRAINT "ssh_host_logins_not_json_string_check";--> statement-breakpoint
ALTER TABLE "ssh_host" VALIDATE CONSTRAINT "ssh_host_tunnel_public_keys_not_json_string_check";--> statement-breakpoint
ALTER TABLE "ssh_host" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $migration$
DECLARE
  definition text;
  previous text := '(''secret_dek'',''space''),';
  replacement text := '(''secret_dek'',''space''),(''ssh_host'',''space''),';
BEGIN
  SELECT pg_get_functiondef('record_move_project_space(text,text,text,bigint)'::regprocedure)
    INTO definition;
  IF position(previous IN definition) = 0 THEN
    RAISE EXCEPTION 'record_move_project_space SSH host classification anchor is absent';
  END IF;
  EXECUTE replace(definition, previous, replacement);
END
$migration$;--> statement-breakpoint
ALTER TABLE "ssh_host" FORCE ROW LEVEL SECURITY;
