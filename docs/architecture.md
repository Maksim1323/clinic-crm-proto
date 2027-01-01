# Структура и границы прототипа

## Monorepo

- `apps/web/` — единственный статический Frontend: `index.html`, CSS, браузерные JS, изображение и Cloudflare `_headers`.
- `apps/api/` — Node.js workspace Backend. `apps/api/src/server.js` и `server-bootstrap.js` запускают HTTP API; `app.js` содержит API routes, webhook handling и backend workers.
- `apps/api/src/integrations/` — адаптеры Telegram, VK, Gmail, Mail.ru, WhatsApp, AI-провайдеров и общий HTTP-клиент.
- `apps/api/src/workflow/` — CRM бизнес-правила, роли, авторизация, задачи и обработка диалогов.
- `apps/api/src/storage/` — локальное JSON-хранилище, PostgreSQL и существующие отдельные relational/tenant schema paths.
- `scripts/`, `tests/`, `docs/` и GitHub CI остаются общими; root npm workspace использует один lockfile, API-зависимости объявлены в `apps/api/package.json`.
- В коде не найден модуль, который действительно должен исполняться и в браузере, и в Backend, поэтому искусственный `shared/` пакет не создан. Старый дублирующий `cloudflare-pages/` каталог удалён; UI поддерживается один раз.

Backend не раздаёт Frontend и не читает его каталог. Production browser config содержит только публичный точный API origin, подставляемый Pages build из `CRM_API_BASE_URL`; секреты остаются в Backend environment. Локальный/test harness для UI находится вне API workspace: `scripts/dev-web.cjs` и `scripts/web-assets.cjs` могут отдельно раздавать статический UI и проксировать API только для разработки/тестов.

## Запуск и фоновые задачи

- API entrypoint: `apps/api/src/server.js`; штатный production selector: `apps/api/src/server-bootstrap.js`. Режим `CRM_STORAGE_MODE` обязателен, fallback между legacy/tenant отсутствует.
- Render запускает root command `npm start`, который делегирует npm workspace `@clinic-crm/api`; bind выполняется на `0.0.0.0` и `PORT`.
- Cloudflare Pages публикует только build output из `apps/web/dist`; API и Pages развёртываются отдельно. Подробные настройки и CORS/CSP — в [deployment.md](deployment.md) и [cloudflare-pages.md](cloudflare-pages.md).
- Одноклинический legacy runtime содержит опрос интеграций, MTProto lifecycle и AI queue/worker timers в `apps/api/src/app.js`; они принадлежат Backend и не запускаются Cloudflare. Явный tenant runtime не активирует legacy integrations/worker timers и не наследует глобальные provider credentials.

## PostgreSQL и миграции

PostgreSQL runtime принимает `DATABASE_URL`. На Render/production `legacy` запрещён; `tenant` требует точный `TENANT_DATABASE_NAME` и уже подготовленную схему. Tenant startup и `/ready` выполняют aggregate read-only checks и не создают DDL или не переносят данные. Операционные команды `db:check`/`db:preview` read-only; явно подтверждаемые `db:bootstrap` и `db:migrate` никогда не запускаются из `npm start` или deploy. Bootstrap предназначен только для пустой PostgreSQL 18.7+ database; migrate требует существующую `clinic_state` и не делает tenant data cutover. См. [PostgreSQL/Aiven/Render first-deployment runbook](postgres-first-deployment.md). Самостоятельная регистрация tenant не проверяет право представлять клинику; защита signup/login остаётся неполной, staging и production-приёмка не завершены.

SQL DDL находится в нескольких действующих JavaScript-путях, не сведённых в единый миграционный runner:

- `apps/api/src/storage/transaction-store.js` подготавливает `clinic_state` в legacy runtime и запускает существующий relational mirror path.
- `apps/api/src/storage/relational-state.js` создаёт и поддерживает `crm_v2`-таблицы плюс совместимое JSONB-зеркало `clinic_state`.
- `apps/api/src/storage/schema-migrations.js` ведёт checksummed registry `crm_v2.schema_migrations`; версия `001` находится в `apps/api/src/storage/migrations/`.
- `apps/api/src/storage/tenant-schema.js` описывает checksummed DDL manifest `crm_tenant`; единственный tenant schema writer вызывается только явными operator/preparation operations.
- `apps/api/src/storage/schema-audit.js` и `schema-readiness.js` проверяют PostgreSQL version, реальные таблицы/колонки/indexes/constraints, migration histories и CRM mirror без исправления схемы.
- `scripts/database-operator.js` предоставляет отдельные `check`, `preview`, `bootstrap` и `migrate`; `apps/api/src/storage/tenant-connection.js` выполняет read-only readiness verification на runtime.
- `apps/api/src/storage/tenant-migration.js` и operator scripts реализуют отдельный, явно подтверждаемый same-database rehearsal/cutover workflow.

Новый `npm run test:database` прошёл на изолированном локальном PostgreSQL 18.7: проверены bootstrap/idempotency, migrations, tenant API/readiness, сохранение legacy и tenant data, и fail-closed сценарии. Это не Aiven/staging restore, backup drill, concurrency review или production approval. См. [deployment.md](deployment.md), [storage-migration.md](storage-migration.md), [shared-database-plan.md](shared-database-plan.md).

В relational storage сохраняется общая блокировка `clinic_state`, полная загрузка состояния и двойная запись для совместимости со старыми версиями. Это ограничивает параллелизм и не является промышленной масштабируемой схемой. Worker queue рассчитана на один процесс, а внешнее демо-расписание не является МИС.

## Локальная разработка и ограничения

`npm ci`, затем в двух терминалах: `CRM_STORAGE_MODE=legacy PORT=10000 npm start` и `WEB_PORT=4173 API_PROXY_TARGET=http://127.0.0.1:10000 npm run dev:web`; UI открывается на `http://localhost:4173`. В браузере API-запросы остаются относительными; dev server проксирует их в отдельный loopback API процесс. Этот локальный legacy запуск не предназначен для production.

Не вводите реальные сведения пациентов. Прототип не является медицинской информационной системой; нет достаточной production security, privacy/legal review, полноценного неизменяемого аудита, эксплуатационной приёмки и проверенного восстановления. Подробнее — [security.md](security.md).
