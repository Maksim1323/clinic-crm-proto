# MIG-01 — миграция и возврат tenant-состояния

## Статус и граница

В репозитории есть отдельный same-database staging rehearsal: `apps/api/src/storage/tenant-migration.js` и `scripts/tenant-migration-rehearsal.js`. По умолчанию команда выполняет только read-only dry-run; startup и deploy её не вызывают. Write actions жёстко ограничены базами с суффиксом `stage`, `staging` или `test`, требуют отдельных подтверждений staging и остановки writers. Это не production migration command и не разрешение включать tenant mode.

**Репетиция на staging в этой рабочей среде не выполнена:** доступной выделенной PostgreSQL staging-базы и подтверждённого restore сюда не предоставлено. Интеграционный сценарий добавлен, но требует отдельную локальную одноразовую PostgreSQL-базу `crm_tenant_migration_test`. До успешного staging прогона, restore drill и проверки ниже MIG-01 остаётся незакрытой. Для полной приёмки также нужны внешние зависимости OPS-01, TEN-01 и DATA-02. Настоящие медицинские/персональные данные не использовать.

## Mapping и неизменяемость

| Источник | Целевой tenant model | Правило |
|---|---|---|
| `public.clinic_state.payload` с `id=1` | `crm_tenant.organizations.payload` | Полный JSON state без обёртки/фильтрации: очереди, сообщения, карточки, пользователи, сессии, аудит, неизвестные будущие поля и прочие ключи остаются в payload. |
| `crm_v2` entity mirror и `migration_meta` | Проверка источника перед переносом | Источник принимается только если `legacy_hash`, объединённый mirror, исходный JSONB и точный JSON round-trip согласованы. Rehearsal ничего не исправляет и не запускает relational DDL. |
| Явное соответствие оператора | `crm_tenant.organizations.id/name` | `TENANT_MIGRATION_ORGANIZATION_ID` — стабильный `org_` + 32 lowercase hex; название задаётся отдельно и обрезается только по краям. Legacy `clinic_state` не содержит авторитетного organization ID/name. |
| `staffUsers` / `staffSessions` в state | `crm_tenant.logins` / `crm_tenant.sessions` | Логины индексируются в lowercase, сессии — только по существующему hash. Пароли, токены, карточки и сообщения не выводятся в отчёт; исходные ID сверяются через SHA-256 fingerprints. FK: login→organization, session→(organization,user login). |

Неприсутствующие в старом state `staffUsers`/`staffSessions` остаются отсутствующими; tenant-store трактует их как пустые только при построении индексов. Если отсутствует legacy-поле `jobs`, миграция сохраняет payload без него, а tenant transaction предоставляет пустую очередь обработчикам после точной JSONB-проверки. Мигратор не нормализует и не добавляет произвольные поля. Некорректные записи, незнакомые форматы или повторяющиеся нормализованные логины останавливают действие.

CLI-отчёт содержит counts, fingerprints ключей/ID, SHA-256 payload, число login/session entries, состояние schema/FK и конфликты. Он не выводит payload, сырые клинические данные, chat/patient IDs, логины, сессии или URL. `crm_tenant.migration_control` сохраняет mapping, hashes/status и полный исходный JSONB snapshot, чтобы baseline оставался доступен после rollback, когда `clinic_state` уже обновлён tenant-записями. Это дополнительная копия внутри той же БД с теми же требованиями доступа/retention; она **не** является независимым backup или заменой OPS-01.

## Preconditions

1. OPS-01: получить отдельную подтверждённую synthetic staging-копию; выполнить restore/reconciliation по backup runbook и сохранить закрытый отчёт. Не использовать production URL, production-данные или общую dev-базу.
2. TEN-01/DATA-02: установить проверенный release и зависимости; `crm_v2` должен быть уже согласован с `clinic_state`. Перед rehearsal остановить старые экземпляры, фоновые процессы и записи; отключить реальные интеграции/внешние отправки. Не полагаться на одну только транзакционную блокировку: запросы могут продолжиться после её commit.
3. Скопированная база должна называться с окончанием `stage`, `staging` или `test`. Подключение задаётся через защищённое окружение; не печатать URL. Подготовить shared tenant schema отдельной явной командой, не включая tenant mode:

   ```sh
   TENANT_PREPARE_CONFIRM=PREPARE_SHARED_TENANT_SCHEMA_V1 \
   node scripts/prepare-shared-tenant-schema.js
   ```

   При этом `DATABASE_URL` и `TENANT_DATABASE_NAME` должны относиться к той же staging-базе. Эта команда создаёт только DDL `crm_tenant`; она не переносит данные.
4. Безопасно задать `TENANT_MIGRATION_ORGANIZATION_ID` и `TENANT_MIGRATION_ORGANIZATION_NAME`. Хранить их в окружении/менеджере секретов, не добавлять в Git или shell history. Секреты подключения и пользовательские строки отчёта также не сохранять в открытые логи.

## Dry-run и первичный перенос

Dry-run — действие по умолчанию. Он читает legacy state/mirror и текущую tenant схему согласованным read-only snapshot; запись/DDL не выполняет.

```sh
TENANT_MIGRATION_STAGING_CONFIRM=I_CONFIRM_THIS_IS_A_DISPOSABLE_STAGING_DATABASE \
node scripts/tenant-migration-rehearsal.js
```

