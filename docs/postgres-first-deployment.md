# Подготовка PostgreSQL 18.7 и запуск MedFlow на Render

**Область инструкции:** подготовить уже созданную пустую базу PostgreSQL 18.7+ в рамках major 18 для tenant runtime. Эти команды не создают Aiven service или database, не переключают Render и не переносят данные из `clinic_state` в организации tenant. В этой работе к Aiven/Render не подключались и production подготовка не выполнялась. До фактического production запуска оператор самостоятельно выполнит и проверит шаги ниже.

## Что будет создано

Bootstrap опирается на существующий код и порядок схем:

1. `public.clinic_state` с начальным пустым JSON state;
2. существующие таблицы и compatibility mirror `crm_v2`, их generated columns/индексы, исходный snapshot и checksummed `crm_v2.schema_migrations`;
3. уже существующие таблицы `crm_tenant` (`schema_version`, `organizations`, `logins`, `sessions`) с их PK/UNIQUE/FK;
4. checksummed `crm_tenant.schema_migrations`, фиксирующую проверенную версию tenant DDL.

Bootstrap проверяет фактические колонки, generated columns, PK/UNIQUE, индексы, валидированные FK, migration checksums, начальную legacy-запись и согласованность relational mirror. `/ready` при tenant startup выполняет read-only проверку этих структур и истории миграций, проверяет `clinic_state`/CRM baseline и доступ к PostgreSQL. Tenant startup **не выполняет DDL**.

## Требования и безопасность

- Сначала создайте в панели Aiven отдельный PostgreSQL **18.7 или новее в major 18** и отдельную пустую database. Bootstrap работает внутри существующей database и не выполняет `CREATE DATABASE`.
- Для Aiven используйте TLS connection string Aiven с `sslmode=require` (или более строгим `verify-ca`/`verify-full`, если оператор настроил соответствующий CA); задайте его и в Render runtime. Операторские `db:*` команды отклоняют remote URL без разрешённого SSL mode. `DATABASE_URL` хранится только в защищённой среде запуска команды/Render Environment; URL не вставлять в Git, документацию, shell history или логи.
- `TENANT_DATABASE_NAME` должен точно совпадать с именем database в пути `DATABASE_URL`.
- Сначала выполните `db:preview`. Не запускайте bootstrap на старой, общей, занятой или неизвестной базе. Для существующей базы с `clinic_state` используйте отдельный migration/rehearsal-путь ниже.
- Запуск `npm start` и Render deploy не вызывают bootstrap/migrate. Никогда не задавайте команду bootstrap как Render Build/Start command. Команды требуют отдельного явного confirmation; при неизвестной структуре останавливаются без очистки.
- Операторские команды не печатают connection string или данные клиники. Не использовать реальные пациентские/медицинские данные. Настроить независимые backups и сначала проверить восстановление в отдельной базе.

Перед командами задайте `DATABASE_URL` и `TENANT_DATABASE_NAME` из защищённого менеджера секретов/окружения (не помещайте реальный URL в командную строку):

```sh
# DATABASE_URL и TENANT_DATABASE_NAME уже поданы через защищённое окружение
npm run db:preview
```

Для новой пустой database ожидается `status: bootstrap_required`, `database_changed: false`.

## Bootstrap новой пустой database

Только если preview подтвердил новую пустую database и оператор проверил точное имя/endpoint:

```sh
MEDFLOW_DATABASE_CONFIRM=CREATE_MEDFLOW_TENANT_DATABASE_V1 npm run db:bootstrap
npm run db:check
```

Bootstrap — одна транзакция под advisory locks. Он проверяет database name и версию PostgreSQL, отказывается при любых пользовательских таблицах/схемах и атомарно создаёт legacy CRM baseline, существующие relational migration и tenant schema/history. Если проверка или любая migration не проходит, транзакция откатывается целиком. Никакие `DROP`, `TRUNCATE`, reset или автоматическое пересоздание схем не выполняются.

