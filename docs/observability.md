# Runtime monitoring and observability

The runtime emits JSON structured logs and in-process Prometheus text metrics. This is instrumentation only: it does not enable a storage-mode change, alter a database schema, configure a monitoring vendor, or authorize real-patient-data use.

## Endpoints

- `GET /live` is a liveness response and does not contact the store.
- `GET /health` preserves the existing storage check and returns the current mode/storage metadata on success.
- `GET /ready` waits for application initialization and then checks the store. It returns `503 {"status":"not_ready"}` on failure without exposing database errors.
- `GET /metrics` is disabled (404) unless `CRM_METRICS_TOKEN` is configured. When enabled, every scrape requires `Authorization: Bearer <token>`. Use a random secret of at least 32 bytes. The token is checked in constant time, is never returned, and must not be put in a URL or a log. Use the monitoring system's protected secret configuration for the scrape credential.

Do not expose the metrics endpoint publicly without bearer authentication and network controls. The metrics response is `text/plain; version=0.0.4` and uses bounded route/provider/worker/storage labels; it never labels individual patients, conversations, tenant IDs, URLs, query strings, or job IDs.

## Metrics and alert thresholds

All latency values use milliseconds. API and provider latency quantiles use the most recent 1,024 observations per bounded label set; request counts and sums are process-lifetime counters. Values reset when the process restarts. Configure positive integer thresholds with these environment variables (defaults shown):

| Setting | Default | Meaning |
| --- | ---: | --- |
| `CRM_ALERT_API_P95_MS` | `2000` | Customer-facing API p95 threshold. Operational health/readiness/metrics and static-file routes are excluded from this alert aggregate. |
| `CRM_ALERT_API_ERRORS_5M` | `5` | HTTP 5xx responses in the previous five minutes. |
| `CRM_ALERT_AI_P95_MS` | `30000` | AI provider request p95. |
| `CRM_ALERT_PROVIDER_ERRORS_5M` | `5` | Outbound AI/channel provider failures in the previous five minutes. |
| `CRM_ALERT_QUEUE_AGE_MS` | `30000` | p95 age of recently claimed AI queue jobs. |
| `CRM_ALERT_DB_LOCK_WAIT_MS` | `1000` | p95 duration of instrumented database row-lock acquisition queries. |

The exporter reports request totals and p95/p99 API latency, AI-specific and general outbound-provider latency, provider errors by bounded provider/error class, legacy and tenant queue age, active AI workers, database row-lock query duration, and a gauge for each alert. Alert state transitions are logged as `alert_state_changed` (warning when firing, info when cleared). HTTP and provider error-window alerts expire as their five-minute windows age out; a metrics scrape refreshes those states even when there is no new traffic. Latency/queue/DB alerts reflect their rolling observations.

The app evaluates alert thresholds in-process and exposes the active state; it does not send email/SMS or create a hosted Alertmanager/PagerDuty integration. Configure the external scraper and notification route separately, and alert on `clinic_crm_alert_active == 1` (or the underlying series) for each required signal. For example, a Prometheus rule can group by the bounded `alert` label and route active alerts to the operator's chosen notification system.

Metric names include `clinic_crm_http_requests_total`, `clinic_crm_http_request_duration_ms`, `clinic_crm_ai_provider_request_duration_ms`, `clinic_crm_provider_request_duration_ms`, `clinic_crm_provider_errors_total`, `clinic_crm_ai_queue_age_ms`, `clinic_crm_db_lock_wait_ms`, `clinic_crm_ai_workers_active`, and `clinic_crm_alert_active`.

### DB lock timing note

PostgreSQL storage measures time spent in the application's row-locking SQL statements (`clinic_state ... FOR UPDATE` for legacy storage, and tenant organization/bot lock queries for tenant storage). This is a useful application-level lock-acquisition baseline, but it includes query/round-trip work and is **not** PostgreSQL's exact `wait_event` duration. File-backed local storage and injected test stores have no PostgreSQL lock metric. Continue to collect a runtime baseline before changing the existing `clinic_state` locking model; no schema or lock strategy is changed by this work.

### Queue age note

Queue age is computed from a durable job's `createdAt` timestamp when a legacy or tenant worker claims it. The p95 alert therefore describes recent claimed work, not a database query of the oldest still-pending job while all workers are blocked.

## Logs and privacy

Each HTTP request receives a server-generated UUID correlation ID (or a valid UUID supplied in `X-Request-ID`); the response returns it in `X-Request-ID`. Worker spans reuse one UUID across their start/finish and provider logs. Every structured log has a UUID `correlation_id`; process-level events without a request/worker parent receive their own event UUID. The logger accepts only a fixed allowlist of scalar fields and bounded enums. It does not write exception messages, stack traces, request/response bodies, headers, secrets, patient names/contacts, or raw paths/query strings. Health failures disclose only a generic not-ready status. Keep downstream log retention/access controls appropriate for operational metadata.

## Verification

Run `node --test tests/observability.test.cjs` for synthetic threshold/alert simulation, bounded quantile sampling, HTTP readiness/metrics access, correlation IDs, and a log scan that injects fake patient text and bearer-like values and asserts that none appear in emitted logs. The full repository suite also exercises the existing API/storage behavior. These tests do not replace a real Prometheus scrape, alert delivery test, production DB lock baseline, PostgreSQL concurrency test, or staging verification.
