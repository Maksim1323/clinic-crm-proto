# Многоклинический режим Render: текущее состояние

## Статус: ограниченный tenant storage, не production-ready

Штатный `apps/api/src/server-bootstrap.js` подключает `tenantStore` только при явном `CRM_STORAGE_MODE=tenant`. Этот режим использует общую PostgreSQL-базу с `crm_tenant` рядом с `clinic_state`, требует `DATABASE_URL` и точный `TENANT_DATABASE_NAME`, выполняет read-only проверку схемы и не создаёт таблицы при запуске. Новые явные `db:check`, `db:preview`, `db:bootstrap` и `db:migrate` команды описаны в [PostgreSQL/Aiven + Render runbook](postgres-first-deployment.md); они не запускаются при старте или deploy. Локальный acceptance suite прошёл на PostgreSQL 18.7, но staging/production backup, migration cutover и safety approvals отдельно не выполнены. Регистрация клиники/первого управляющего и вход с названием клиники работают в рамках tenant-scoped storage; регистрация не проверяет владение организацией и не является разрешением на публичное использование.

## Удалённые Telegram Bot API функции

Telegram Bot API больше не является транспортом продукта. Удалены tenant bot registry/credential lifecycle, Bot API callbacks, endpoints подключения/rotation/reconciliation, schema-preparation script, tenant Bot API AI worker/scheduler и отдельные зашифрованные bot credentials. Устаревшие `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_WEBHOOK_BASE_URL` и `TENANT_BOT_ENCRYPTION_KEY` приводят к fail-closed startup. `/api/telegram/webhook` и `/api/setup-webhook` не обрабатывают события и не настраивают webhook. Поддержка Telegram сохраняется только в одноклиническом runtime через обычный пользовательский MTProto-аккаунт; tenant mode отклоняет глобальную MTProto-сессию и не предоставляет Telegram ingress/egress или автоответы.

Удаление tenant AI worker/scheduler связано напрямую с этим транспортом: он обслуживал только очередь автоматических Telegram-ответов через tenant Bot API. Общие CRM-возможности, tenant-scoped storage/auth, одноклинические AI-настройки, ручные задачи, staff password vault, `/api/manage/staff-credentials` и XLSX export не требуют Bot API и сохраняются.

## Ограничения и дальнейшая работа

Tenant storage остаётся JSON-документом на организацию с блокировкой строки; он не является RLS, полноценной масштабируемой моделью или production-принятием. До любой эксплуатации нужны согласованный миграционный/backup план, настоящие PostgreSQL concurrency checks, распределённая защита регистрации/входа, проверка разрешений БД, staging rehearsal, независимая оценка безопасности и отдельная production-приёмка. Не подключайте реальные пациентские данные.

Подготовка общей tenant-схемы, API boundary и открытые риски описаны в [плане общей базы](shared-database-plan.md). Локальный synthetic tenant server и load-smoke harness удалены; прежние отчёты в `tenant-migration-rehearsal.md` и `qa-01-02.md` являются архивными и не описывают доступные команды или текущий Telegram transport.
