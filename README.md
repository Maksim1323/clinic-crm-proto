# ClinicCRM / MedFlow — тестовый прототип

Интерфейс CRM клиники и экспериментальные каналы сообщений (Telegram, сообщество VK, Gmail, Mail.ru и WhatsApp Business Cloud API) с ответами сотрудников из общего inbox. Логика автоответа ИИ всегда включена и не имеет переключателя; ответы отправляются только при настроенном провайдере ИИ и включённом, готовом канале. Репозиторий содержит **прототип, а не готовую медицинскую систему**.

## Быстрый старт

Требуется Node.js 20 или новее.

```bash
npm ci
```

Запустите API и статический dev-сервер в двух терминалах:

```bash
# Терминал 1 — API (только локально):
CRM_STORAGE_MODE=legacy PORT=10000 npm start

# Терминал 2 — Frontend + локальный same-origin proxy к API:
WEB_PORT=4173 API_PROXY_TARGET=http://127.0.0.1:10000 npm run dev:web
```

Откройте `http://localhost:4173`. Frontend dev-сервер отдаёт только allow-listed файлы `apps/web/` и проксирует `/api/*` к отдельному loopback API; production API сам Frontend не раздаёт. Для PowerShell задайте `$env:CRM_STORAGE_MODE='legacy'` и `$env:PORT='10000'` перед `npm start`; во втором терминале задайте `$env:WEB_PORT='4173'` и `$env:API_PROXY_TARGET='http://127.0.0.1:10000'` перед `npm run dev:web`.

`CRM_STORAGE_MODE` задаётся явно: `legacy` — только для локальной разработки; `tenant` — режим с проверенным `crm_tenant` в PostgreSQL. В tenant mode доступны самостоятельная регистрация клиники/первого управляющего и вход с названием клиники; регистрация не проверяет владение клиникой и пока не рассчитана на публичную production-эксплуатацию. Без режима запуск остановится, а legacy запрещён в production/Render. Внешний URL API, Pages-origin и Aiven-схема здесь намеренно не заданы; deployment prerequisites описаны отдельно. Пока интеграции не настроены, соответствующие каналы не подключены.

```bash
npm run test:unit
npm run test:providers
npm run test:api
npm run test:ui
npm test
```

`npm test` запускает обычный suite с очищенным DB environment: PostgreSQL suites пропускаются, а не подключаются к случайной базе. Отдельная реальная PostgreSQL 18.7 bootstrap-проверка доступна как `npm run test:database`; она требует disposable loopback PostgreSQL и явное подтверждение, создаёт тестовые базы и оставляет их на месте. PostgreSQL prerequisites и DB-группы описаны в [test guide](docs/test-suites.md), а first-deployment шаги — в [PostgreSQL/Aiven + Render runbook](docs/postgres-first-deployment.md).

## Где что находится

```text
apps/web/                   Статический Frontend, Cloudflare Pages artifact source
apps/api/package.json       Node workspace и runtime-зависимости Backend
apps/api/src/server.js      Штатный API entrypoint
apps/api/src/server-bootstrap.js  Явный выбор legacy/tenant storage и соединений
apps/api/src/app.js         API routes, webhook и workers; Frontend не раздаёт
apps/api/src/integrations/  Каналы, ИИ-провайдеры и HTTP-клиент
apps/api/src/workflow/      CRM бизнес-логика
apps/api/src/storage/       JSON/PostgreSQL storage и отдельные migration paths
apps/api/certs/             Публичный GigaChat root certificate
scripts/                    Общие build, DB operator и check scripts
tests/                      Unit, API, UI и database-gated tests
docs/                       Архитектура, deployment и ограничения
package.json / lock         Workspace, CI/test tools и один dependency lock
```

- [Границы монорепозитория и подготовка Cloudflare Pages + Render + Aiven](docs/deployment.md)
- [Публикация статического Frontend в Cloudflare Pages](docs/cloudflare-pages.md)
- [Развёртывание API на Render и настройка интеграций](docs/render.md)
- [Подключение Telegram-аккаунта, VK, Gmail, Mail.ru и WhatsApp](docs/channel-integrations.md)
- [Архитектура и ограничения](docs/architecture.md)
- [Конституция ИИ-ассистента](docs/ai-constitution.md)
- [Безопасность и незакрытые требования](docs/security.md)
- [Сверка с 9-этапным планом](docs/plan-9-stage-comparison.md)
- [Статус ролей и обычного профиля hash-only](docs/roles-management-stage-progress.md)
- [План полномочий, паролей и безопасного переключения](docs/roles-management-work-plan.md)
- [Уточнённый план: функции сотрудников и подключение расписания МИС](docs/staff-workflow-plan.md)
- [Внешнее демо-расписание Dental Plan: CRUD, доступ и ограничения](docs/external-demo-schedule.md)
- [Мониторинг: метрики, алерты и доступ к /metrics](docs/observability.md)
- [Проверка тестов и prerequisites PostgreSQL](docs/test-suites.md)
- [Резервное копирование и тренировочное восстановление](docs/backup-recovery.md)

## Важно

**Не вводите реальные сведения пациентов.** Подключённый внешний календарь — публичное демо API без авторизации: любой посетитель его адреса может менять расписание, а изменения пропадают при перезапуске. Он не является рабочей МИС и предназначен только для вымышленных данных. Подробности — в [ограничениях демо-интеграции](docs/external-demo-schedule.md). Автоответ ИИ всегда включён в коде; без настроенного ИИ и активного канала ответы не отправляются. Cloudflare Pages публикует только статические файлы `apps/web`; Render запускает отдельный API из npm workspace `apps/api`; PostgreSQL размещается независимо, целевой провайдер — Aiven. API не читает Frontend-файлы и не раздаёт их. В Render и Cloudflare настраиваются только точные origin/DB URL в окружениях соответствующих сервисов; значения, адреса и секреты не хранятся в Git. Действующий tenant runtime и схема БД требуют отдельной подготовки и production-проверок, поэтому эта структура сама по себе не является разрешением на запуск или подключение реальных данных. Личные учётные записи, базовые роли и журнал действий реализованы для прототипа; производственная безопасность, полноценный аудит и юридическая проверка отсутствуют.

Секреты интеграций вводятся через CRM и не возвращаются после сохранения. Технический ключ шифрования и инфраструктурные секреты храните только в защищённой конфигурации сервиса, отдельно от Git и переписки. Подробности настройки новых каналов и курсоров почты — в [руководстве интеграций](docs/channel-integrations.md).
