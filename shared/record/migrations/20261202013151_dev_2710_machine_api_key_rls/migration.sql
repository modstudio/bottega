ALTER TABLE "apikey" FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "apikey" TO record_auth;
REVOKE ALL ON TABLE "apikey" FROM record_actor, record_reader;
