# Record API deployment

Run these commands from the repository root. Create the app directly; do not use `fly launch --no-deploy`.

```sh
fly apps create bottega-api --org bottega
fly secrets set -a bottega-api \
  BOTTEGA_RECORD_URL='postgres://record_actor:<password>@bottega-record.flycast:5432/record' \
  RECORD_AUTH_DATABASE_URL='postgres://record_auth:<password>@bottega-record.flycast:5432/record' \
  BETTER_AUTH_SECRET='<generated-secret>' \
  BETTER_AUTH_URL='https://api.bottega.run' \
  RECORD_HUB_URL='https://app.bottega.run' \
  SES_ACCESS_KEY_ID='<access-key-id>' \
  SES_SECRET_ACCESS_KEY='<secret-access-key>' \
  SES_REGION='us-east-2' \
  SES_FROM_ADDRESS='<display name and verified sender address>'
bottega release run bottega --rung hosted-api
fly ips allocate-v4 --shared -a bottega-api
fly ips allocate-v6 -a bottega-api
fly certs add api.bottega.run -a bottega-api
```

The app is deployed with `bottega release run bottega --rung hosted-api`; the deploy script refuses a
direct call. The deploy script takes `BOTTEGA_RECORD_MIGRATE_URL` from the environment, or resolves
`postgres/owner/connection-url` for project `bottega` when the environment lacks it. Store that credential with
value on standard input to `bottega config set postgres/owner/connection-url --project bottega`. The script gives the value to the
migration only, never to Fly, then migrates the record and confirms that applied migrations
equal those shipped in the image before invoking Fly. The
image's release command uses its low-privilege `BOTTEGA_RECORD_URL` and refuses a release with
pending migrations, so a bare `fly deploy` cannot run ahead of the record schema.
The app serves `GET /version` with the commit it was built from; the deploy script supplies that
commit as a build argument.

The running record API calls `record_change_prune()` and then `contention_prune()`, each in its own
transaction, on
`RECORD_RETENTION_INTERVAL_MS` after the initial
`RECORD_RETENTION_START_DELAY_MS`. A session-scoped advisory lock serializes each pass
across record API instances.

Before migrating, create the dedicated Better Auth login and public-read role as the PostgreSQL
administrator. Granting the public role without inheritance lets the application actor switch to
it explicitly without applying its public policy to ordinary tenant queries:

```sql
CREATE ROLE record_auth LOGIN PASSWORD '<password>' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE record_public NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT record_public TO record_actor WITH INHERIT FALSE, SET TRUE;
```

The migration grants this role only the auth tables it needs and explicit access through RLS for
spaces, memberships, and invitations. Put its connection URL in the
`RECORD_AUTH_DATABASE_URL` Fly secret shown above. Application data continues to use
`record_actor` through `BOTTEGA_RECORD_URL`.

After migrating, designate a public document project with the signed-in record user and the
migration-owner connection. The migrations ship no designation row. A space-only designation
does not exist; each designation names one project in its space:

```sh
bottega record public-doc designate <public-space-slug> <public-project-name>
```

Use `bottega record public-doc list` to inspect designations. Run
`bottega record public-doc clear <public-space-slug> <public-project-name>` to remove one.

For browser clients, set `RECORD_API_ALLOWED_ORIGINS` to a comma-separated list of exact
origins. This enables credentialed CORS for those origins and also configures Better Auth's
trusted origins. When the browser and API use sibling subdomains, set
`RECORD_AUTH_COOKIE_DOMAIN` to their shared cookie domain; this enables secure cross-subdomain
session cookies. Leave both variables unset for the existing CLI-only behavior.

`RECORD_HUB_URL` is the hosted hub origin used for password-reset links. `SES_REGION`
selects the SES region, `SES_FROM_ADDRESS` supplies the verified From header, and the SES
access-key settings authenticate the SES v2 client. The secret values belong in Fly secrets,
not this file.

Record sign-up is invitation-only. A record space owner creates the required pending invitation
before the invitee signs up:

```sh
bottega record space invite --email <email>
```

At the DNS provider, create an `A` record for `api.bottega.run` with the shared IPv4 address printed by `fly ips allocate-v4`, and an `AAAA` record with the IPv6 address printed by `fly ips allocate-v6`. Check certificate and DNS validation with `fly certs check api.bottega.run -a bottega-api`.

Verify the public surface after the certificate is ready:

```sh
curl --fail-with-body https://api.bottega.run/health
curl --fail-with-body \
  -H 'Authorization: Bearer <token>' \
  https://api.bottega.run/v1/whoami
```
