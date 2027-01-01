# Карта многоклинического режима: текущее состояние

## Статус: ограниченный tenant storage, не production-ready

Штатный сервер выбирает `legacy` или `tenant` только через явный `CRM_STORAGE_MODE`. Tenant mode использует `DATABASE_URL` и точное `TENANT_DATABASE_NAME`, выполняет read-only проверки PostgreSQL/CRM/tenant schema и migration history без DDL при запуске. Явные `db:check`, `db:preview`, `db:bootstrap` и `db:migrate` описаны в [first-deployment runbook](postgres-first-deployment.md), не запускаются автоматически и требуют confirmation для изменений. Локальный bootstrap/API/readiness acceptance прошёл на PostgreSQL 18.7; staging/production приёмка отдельно не проводилась. Регистрация/clinic-name login работают в tenant storage, но самостоятельная регистрация не подтверждает владение клиникой.

## Контекст данных

| Область | Одноклинический runtime | Tenant runtime |
|---|---|---|
| Storage | Legacy transaction store / PostgreSQL | `tenantStore.transactByToken`; unscoped `transact()` запрещён |
| Auth | Bootstrap и личные сессии одной клиники | Глобальный индекс логина, session-derived organization scope, clinic-name login |
| CRM records | Пациенты, задачи, сотрудники, аудит и переписки в одном состоянии | Те же CRM сущности доступны только внутри организации из серверной сессии |
| Интеграции | Сохранённые настройки каналов и выбранного AI provider | Общие интеграции закрыты; global provider secrets не наследуются |
| Telegram | Обычный пользовательский аккаунт через MTProto, один instance/session | MTProto session отклоняется; Telegram Bot API registry/webhook удалены; ingress/egress отсутствуют |
| AI automation | Одноклиническая очередь и auto-reply на настроенном канале | Tenant AI worker/scheduler удалены вместе с Bot API транспортом; auto-reply недоступен |
| Shared schedule | Legacy external schedule API | Общие demo/external-schedule routes закрыты |

## Основные API границы

- `/api/auth/register`, `/api/auth/login`, `/api/auth/status` — tenant registration/login/status доступны только при explicit tenant mode; регистрация не удостоверяет владение клиникой. `/api/auth/bootstrap` остаётся закрыт в tenant mode.
- `/api/manual`, `/api/patients/search`, `/api/manage/staff*`, `/api/manage/staff-credentials`, `/api/manage/audit`, `/api/manage/ai-settings` и другие CRM routes выполняются в контексте активной tenant session. Чужой `tenant_id`, `clinic_id` или известный foreign resource ID не выбирает организацию.
- `/api/manage/integrations`, `/api/external-schedule*` и tenant AI assistant/chat automation остаются недоступны в tenant mode.
- Telegram conversation data доступна только в scope активной сессии. Новые Telegram updates не поступают в tenant mode, а `/api/telegram/webhook` и `/api/setup-webhook` не реализованы; Bot API settings fail closed при startup. Tenant mode не принимает global MTProto session.
- VK/WhatsApp callbacks остаются отдельными provider routes в одноклиническом runtime; это не Telegram endpoints.

## Очереди и транспорт

Legacy `claimJob`, `generate`, `prepareSend`, `deliver` и `drain` используют одноклинический store/MTProto/AI. Это не tenant queue. `tenant-ai-worker.js`, `tenant-ai-scheduler.js`, bot registry, Bot API adapter и local synthetic tenant runtime удалены. В runtime не осталось tenant Bot API lifecycle, callback, bot schema command или AI send reconciliation API.

## Проверки и оставшиеся требования

`tests/tenant-api-boundary.test.cjs`, `tenant-store-foundation.test.cjs`, `tenant-connection.test.cjs`, `tenant-migration.test.cjs` и штатные auth/UI tests сохраняют проверки session-derived scope, регистрации и CRM isolation. Удалены тесты Bot API, tenant Bot registry/AI workers и локального synthetic tenant server/load-smoke harness. Query doubles не доказывают PostgreSQL SQL/locking, межэкземплярную безопасность, защиту регистрации от abuse, миграцию, backup/restore или безопасность Render. Перед любым публичным использованием нужны отдельный план переключения/rollback, настоящая PostgreSQL/concurrency проверка, staging rehearsal, распределённая защита и независимая production-приёмка.
