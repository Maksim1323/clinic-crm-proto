# API authorization inventory (SEC-03)

This inventory describes the current implementation in `apps/api/src/app.js`, `apps/api/src/workflow/identity.js`, `apps/api/src/workflow/restricted-role-routes.js`, and tenant stores. It is not a production security approval. The ordinary deployment defaults to the documented `legacy` staff-access profile; the optional `restricted` profile has a separate manager/operator allow-list.

## Common boundary

- The Backend does not serve static assets; Cloudflare Pages serves the independent Frontend. Only the small liveness/auth-status responses below are public on the API. VK/WhatsApp callbacks verify their provider challenge/signature before processing. Bootstrap is protected by the one-time `ADMIN_TOKEN`; login is intentionally unauthenticated.
- Every other `/api/*` request resolves a live bearer session before route body validation or dispatch. Single-clinic mode uses `identity.resolve`; tenant mode resolves organization scope from the server-side session and executes handlers only through `transactByToken`. A client-provided `organization_id`, `clinic_id`, or `tenant_id` never selects storage.
- Tenant scope is clinic-level for shared CRM resources. Fine-grained personal ownership is enforced where the workflow defines it (operator tasks and assistant proposals).
- In restricted mode, manager/operator requests are denied by default unless `restricted-role-routes.allowed` permits the exact method/path; route handlers still apply role and resource checks. Unknown routes remain unavailable after authentication.

## Public or separately authenticated routes

| Route | Boundary |
| --- | --- |
| `GET /health`, `GET /live`, `GET /ready` | Public liveness/readiness; no account or patient data. |
| `GET /metrics` | Public endpoint path, but requires the configured metrics bearer token; otherwise disabled or 401. |
| `GET /api/auth/status` | Public setup-status flags; no user, token, or clinic record. |
| `POST /api/auth/login` | Public credential check with rate/failure handling. Tenant login resolves the organization by server-side login index and verifies clinic name under the organization lock. |
| `POST /api/auth/bootstrap` | One-time single-clinic setup; requires `ADMIN_TOKEN`, valid credentials, and an empty account set. Disabled in tenant mode. |
| `POST /api/auth/register` | Explicit tenant mode only. Creates the organization, first manager and hashed session/indexes atomically; the HTTP boundary applies a per-process source-address limit. Registration does not verify organization ownership and the limit is not distributed. |
| `POST /api/vk/callback` | Requires configured VK callback verification before processing. |
| `GET /api/whatsapp/webhook` | Requires a valid WhatsApp challenge. `POST` requires a valid signature over the raw body. |
| Telegram Bot API webhook/setup routes | Not implemented. `/api/telegram/webhook` and `/api/setup-webhook` are unknown routes and do not process updates or configure Telegram. Legacy Bot API environment settings fail closed at startup. |

## Session-protected routes and rights

`All active staff` means a valid staff session in the single-clinic `legacy` profile unless an additional handler check is listed. In `restricted`, routes also pass through the restricted allow-list.

