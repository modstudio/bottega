ALTER TABLE "project" ADD CONSTRAINT "project_mcp_servers_not_json_string_check" CHECK (jsonb_typeof("mcp_servers") <> 'string') NOT VALID;
ALTER TABLE "project" VALIDATE CONSTRAINT "project_mcp_servers_not_json_string_check";
