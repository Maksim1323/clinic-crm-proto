# AI worker pool rollout (AI-01)

The legacy single-clinic queue can run independent conversations concurrently. The pool is intentionally **disabled by default** so deployments keep the former one-at-a-time behavior until an operator enables it.

## Limits and rollout

- `AI_WORKER_POOL_ENABLED=true` enables the pool. Any other value (including an unset variable) keeps concurrency at `1`.
- `AI_WORKER_CONCURRENCY` sets the per-process worker/provider concurrency from `1` to `8`; the safe default is `2`. Start with `2` and raise it only after reviewing queue latency and the configured AI provider's limits.
- This limit is per application process, not cluster-wide. If multiple server instances are deployed, account for the number of instances when checking provider quotas.
- Worker metrics log only event names and numeric queue-wait, active-worker, and duration values. Job state also records enqueue time, last queue wait, generation latency, and send latency; no prompt, message text, chat ID, or tenant ID is included in metric logs.

Before enabling the flag, use synthetic or de-identified conversations and verify the provider's rate limits. Independent chats may run in parallel; a conversation with a live generating/sending lease is not claimed by another worker. Expired generation leases are retried with bounded backoff. An expired send lease is recorded as `unknown` and handed to staff; it is never automatically resent because the provider may already have delivered it. Retryable AI-provider `429`, `5xx`, network, and timeout failures use bounded exponential backoff (at most three generation attempts).

## Rollback

Unset `AI_WORKER_POOL_ENABLED` or set it to `false` and restart the service. The effective pool returns to concurrency `1`; no schema migration or data conversion is required. Already-running jobs are allowed to finish, and queue state is compatible with the existing JSON/PostgreSQL payload formats. Unknown send outcomes must still be checked manually before any retry.
