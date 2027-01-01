# Deployment boundaries: Cloudflare Pages, Render, Aiven

## Target layout

```text
apps/
  web/                  Static HTML/CSS/JS and Cloudflare Pages headers
  api/                  Node workspace, HTTP API, workflows, integrations, storage
    package.json        Runtime dependencies and API start command
    src/
      server.js         Production entrypoint
      app.js            API routes and backend workers; no static-file serving
      integrations/     Telegram, VK, Gmail, Mail.ru, WhatsApp and AI adapters
      workflow/         CRM business rules
      storage/          JSON/PostgreSQL stores and existing schema paths
      security/         Backup and integration safeguards
      observability/    API/worker/database metrics and safe logs
scripts/                 Shared test/build/operator tooling
 tests/                  Unit, provider, API, UI and separately gated DB tests
docs/                    Architecture, runbooks and constraints
package.json + lock      Root npm workspace and one checked dependency lock
```

The audit found no browser module imported by the API and no backend business module imported by the browser. There is no runtime shared package to create. The previous `cloudflare-pages/` tree duplicated the root HTML/CSS/JS and one separately edited config; the duplicate tree is now removed. `apps/web/` is the single Frontend source. The API has no path to read or serve it. The local/test-only web harness is under `scripts/`/`tests/`, not in the API workspace.

The existing npm lock remains at the repository root, with `apps/api` declared as an npm workspace. API runtime dependencies are declared once in `apps/api/package.json`; test tooling remains a root dev dependency. This avoids a second lockfile that could drift while letting Render install production dependencies with `npm ci --omit=dev` from the monorepo root.

## Cloudflare Pages: static Frontend

Configure the Pages project for the repository:

- Framework preset: `None`
- Root directory: `apps/web`
- Build command: `node ../../scripts/build-pages.cjs`
- Build output directory: `dist`
- Build environment variable: `CRM_API_BASE_URL`, set to the exact HTTPS origin of the separately configured API (origin only; no path, query, credentials, wildcard or trailing subpath)

`CRM_API_BASE_URL` is a public origin, not a secret. The build requires it and writes it into the generated `js/config.js`; it also adds only that origin to the strict `connect-src` directive. The value belongs in Cloudflare Pages build settings, not in Git. The source config intentionally remains same-origin for local/test use. No actual Backend URL is committed or inferred here.

The build copies only the checked static allowlist from `apps/web/`. It does not package the API, npm dependencies, environment files, PostgreSQL data, tests, operator scripts, or certificates. `npm run check:pages` validates that source package and its CSP. `npm run build:web` invokes the same build locally and therefore also requires `CRM_API_BASE_URL`.

Cloudflare Pages does not proxy API traffic. Browser calls go directly to the configured HTTPS API origin, so the API must separately allow the exact Pages site origin in `CRM_CORS_ALLOWED_ORIGINS`. Bearer authentication and server-side role checks remain required; wildcard CORS and credentialed cookies are not introduced. Use the actual production hostname only after it exists and is approved; Pages preview origins require their own explicit decision and must not be matched with `*.pages.dev`.

## Render: independent API workspace

Configure the Render Web Service against the repository root (not `apps/web`):

- Root directory: repository root (`.`)
- Build command: `npm ci --omit=dev`
- Start command: `npm start` (delegates to the `@clinic-crm/api` workspace)
- Health check: `/ready`
- Node.js: 20 or newer

Render installs the API workspace dependencies from the root lockfile and starts `apps/api/src/server.js`. The server binds to `0.0.0.0` and its `PORT`. It does not need or read Frontend files. Configure `CRM_STORAGE_MODE=tenant`, `DATABASE_URL`, the exact `TENANT_DATABASE_NAME`, and `CRM_CORS_ALLOWED_ORIGINS` only in Render's environment after the database and origin are approved. Never put connection strings or integration keys in the Pages app or repository.