Продолжать только при `status: ready`, `database_changed: false`, пустом tenant target, `sourceMirrorVerified`, `sourceJsonRoundtripVerified` и проверенных FK. Разобрать все конфликты. Не удалять и не очищать уже существующие tenant rows для обхода ошибки. Хранить report с ограниченным доступом: fingerprints полезны для сверки, но отчёт может раскрывать операционные метаданные.

Перед write action отключить старое приложение/worker и подтвердить freeze; не переключать публичный трафик. Write gate использует staging DB suffix и требует:

```sh
TENANT_MIGRATION_ACTION=migrate \
TENANT_MIGRATION_STAGING_CONFIRM=I_CONFIRM_THIS_IS_A_DISPOSABLE_STAGING_DATABASE \
TENANT_MIGRATION_FREEZE_CONFIRM=ALL_APP_AND_WORKER_WRITERS_STOPPED \
TENANT_MIGRATION_CONFIRM=APPLY_TENANT_MIGRATION_V1 \
node scripts/tenant-migration-rehearsal.js
```

Переменные с URL/ID/name должны быть заданы в защищённом окружении до вызова; пример выше не содержит их значений. Команда под одной транзакцией и блокировками сверяет источник, вставляет tenant organization/login/session indexes, повторно сверяет counts/keys/IDs/FK/checksums и сохраняет migration-control hash. Source `clinic_state` и `crm_v2` не меняются. Любая ошибка или несовпадение откатывает транзакцию. Повторный запуск после успешного действия — no-op `already_migrated`; он не перезаписывает tenant state.

После `status: migrated` проверить `reconciliation.ok` и все check-поля. Только в изолированной staging-среде включить `CRM_STORAGE_MODE=tenant` для соответствующего приложения на том же `DATABASE_URL`, выполнить синтетический login/read/write тест, сверить фактические fingerprints и убедиться, что никакие фоновые/внешние отправки не запущены. Старый экземпляр не должен обслуживать записи одновременно с tenant runtime.

## Rollback

Rollback не удаляет tenant state: он переносит **текущее** содержимое единственной tenant organization обратно в `clinic_state` и в одном DB transaction синхронизирует `crm_v2` через `relational.save`. Перед ним остановить tenant app и все workers, подтвердить freeze, затем выполнить:

```sh
TENANT_MIGRATION_ACTION=rollback \
TENANT_MIGRATION_STAGING_CONFIRM=I_CONFIRM_THIS_IS_A_DISPOSABLE_STAGING_DATABASE \
TENANT_MIGRATION_FREEZE_CONFIRM=ALL_APP_AND_WORKER_WRITERS_STOPPED \
TENANT_MIGRATION_CONFIRM=ROLLBACK_TENANT_MIGRATION_V1 \
node scripts/tenant-migration-rehearsal.js
```

Запуск fail-closed, если legacy source изменился после cutover, зеркало расходится, индексы/FK не сходятся, отсутствует migration-control mapping, появилась больше чем одна organization или нарушено соответствие текущей tenant state. В таком случае не чинить вручную: сохранить отчёт, удерживать freeze и расследовать/выполнить forward-fix.

После `status: rolled_back` в staging переключить приложение на предусмотренный staging legacy mode и проверить вход, карточки, диалоги, tasks, audit, counts и fingerprints. Production `legacy` режим запрещён кодовой конфигурацией; staging-only rollback rehearsal не является инструкцией обходить этот guard. `crm_tenant` остаётся целым, migration-control хранит контрольный hash и статус.

## Forward-fix после rollback

Если после rollback на legacy-состоянии выполнена новая запись, сначала остановить legacy app/workers и заморозить writers. `forward-fix` сверяет текущую legacy таблицу с `crm_v2`, проверяет, что tenant row не менялась после rollback, затем транзакционно обновляет tenant payload и пересобирает login/session indexes:

```sh
TENANT_MIGRATION_ACTION=forward-fix \
TENANT_MIGRATION_STAGING_CONFIRM=I_CONFIRM_THIS_IS_A_DISPOSABLE_STAGING_DATABASE \
TENANT_MIGRATION_FREEZE_CONFIRM=ALL_APP_AND_WORKER_WRITERS_STOPPED \
TENANT_MIGRATION_CONFIRM=FORWARD_FIX_TENANT_MIGRATION_V1 \
node scripts/tenant-migration-rehearsal.js
```

При `status: forward_fixed` повторить tenant reconciliation, снова проверить синтетический tenant login/read/write и `migrate` dry-run (после активного control row повторный migrate должен быть `already_migrated`). Если tenant state менялась после rollback или обнаружено несколько организаций, forward-fix отказывается перезаписывать данные.

## Freeze, dual-write и приёмка

Приложение не реализует dual-write между `clinic_state` и tenant organization. После успешного cutover tenant-записи не отражаются в `clinic_state`, поэтому rollback требует полной остановки tenant writers и копирует latest tenant state обратно. После rollback legacy-записи не отражаются в tenant payload, поэтому перед возвратом к tenant mode нужны freeze и forward-fix. DB transaction/table locks закрывают гонки внутри операции, но не удерживают writers выключенными после commit; это ответственность staging orchestration.

Приёмка MIG-01: повторяемый dry-run/apply/no-op, counts и key/ID fingerprints совпадают, payload/checksums exact, FK/index reconciliation прошёл; staging rollback сохранил tenant-записи; после синтетической legacy-записи forward-fix восстановил равенство tenant/legacy; отдельный backup/restore проверен согласно OPS-01. Текущая среда не предоставила staging DB, поэтому эти операционные этапы ещё нужно реально запустить до закрытия задачи.
