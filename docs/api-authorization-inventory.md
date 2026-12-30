# API authorization inventory (SEC-03)

This is an implementation inventory for `src/app.js`, `src/workflow/identity.js`, `src/workflow/restricted-role-routes.js`, and the tenant stores. It records the current prototype behavior; it is not a production security approval. The ordinary deployment defaults to the documented `legacy` staff-access profile. The optional `restricted` profile has a separate manager/operator allow-list.

## Common boundary

- Static assets and the small liveness/auth-status responses listed below are public. Provider callbacks authenticate with their provider secret/signature or challenge. Bootstrap is protected by the one-time `ADMIN_TOKEN`; login is intentionally unauthenticated.
- Every other `/api/*` request resolves a live bearer session **before route body validation or dispatch**. In single-clinic mode `identity.resolve` checks the hashed token, expiry, active account, and current account record. Tenant and experimental organization modes resolve the organization from the session store and execute the handler only inside that organization transaction. An `organization_id`, `clinic_id`, or `tenant_id` in a URL or body does not select storage.
- Tenant scope is clinic-level for shared clinic resources. The implementation does not claim every clinic-shared conversation or manual record is owned by one individual staff member. Fine-grained personal ownership is enforced where the workflow defines it (operator tasks and assistant proposals).
- In restricted mode, manager/operator requests are denied by default unless `restricted-role-routes.allowed` permits the exact method/path; route handlers also apply role and resource checks. Administrator/curator requests pass that allow-list and still encounter each route's specific role checks. Unknown routes remain unavailable (404/405) after authentication.

## Public or separately authenticated routes

| Route | Boundary |
| --- | --- |
| `GET /`, `/index.html`, allow-listed CSS/JS/images | Static, public assets only. |
| `GET /health` | Public liveness/storage-mode result; no account or patient data. |
| `GET /api/auth/status` | Public setup-status flags; no user, token, or clinic record. |
| `POST /api/auth/login` | Public credential check with rate/failure handling; tenant login resolves organization by the server-side login index and verifies the clinic name under that organization. |
| `POST /api/auth/bootstrap` | One-time single-clinic setup; requires `ADMIN_TOKEN`, valid credentials, and an empty account set. Disabled in tenant/experimental organization modes. |
| `POST /api/auth/register` | Available only in explicit tenant mode or the injected local experiment. Creates the organization, first manager and hashed session/indexes atomically; the HTTP boundary applies a 10-per-minute per-process source-address limit. Legacy single-clinic mode has no registration endpoint. Tenant self-registration does not verify organization ownership, and the signup limit is not distributed across instances; this is not production approval. |
| `POST /api/telegram/webhook/:testBotId` | Test-only bot route; requires the registered bot's webhook secret and transacts against the matched organization. |
| `POST /api/telegram/webhook/:randomTenantRoute` | Explicit tenant Bot API route; requires the per-route Telegram secret header and uses server-side route → bot → organization mapping. Tenant ID in payload is ignored; update IDs are durably deduplicated. Available only with the explicit tenant bot registry/schema/key. |
| `POST /api/telegram/webhook` | Only enabled by an explicitly injected test secret; the legacy global Bot API webhook is disabled. |
| `POST /api/vk/callback` | Requires configured VK callback verification before processing. |
| `GET /api/whatsapp/webhook` | Requires a valid WhatsApp challenge. `POST` requires a valid signature over the raw body. |
| `/api/setup-webhook` | Retired endpoint; returns 410 in the ordinary single-clinic mode (tenant mode rejects it with 503) and never configures a webhook. |

## Session-protected routes and rights

`All active staff` below means any valid staff session in the single-clinic `legacy` profile unless the row names an additional handler check. In `restricted`, routes are additionally limited by the restricted allow-list described above.

