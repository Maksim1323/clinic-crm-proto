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

The API currently rejects `legacy` on Render/production and does not fall back between modes. The tenant bootstrap currently expects an already-existing `public.clinic_state` and a prepared `crm_tenant` schema in that same database. It performs read-only schema checks at startup; it does not create tables or migrate data. A new/empty Aiven database is therefore **not ready merely because its URL is set**. Do not run the explicit schema-preparation or tenant-migration scripts, point them at production, or switch an existing service as part of this repository reorganization. No Aiven database was created, connected, inspected, migrated or modified here.

## PostgreSQL and migration boundaries

Aiven is the requested independent PostgreSQL provider. Its connection URL is supplied to Render as the secret `DATABASE_URL`; `TENANT_DATABASE_NAME` must exactly match the database name parsed from that URL. TLS/connection requirements must be verified against the actual Aiven service before use. No Aiven host, database, credentials, CA bundle or secret is invented or committed here.

Schema work is intentionally not consolidated or duplicated during this refactor:

- `apps/api/src/storage/transaction-store.js` initializes the legacy `clinic_state` row and invokes the relational mirror path.
- `apps/api/src/storage/relational-state.js` creates/maintains the `crm_v2` tables and compatibility mirror.
- `apps/api/src/storage/schema-migrations.js` applies the checksummed `crm_v2.schema_migrations` registry; the checked-in JavaScript migration is under `apps/api/src/storage/migrations/`.
- `apps/api/src/storage/tenant-store.js` owns a separate `crm_tenant` schema initializer, called only by explicit preparation scripts.
- `apps/api/src/storage/tenant-connection.js` checks the tenant schema at runtime without DDL.
- `apps/api/src/storage/tenant-migration.js` and its operator scripts perform a separate guarded rehearsal/cutover workflow.

These are existing, distinct paths, not one interchangeable migration system. File moves preserved migration contents and checksums; no SQL migration, new startup DDL, data conversion, or compatibility rewrite was added. Before connecting an Aiven database, an independently reviewed preparation/cutover and backup plan is still required.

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

No deployment, GitHub Pages/Cloudflare project setup, Render setting change, production/staging access, Aiven connection, schema preparation, real database test, or paid resource creation was performed. The current tenant implementation still lacks real-PostgreSQL acceptance and the abuse/rate-limit review documented in the tenant runbooks; it is not a production approval or permission to use patient data.
