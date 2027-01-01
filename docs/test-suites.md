# Проверка тестов

## Установка и обычный прогон

Требуется Node.js `>=20` и npm. Зависимости должны устанавливаться из зафиксированного lockfile:

```sh
npm ci
npm test
```

`npm test` запускает все `tests/*.test.cjs` с очищенным набором переменных окружения: не передаются `DATABASE_URL`, `RENDER`, `TEST_*` URL, токены каналов и ключи провайдеров. PostgreSQL-тесты поэтому пропускаются, а не подключаются к базе из shell/CI. Остальные тесты используют локальный временный state и/или поддельные провайдеры.

Отдельные группы:

```sh
npm run test:unit
npm run test:providers
npm run test:integration
npm run test:database
```

- `test:unit` — unit, in-process HTTP/UI и workflow-тесты с изолированным fake MTProto-клиентом; без PostgreSQL- и provider-групп.
- `test:providers` — контрактные тесты адаптеров с fake fetch/клиентами. Команда не подключается к реальным аккаунтам, внешним API или provider sandbox.
- `test:integration` — исторический набор DB-gated тестов. До запуска проверяет loopback-хосты, уникальность баз, отдельное подтверждение и обязательные тестовые имена. Некоторые тесты внутри набора удаляют/пересоздают тестовые схемы; запускать только на их отдельных disposable базах и не использовать, если оператор запретил эти действия.
- `test:database` — отдельная проверка MedFlow bootstrap на PostgreSQL **18.7**, loopback-only, с выделенной `postgres` maintenance database. Создаёт новые уникальные `medflow_bootstrap_*_test` базы и намеренно оставляет их; не выполняет `DROP DATABASE`, `DROP SCHEMA`, `TRUNCATE` или reset.

`npm run test:api` и `npm run test:ui` оставлены как существующие целевые команды.

## PostgreSQL prerequisites

Все URL ниже должны указывать на **отдельные локальные одноразовые базы**, не на Render, shared/dev/production или данные пациентов. Тесты миграции, ролей, backup и хранилища выполняют `DROP`/reset таблиц и схем. В частности `tenant-migration-postgres.test.cjs` удаляет `crm_tenant`, `crm_v2` и `clinic_state` в выделенной `crm_tenant_migration_test`. Runner принимает только `localhost`, `127.0.0.1` или `::1`; не допускает URL query/host overrides; не печатает URL или credentials. Базы должны быть разными, потому что файлы запускаются параллельно.

### Изолированная проверка bootstrap на PostgreSQL 18.7

`test:database` — отдельно от исторического `test:integration` и без `DROP`/reset. Установите локальный disposable PostgreSQL 18.7, проверьте loopback-only connection к maintenance database `postgres` и роль с правом `CREATEDB`. Команда будет создавать отдельные уникальные базы и **оставляет** их на месте; указанный URL не должен вести к Aiven, Render, shared/dev, staging или production.

```sh
TEST_DATABASE_BOOTSTRAP_URL='postgresql://local-user@127.0.0.1:5432/postgres' \
TEST_DATABASE_BOOTSTRAP_CONFIRM=I_UNDERSTAND_THESE_ARE_LOCAL_EMPTY_TEST_DATABASES \
npm run test:database
```

Runner отклоняет remote host, URL overrides, иную database или отсутствие отдельного confirmation; URL/credentials не выводятся. На текущем этапе suite выполнен один раз на временном PostgreSQL 18.7 с синтетическими данными; он покрывает blank DB, repeated bootstrap, обе checksummed migration histories, tenant schema/indexes/FK, Backend tenant registration и `/ready`, данные после retry, legacy state preservation, empty partial-schema resume, occupied DB rejection и checksum-drift fail-closed. Это не заменяет staging backup/restore, cutover, multi-instance concurrency или production approval.

`test:integration` требует эти переменные:

- `TEST_ADMIN_JOURNEY_DATABASE_URL`
- `TEST_AI_DATABASE_URL`
- `TEST_BOOKING_DATABASE_URL` — база `crm_booking_test`
- `TEST_DATABASE_URL`
- `TEST_MANUAL_DATABASE_URL`
- `TEST_MIGRATION_DATABASE_URL`
- `TEST_RESTRICTED_POSTGRES_URL` — только `postgresql://user@127.0.0.1:55439/crm_roles_sandbox`
- `TEST_ROLES_DATABASE_URL`
- `TEST_ROLE_READINESS_DATABASE_URL` — только `postgresql://user@127.0.0.1:55439/crm_role_readiness_test`
- `TEST_SECURITY_DATABASE_URL`
- `TEST_SECURITY_RESTORE_DATABASE_URL` — отдельная база с именем, оканчивающимся на `_restore_test`
- `TEST_STAFF_ASSISTANT_DATABASE_URL`
- `TEST_TENANT_MIGRATION_DATABASE_URL` — база `crm_tenant_migration_test`
- `TEST_TELEGRAM_PATIENT_DATABASE_URL`
- `TEST_VAULT_INVENTORY_DATABASE_URL` — только `postgresql://user@127.0.0.1:55439/crm_vault_inventory_test`

Каждое имя, кроме явно указанного sandbox, должно оканчиваться на `_test`. Укажите `CRM_TEST_POSTGRES_CONFIRM=I_UNDERSTAND_THESE_ARE_LOCAL_DISPOSABLE_TEST_DATABASES`. Это не пароль и не заменяет проверки loopback/имён. Не используйте здесь production secret или production `DATABASE_URL`.

Если локальная PostgreSQL и все отдельные базы не подготовлены, integration-группа считается **не запущенной**, а не прошедшей. Отсутствие этой инфраструктуры не мешает `npm test`, `test:unit` и `test:providers`.

## CI

`.github/workflows/ci.yml` запускается на `push` и `pull_request` с Node.js `22.22.3`. Он выполняет `npm ci`, `npm run check:syntax`, `npm run test:unit`, `npm run test:providers` (включая fake MTProto/provider contract tests), затем аудит зависимостей. Runner ограничивает параллельный запуск четырьмя test-файлами, чтобы снизить нагрузку и нестабильность UI-тестов. Полный `npm audit` виден в логах, но не блокирует workflow; блокирующий порог — high/critical в production dependency graph (`npm audit --omit=dev --audit-level=high`). Low/moderate не блокируют. CI не запускает PostgreSQL- или provider-интеграции и не использует production secrets или реальные аккаунты.
