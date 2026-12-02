ALTER TABLE "apikey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "apikey" FORCE ROW LEVEL SECURITY;

CREATE POLICY "apikey_auth_all" ON "apikey"
  AS PERMISSIVE FOR ALL TO record_auth
  USING (true)
  WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "apikey" TO record_auth;
REVOKE ALL ON TABLE "apikey" FROM record_actor, record_reader;
