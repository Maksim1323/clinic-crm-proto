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

PostgreSQL runtime принимает `DATABASE_URL`. На Render/production `legacy` запрещён; `tenant` требует точный `TENANT_DATABASE_NAME` и уже подготовленную схему. Tenant startup выполняет read-only checks и не создаёт DDL или не переносит данные. Самостоятельная регистрация tenant пока не проверяет право представлять клинику; защита signup/login остаётся неполной, реальная PostgreSQL-проверка tenant-маршрутов и production-приёмка не завершены.

SQL DDL находится в нескольких действующих JavaScript-путях, которые не сводились в общий runner:

- `apps/api/src/storage/transaction-store.js` подготавливает `clinic_state` и запускает legacy/relational bootstrap.
- `apps/api/src/storage/relational-state.js` создаёт и поддерживает `crm_v2`-таблицы плюс совместимое JSONB-зеркало `clinic_state`.
- `apps/api/src/storage/schema-migrations.js` ведёт checksummed registry `crm_v2.schema_migrations`; версия `001` находится в `apps/api/src/storage/migrations/`.
- `apps/api/src/storage/tenant-store.js` содержит отдельный initializer `crm_tenant`; вызывается только explicit preparation scripts.
- `apps/api/src/storage/tenant-connection.js` проверяет tenant-схему при runtime без DDL.
- `apps/api/src/storage/tenant-migration.js` и operator scripts реализуют отдельный, явно подтверждаемый same-database rehearsal/cutover workflow.

Перемещения сохранили содержимое файлов миграций и их checksums. Новая SQL-схема, автоматическая миграция при запуске, изменение схемы, data conversion и реальные подключения здесь не выполнялись. Для перехода на Aiven прежде потребуется согласованная подготовка: текущий tenant bootstrap рассчитан на существующий `public.clinic_state` и `crm_tenant` рядом, поэтому пустая база не становится готовой только после добавления URL. См. [deployment.md](deployment.md), [storage-migration.md](storage-migration.md), [shared-database-plan.md](shared-database-plan.md).

В relational storage сохраняется общая блокировка `clinic_state`, полная загрузка состояния и двойная запись для совместимости со старыми версиями. Это ограничивает параллелизм и не является промышленной масштабируемой схемой. Worker queue рассчитана на один процесс, а внешнее демо-расписание не является МИС.

## Локальная разработка и ограничения

`npm ci`, затем в двух терминалах: `CRM_STORAGE_MODE=legacy PORT=10000 npm start` и `WEB_PORT=4173 API_PROXY_TARGET=http://127.0.0.1:10000 npm run dev:web`; UI открывается на `http://localhost:4173`. В браузере API-запросы остаются относительными; dev server проксирует их в отдельный loopback API процесс. Этот локальный legacy запуск не предназначен для production.

Не вводите реальные сведения пациентов. Прототип не является медицинской информационной системой; нет достаточной production security, privacy/legal review, полноценного неизменяемого аудита, эксплуатационной приёмки и проверенного восстановления. Подробнее — [security.md](security.md).