The API rejects `legacy` on Render/production and never falls back between modes. Tenant startup performs read-only PostgreSQL 18.7+ schema, migration-history, sentinel-row and connection checks; it does not create tables or migrate data. A new/empty Aiven database is not ready merely because its URL is set. The new, explicitly confirmed operator commands prepare an empty database (`npm run db:bootstrap`) or apply supported migrations to an existing `clinic_state` database (`npm run db:migrate`); neither is run by `npm start` or a Render deploy. Follow the [PostgreSQL/Aiven and Render first-deployment runbook](postgres-first-deployment.md), including its backup and staging gates. Aiven/Render were not connected or changed here, and no production bootstrap was run.

## PostgreSQL and migration boundaries

Aiven is the requested independent PostgreSQL provider. Its connection URL is supplied to Render as the secret `DATABASE_URL`; `TENANT_DATABASE_NAME` must exactly match the database name parsed from that URL. TLS/connection requirements must be verified against the actual Aiven service before use. No Aiven host, database, credentials, CA bundle or secret is invented or committed here.

The existing schema paths remain distinct; the operator orchestrates them without introducing a generic migration framework or duplicating domain DDL:

- `apps/api/src/storage/transaction-store.js` initializes the legacy `clinic_state` row and invokes the relational mirror path.
- `apps/api/src/storage/relational-state.js` creates/maintains the `crm_v2` tables and compatibility mirror.
- `apps/api/src/storage/schema-migrations.js` applies the checksummed `crm_v2.schema_migrations` registry; the checked-in JavaScript migration is under `apps/api/src/storage/migrations/`.
- `apps/api/src/storage/tenant-store.js` delegates its existing `crm_tenant` DDL to a checksummed schema manifest; explicit preparation/bootstrap/migrate operations are the only writers.
- `apps/api/src/storage/tenant-connection.js` runs the aggregate read-only PostgreSQL/CRM/migration/tenant verification at startup and connection readiness.
- `apps/api/src/storage/schema-audit.js` and `schema-readiness.js` validate actual columns, generated columns, indexes, constraints, ledger checksums and legacy mirror data without repairing them.
- `scripts/database-operator.js` exposes separate `db:check`, `db:preview`, `db:bootstrap` and `db:migrate` commands. None is invoked by Render or `npm start`.
- `apps/api/src/storage/tenant-migration.js` and its operator scripts remain a separate guarded data rehearsal/cutover workflow.

The bootstrap reuses the existing `transaction-store`, `relational-state`, `schema-migrations`, and tenant table definitions in a single transaction; it adds no domain tables or automatic startup DDL. `crm_v2.schema_migrations` and the new `crm_tenant.schema_migrations` keep ordered checksummed histories. Bootstrap is strictly for an empty PostgreSQL 18.7+ database and fails closed on unrelated objects; migrate requires an existing `clinic_state` and preserves it. Neither command copies legacy state into tenant organizations. A real isolated PostgreSQL 18.7 bootstrap/API/readiness acceptance suite now exists and passed locally; production/staging backup and cutover approval remain separate. Read [the first-deployment runbook](postgres-first-deployment.md) before any Aiven or Render change.

## Local development

Install once with `npm ci`, then use two terminals:

```bash
# Terminal 1: local API only
CRM_STORAGE_MODE=legacy PORT=10000 npm start

# Terminal 2: static Frontend with a loopback-only same-origin API proxy
WEB_PORT=4173 API_PROXY_TARGET=http://127.0.0.1:10000 npm run dev:web
```

Open `http://localhost:4173`. The browser sends relative `/api/*` requests to the Frontend origin; the development server proxies them to the separate loopback API process. The proxy target validator rejects non-loopback hosts. `CRM_STORAGE_MODE=legacy` here is for disposable local development only; production-like environments require the explicitly prepared tenant mode.

## Not performed / remaining gates

No deployment, Cloudflare project setup, Render setting change, production/staging access, Aiven connection, production schema preparation or paid resource creation was performed. The bootstrap/API/readiness suite was run against an isolated temporary PostgreSQL 18.7 cluster with synthetic data; this is not a staging restore drill, production migration approval, abuse/rate-limit review or permission to use patient data.