| Routes | Role / resource checks | Scope and ownership |
| --- | --- | --- |
| `GET /api/auth/me`; `POST /api/auth/logout`, `/api/auth/password`, `/api/auth/preferences` | Any active staff member in legacy; restricted manager/operator allow only `me`, `logout`, and `password`. Password changes verify the current password; preferences and logout mutate the current user/session. | Current authenticated account only. |
| `GET /api/channels` | Authenticated staff; returns non-secret status only. In tenant mode only the current clinic's active Telegram Bot API state is reported; provider readiness is reported on conversation/settings views. | Current clinic health; credentials are never returned. |
| `GET /api/staff` | Authenticated staff in legacy; manager/admin/curator in restricted (operator denied). | Staff list comes from the authenticated clinic state. |
| `/api/manage/staff`, `/api/manage/staff-credentials`, `/api/manage/staff-batch`, `/api/manage/staff/:userId` | Manager-only, enforced by handlers and restricted allow-list. | User IDs are looked up in the authenticated clinic state; updates/removal revoke affected sessions and task reassignment stays within that state. |
| `GET /api/manage/audit` | Manager-only. | Reads only the current clinic's audit stream. |
| `/api/manage/ai-settings` and `/api/manage/ai-settings/preview` | Manager-only. Preview is bound to the current user, settings version, and validated config digest before publish. | Assignee IDs/rules are validated against the current clinic state. |
| `GET/PUT /api/manage/integrations` | Manager-only. Tenant mode accepts only the current clinic's AI provider settings; unsupported channel configuration and shared/global settings are rejected. Experimental organization mode remains blocked. | Tenant API key is encrypted with organization-bound AAD and never returned. Tenant scope comes from the bearer session, never the request body. |
| `GET /api/manage/ai-jobs`, `POST /api/manage/ai-jobs/:jobId/reconcile` | Tenant manager-only. Reconciliation requires explicit `sent` or `not_sent` confirmation; retry is offered only when the tenant scheduler exists and the conversation is unchanged and waiting. | Job/send lookups are filtered by the authenticated organization. Unknown sends are not automatically retried; a confirmed retry reuses only the exact stored text. |
| `GET/POST/DELETE /api/manage/telegram/bot`, `/rotate`, `/reconcile` | Tenant manager-only; bearer session is resolved before dispatch and registry rechecks the current manager under the organization lock. Bot token input is allow-listed; an optional replacement confirmation is explicit. | Organization comes from the session, never the request body. Responses omit bot token, route and webhook secret. Unknown external outcomes remain blocked until reconcile. |
| `GET /api/availability/status`, `POST /api/assistant/availability/search` | Administrator, curator, or manager in legacy; the route's role check remains authoritative. | Availability data is read/written within the session's state. |
| `POST /api/manage/availability/import` | Manager-only. | CSV import writes only to the session's clinic state. |
| `GET /api/external-schedule`, `GET /api/external-schedule/catalog` | Administrator, curator, or manager in legacy. | Public upstream demo data is shared and has no organization ownership model; all external-schedule routes are blocked in tenant and experimental organization modes. |
| `POST /api/manage/external-schedule`, `PUT/DELETE /api/manage/external-schedule/:visitId` | Manager-only in legacy; strict input allow-list and upstream visit validation. | Mutates a shared external demo calendar, not a clinic-owned schedule. Disabled in scoped modes to prevent cross-clinic interference. |
| `GET /api/manual`, `POST /api/manual/import`, `PUT /api/manual/patients/:id`, `PUT /api/manual/tasks/:id` | All active staff in legacy, with field/role checks in `manual-records`; manual import rejects administrator. Restricted profile permits administrator/curator route access, but route-specific checks still apply; manager/operator are denied. | Records and referenced patients/conversations must resolve in the same clinic state. Optimistic versions block stale/missing-record updates. These records are clinic-shared in legacy, not per-user private. |
| `GET /api/patients/search` | All active staff in legacy; administrator/curator in restricted. | Search operates only on the current clinic's manual patients and conversations. |
| `POST /api/assistant/command` | All active staff in legacy; administrator/curator in restricted. Availability action checks role; chat-summary/AI processing is disabled in the production-oriented `tenantStore` mode (the experimental org harness keeps synthetic AI tests). | Task results are filtered to the current user; searches and chat IDs resolve within the current clinic. |
| `POST /api/assistant/proposals/confirm` | Authenticated staff in legacy; administrator/curator in restricted. | Proposal ID is hashed, bound to its creator, expiry, clinic conversation and message digest; assignee must be an active user in the same clinic. |
| `GET /api/telegram/conversations`, `GET /api/telegram/conversations/:id` | All active staff in legacy; administrator/curator and operator in restricted; manager denied. Operators receive the reduced conversation DTO without patient-card fields. | Conversation IDs resolve only in the authenticated clinic state. Clinic conversations are shared resources; operators may view/take a clinic conversation to reply, while manual patient-card access and assignment routes remain unavailable to them. |
| `POST /api/telegram/conversations/:id/patient`, `/assign`, `/send`, `/take`, `/resume` | All active staff in legacy subject to patient-field, active-staff, channel and state-transition checks. Restricted operators may only send/take/resume; patient edit and assignment are denied. | Conversation and staff IDs must resolve in the current clinic. Idempotency keys, expected versions, current mode, and existing send/job state protect mutations. |
| `GET /api/operator/tasks`, `POST /api/operator/tasks/:taskId/complete` | Restricted operator only; the handler independently checks the role. Not available as an operator endpoint in legacy mode. | Listing and mutation require `task.assigneeUserId === session.user.id`; foreign/unassigned task IDs return 404. Completion also requires the current version. |
| `GET /api/manage/overview`, `GET/PUT /api/manage/finance` | Restricted manager only; these routes exist only when restricted mode is enabled. | Finance period/version and stored values are clinic-scoped. Overview withholds unreviewed metrics. |
| `/api/telegram/test-bot`, `/api/telegram/test-webhook`, `/api/telegram/uncertain-sends*` | Injected test features only; manager checks and/or test bot/session proof apply. They are not ordinary production endpoints. | Test bot and send records are bound to the test organization/session. |

## Negative-test coverage

- `tests/api-authorization-inventory.test.cjs` exercises the protected route/method inventory with both a missing and invalid bearer token; it also checks that health and auth status remain public.
- `tests/restricted-roles-api.test.cjs` exercises wrong-role denials, manager/operator route separation, operator task IDOR, and restricted DTOs.
- `tests/tenant-api-boundary.test.cjs` uses two synthetic organizations, checks session-derived tenant scope, client-supplied `tenant_id`, foreign patient/conversation/staff/task IDs, session revocation, scoped-mode rejection of global integration and shared-schedule APIs, tenant registration responses, manager bot API dispatch and webhook body tenant-ID rejection without outbound calls.
- `tests/tenant-bot-registry-foundation.test.cjs` checks encrypted credentials, manager-only operations, bot ownership, signed route mapping, duplicate updates, rotation, disable and reconciliation using an in-memory query double; it does not validate real PostgreSQL locks or Telegram.
- `tests/tenant-store-registration.test.cjs` checks first-manager/session/index creation and rollback with a query double; `tests/clinic-login.test.cjs` checks the tenant login/registration form payloads. These do not demonstrate real PostgreSQL concurrency or abuse resistance.
- These are synthetic application tests. They do not prove PostgreSQL production isolation, deployment configuration, or that the default legacy profile provides least-privilege personal ownership. Keep real patient data out of this prototype and review this inventory whenever routes or access policy change.