| Routes | Role / resource checks | Scope and ownership |
| --- | --- | --- |
| `GET /api/auth/me`; `POST /api/auth/logout`, `/api/auth/password`, `/api/auth/preferences` | Any active staff member in legacy; restricted manager/operator allow only `me`, `logout`, and `password`. Password changes verify the current password. | Current authenticated account/session only. |
| `GET /api/channels` | Authenticated staff; returns non-secret status only. Tenant mode reports no configured Telegram transport. | Current clinic health; credentials are never returned. |
| `GET /api/staff` | Authenticated staff in legacy; manager/admin/curator in restricted (operator denied). | Staff list comes from the authenticated clinic state. |
| `/api/manage/staff`, `/api/manage/staff-credentials`, `/api/manage/staff-batch`, `/api/manage/staff/:userId` | Manager-only, enforced by handlers and restricted allow-list. Credentials route is preserved; restricted hash-only mode does not expose reversible passwords. | User IDs are looked up in the authenticated clinic state; updates/removal revoke affected sessions and task reassignment stays within that state. |
| `GET /api/manage/audit` | Manager-only. | Reads only the current clinic's audit stream. |
| `/api/manage/ai-settings` and `/api/manage/ai-settings/preview` | Manager-only. Preview is bound to the current user, settings version, and validated config digest before publish. | Assignee IDs/rules are validated against the current clinic state. |
| `GET/PUT /api/manage/integrations` | Manager-only in single-clinic mode. Tenant mode returns unavailable; it does not accept tenant AI provider settings. | Single-clinic integration secrets are encrypted with `INTEGRATION_SECRETS_KEY`; tenant scope never inherits global provider credentials. |
| `GET /api/availability/status`, `POST /api/assistant/availability/search` | Administrator, curator, or manager in legacy; route role checks remain authoritative. | Availability data is read/written within the session's state. |
| `POST /api/manage/availability/import` | Manager-only. | CSV import writes only to the session's clinic state. |
| `GET /api/external-schedule`, `GET /api/external-schedule/catalog` | Administrator, curator, or manager in legacy. | Shared demo data has no organization ownership model; routes are blocked in tenant mode. |
| `POST /api/manage/external-schedule`, `PUT/DELETE /api/manage/external-schedule/:visitId` | Manager-only in legacy; strict input allow-list and upstream visit validation. | Mutates a shared external demo calendar; disabled in tenant mode to prevent cross-clinic interference. |
| `GET /api/manual`, `POST /api/manual/import`, `PUT /api/manual/patients/:id`, `PUT /api/manual/tasks/:id` | All active staff in legacy, with field/role checks in `manual-records`; restricted profile applies its route allow-list and handler checks. | Records and referenced patients/conversations must resolve in the same clinic state. Optimistic versions block stale/missing-record updates. |
| `GET /api/patients/search` | All active staff in legacy; administrator/curator in restricted. | Search operates only on the current clinic's manual patients and conversations. |
| `POST /api/assistant/command` | All active staff in legacy; administrator/curator in restricted. Tenant mode disables conversation AI processing. | Task/search results stay in the current clinic; chat IDs resolve only in that store. |
| `POST /api/assistant/proposals/confirm` | Authenticated staff in legacy; administrator/curator in restricted. | Proposal ID is hashed, bound to its creator, expiry, clinic conversation and message digest; assignee must be active in the same clinic. |
| `GET /api/telegram/conversations`, `GET /api/telegram/conversations/:id` | All active staff in legacy; administrator/curator and operator in restricted; manager denied. Operators receive a reduced DTO. | Conversation IDs resolve only in the authenticated clinic state. Tenant mode can read scoped CRM records but has no Telegram transport. |
| `POST /api/telegram/conversations/:id/patient`, `/assign`, `/send`, `/take`, `/resume` | All active staff in legacy subject to patient-field, active-staff, channel and state-transition checks. Restricted operators may only send/take/resume. | Conversation and staff IDs resolve in the current clinic. Tenant mode has no active Telegram channel for ingestion or sending. |
| `GET /api/operator/tasks`, `POST /api/operator/tasks/:taskId/complete` | Restricted operator only; handler independently checks the role. | Listing and mutation require `task.assigneeUserId === session.user.id`; foreign/unassigned IDs return 404. |
| `GET /api/manage/overview`, `GET/PUT /api/manage/finance` | Restricted manager only; these routes exist only when restricted mode is enabled. | Finance period/version and stored values are clinic-scoped. |

## Negative-test coverage

- `tests/api-authorization-inventory.test.cjs` exercises the active protected route/method inventory with missing and invalid bearer tokens; health and auth status remain public.
- `tests/restricted-roles-api.test.cjs` exercises wrong-role denials, manager/operator separation, operator task IDOR, and restricted DTOs.
- `tests/tenant-api-boundary.test.cjs` uses synthetic organizations to check session-derived tenant scope, client-supplied `tenant_id`, foreign CRM IDs, session revocation, shared-integration/schedule rejection, and tenant registration responses.
- `tests/tenant-store-registration.test.cjs` checks first-manager/session/index creation and rollback with a query double; `tests/clinic-login.test.cjs` checks tenant login/registration form payloads.
- Telegram input tests deliver messages through a fake MTProto `NewMessage` client rather than an HTTP webhook. These synthetic application tests do not prove PostgreSQL production isolation, deployment configuration, or least-privilege personal ownership. Keep real patient data out of this prototype and review this inventory whenever routes/access policy change.
