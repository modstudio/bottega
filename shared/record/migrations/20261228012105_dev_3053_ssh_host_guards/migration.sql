ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_addresses_not_json_string_check" CHECK (jsonb_typeof("addresses") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_logins_not_json_string_check" CHECK (jsonb_typeof("logins") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "ssh_host" ADD CONSTRAINT "ssh_host_tunnel_public_keys_not_json_string_check" CHECK (jsonb_typeof("tunnel_public_keys") <> 'string') NOT VALID;
--> statement-breakpoint
ALTER TABLE "ssh_host" VALIDATE CONSTRAINT "ssh_host_addresses_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "ssh_host" VALIDATE CONSTRAINT "ssh_host_logins_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "ssh_host" VALIDATE CONSTRAINT "ssh_host_tunnel_public_keys_not_json_string_check";
--> statement-breakpoint
ALTER TABLE "ssh_host" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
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
$migration$;
--> statement-breakpoint
ALTER TABLE "ssh_host" FORCE ROW LEVEL SECURITY;