Повторный запуск на полностью подготовленной и валидной базе выдаёт `already_bootstrapped`, `database_changed: false` и ничего не перезаписывает. Тесты подтверждают сохранение зарегистрированной tenant organization, login/session indexes при таком повторе. Bootstrap может продолжить только пустую database со знакомой schema-only `crm_tenant` подготовкой; непустой или повреждённый частичный target отклоняется.

`db:check` — read-only, глубокая проверка migration checksums и полного соответствия `clinic_state`/`crm_v2`. `db:preview` — read-only и показывает `bootstrap_required`, `bootstrap_resumable`, `migration_required`, `ready` либо `blocked`; это не dry-run с DDL.

## Если database уже содержит `clinic_state`

**Не используйте `db:bootstrap`.** Сначала выполните `db:preview`. Если он показывает `migration_required`, зафиксируйте отдельно согласованный backup/restore, остановку writers и staging rehearsal. Только для разрешённой существующей database можно явно выполнить:

```sh
MEDFLOW_DATABASE_CONFIRM=APPLY_MEDFLOW_DATABASE_MIGRATIONS_V1 npm run db:migrate
npm run db:check
```

`db:migrate` применяет только существующий transaction-store/relational path и проверенную tenant DDL history в транзакции. Оно сохраняет `clinic_state` и snapshot; оно **не переносит** его payload в `crm_tenant.organizations` и не является tenant data cutover. Для cutover продолжает действовать отдельный [MIG-01 runbook](tenant-migration-runbook.md), его staging/freeze/backup gates и mapping. Не переключайте production Runtime на основании одного успешного `db:migrate`.

Если preview сообщает `blocked`, не пытайтесь обходить guard ручным SQL, удалением объектов или повторным bootstrap. Сохраните безопасный код ошибки, проверьте структуру на отдельном восстановленном staging clone и выполните отдельно согласованный forward-fix.

## Render: подключение Backend после подготовки Aiven

После успешного `npm run db:check` и отдельных approval/backup gates в Render Web Service укажите:

- Root directory `.`
- Build command `npm ci --omit=dev`
- Start command `npm start`
- Health check path `/ready`
- `CRM_STORAGE_MODE=tenant`
- `DATABASE_URL` — Aiven connection string как secret, с `sslmode=require`
- `TENANT_DATABASE_NAME` — точное имя database из этого URL
- `CRM_CORS_ALLOWED_ORIGINS` — только утверждённый точный HTTPS Pages origin

Не устанавливайте `MEDFLOW_DATABASE_CONFIRM` в Render. Не запускайте schema-preparation или migration команду в `npm start`/Render deploy. При отсутствующей, неполной, старой или не совпадающей схеме Backend не должен перейти в ready; startup/`/ready` fail closed и не чинят БД автоматически. Путь приложения после подготовленной БД описан в [deployment boundaries](deployment.md).

## Реальные PostgreSQL 18.7 tests

Отдельный безопасный bootstrap suite запускается командой `npm run test:database`. Ей нужен локальный loopback PostgreSQL **ровно 18.7** с ролью `CREATEDB`; задаётся только maintenance DB `postgres`, без query overrides, Render/Aiven/remote URL и production secrets. Suite создаёт отдельные уникальные базы `medflow_bootstrap_*_test` и **намеренно оставляет их**; он не содержит `DROP DATABASE`, `DROP SCHEMA`, `TRUNCATE` или reset. Подтверждение:

```sh
TEST_DATABASE_BOOTSTRAP_URL='postgresql://local-user@127.0.0.1:5432/postgres' \
TEST_DATABASE_BOOTSTRAP_CONFIRM=I_UNDERSTAND_THESE_ARE_LOCAL_EMPTY_TEST_DATABASES \
npm run test:database
```

Использовать только локальный disposable PostgreSQL cluster, не приведённый placeholder и не настоящие секреты. Suite проверяет чистый bootstrap, повторный запуск, schema/migration history, все tenant tables/indexes/FK, tenant Backend и `/ready`, сохранность данных после повторного запуска и существующего legacy state, resume пустой schema-only подготовки, отказ на занятой базе и fail-closed при checksum drift.
