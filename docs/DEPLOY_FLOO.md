# Deploy Chorus on Floo

[Self-host guide](SELF_HOST.md) · [Docker image reference](DOCKER.md) · [Authentication](AUTH.md)

[Floo](https://getfloo.com) is a platform agents use to ship and run production
web apps: hosting, managed Postgres, sign-in, scheduled jobs, and storage, all
managed through an API and an MCP server. Deploying Chorus on Floo is an
alternative to the Docker self-host path in [SELF_HOST.md](SELF_HOST.md): Floo
runs the app and its Postgres database for you, so there is no host, Docker
socket, or Compose project to operate.

This guide is a single-instance deployment, matching the self-host guide's
scope: leave `REDIS_URL` empty and rely on in-memory realtime delivery, which
is single-instance only.

## 1. Prerequisites

- A Floo account and a Floo API key. Your agent connects to Floo's MCP server
  at `https://api.getfloo.com/mcp` with the key as a bearer token (environment
  variable `FLOO_KEY`); see the
  [Floo MCP guide](https://getfloo.com/docs/guides/mcp). You can also create
  and configure the app from the Floo dashboard instead of through an agent.
- A checkout or release archive of this repository. Chorus is a Next.js app:
  it builds with `pnpm build`, serves with `pnpm start`, and listens on port
  **8637**. The repository `Dockerfile`'s **production** target packages the
  same app if you prefer a container deploy.

## 2. Create the app and its database on Floo

Ask your agent (connected to the Floo MCP server) to:

1. Create a Floo app from this repository, using the `Dockerfile` production
   target, or the build/start commands above with port 8637.
2. Provision a managed Postgres database for the app. Chorus requires
   PostgreSQL (17 in the self-host stack; do not point a new deployment at an
   existing database or volume from another install).
3. Note the database connection string Floo issues for the new database. Floo
   Postgres is a remote database, so keep the TLS settings from the issued
   connection string as provided; do not copy the self-host guide's
   `sslmode=disable` setting, which is only for PostgreSQL on the private
   same-host Compose network.

## 3. Configure environment variables

Set these as the app's environment variables (secrets) on Floo, using the same
names as `.env.example` and `deploy/self-host/.env.example`:

| Setting | Value on Floo |
| --- | --- |
| `DATABASE_URL` | The connection string Floo issued for the managed Postgres database in step 2. |
| `NEXTAUTH_URL` | The app's public `https://` origin on Floo, without a trailing slash or path. |
| `NEXTAUTH_SECRET` | A strong random value (`openssl rand -base64 32`). Rotating it invalidates every existing session. |
| `DEFAULT_USER`, `DEFAULT_PASSWORD` | Bootstrap ordinary login email/password, as in the self-host guide. This is a development/demo login, not team SSO; see [Authentication](AUTH.md) for the separate `/admin` account and per-company OIDC. |
| `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD_HASH` | Separate `/admin` account; store only the bcrypt hash, as in `.env.example`. |
| `REDIS_URL` | Leave empty for a single instance (in-memory realtime delivery). |

Keep `COOKIE_SECURE` at its default: the Floo public origin is HTTPS, so
session cookies must keep the Secure flag (the self-host guide only disables
it for LAN HTTP).

Do not set `DB_HOST`: Chorus treats that variable as a TLS database
connection, and the connection string above already carries the right
settings.

## 4. Deploy and verify

Deploy the app on Floo. App startup applies Prisma migrations against
`DATABASE_URL`, so the first deploy also prepares the database schema; allow
maintenance time and expect a brief outage on redeploys, not high
availability.

Then run the same acceptance checks as the self-host guide, with
`BASE_URL` set to the app's Floo origin:

- `curl --fail --silent --show-error "$BASE_URL/api/health"` should return
  `status: ok` and `database: connected`. A running app alone does not prove
  browser login works.
- Log in in a browser with the bootstrap account, confirm the session cookie
  is Secure, HttpOnly, and SameSite=Lax, create a disposable project/idea,
  reload it, and confirm it persists (this proves the managed Postgres path,
  not just the app process).
- If you configure OIDC, register `${NEXTAUTH_URL}/login/callback` as the
  provider callback and `${NEXTAUTH_URL}/login` as the logout redirect, as
  described in [Authentication](AUTH.md).

## 5. Backups and upgrades

Floo manages the Postgres service, but the backup discipline from the
self-host guide still applies: schedule logical backups (`pg_dump`) of the
Floo database to protected storage outside Floo, preserve the matching
`NEXTAUTH_SECRET` (restoring without it invalidates sessions), and rehearse a
restore into a separate database before relying on it.

To upgrade, deploy the new release the same way as step 4: review release
notes and migrations first, take a pre-upgrade backup, deploy, and repeat the
health, login, and persistence checks. An older release does not undo schema
migrations; roll back by restoring the matching pre-upgrade backup, as in
section 7 of the self-host guide.
