# Этап 1: безопасная подготовка tenant-хранилища

**Статус: кодовая подготовка и локальная PostgreSQL 18.7 acceptance реализованы; production/staging эксплуатация не одобрена.** `apps/api/src/server-bootstrap.js` подключает tenant connection только при явном `CRM_STORAGE_MODE=tenant`; runtime startup не создаёт DDL и не переносит данные. Новые explicit `db:check`, `db:preview`, `db:bootstrap`, `db:migrate` команды и Aiven/Render шаги описаны в [плане общей базы](shared-database-plan.md) и [first-deployment runbook](postgres-first-deployment.md). Самостоятельная регистрация не подтверждает владение клиникой.

## Сохраняющиеся компоненты

- `scripts/database-operator.js` — `bootstrap`/`migrate` требуют отдельного подтверждения, `check`/`preview` работают read-only. Обычные `npm start` и Render deploy их не вызывают.
- `apps/api/src/storage/tenant-schema.js` ведёт checksummed tenant migration history. `tenant-connection.js` проверяет PostgreSQL 18.7+, CRM baseline, истории миграций, реальные tenant columns/indexes/constraints/FKs и запрещает unscoped `transact()`.
- `tenant-store.js` через `transactByToken` определяет клинику по серверной сессии, блокирует строку организации и обновляет индексы в одной транзакции.
- Tenant mode поддерживает session-scoped CRM storage/auth, но не наследует глобальные provider secrets и не включает Telegram transport или фоновые AI workers.
- `npm run test:database` прошёл на временном PostgreSQL 18.7. Unit/CI fixtures отделены от реальной БД; локальная acceptance-проверка не заменяет staging restore, concurrency/permissions review или production approval.

## Удалённые компоненты

Tenant Bot API registry, webhook lifecycle/routing, bot-schema preparation, tenant-specific Telegram auto-reply worker/scheduler и связанные локальные synthetic tenant-server/smoke harnesses удалены. Telegram в tenant mode не принимает и не отправляет сообщения. Пользовательский MTProto transport остаётся в одноклиническом legacy runtime; глобальная MTProto-сессия в tenant mode отклоняется. См. [текущее состояние многоклинического режима](render-multiclinic-work.md).

## Необходимые действия до эксплуатации

1. Согласовать отдельный план подключения и изменения Render; не менять действующий `DATABASE_URL` самостоятельно.
2. Локальный PostgreSQL 18.7 bootstrap/API/readiness suite уже пройден; на отдельном staging restore отдельно проверить миграцию существующих данных, concurrent instances, DB permissions и восстановление backup.
3. Завершить распределённую защиту регистрации/входа, план backup/restore, проверку прав БД и независимую проверку безопасности.
4. Подготовить staging rehearsal с синтетическими данными и отдельное согласованное переключение/rollback.
5. Не использовать персональные или медицинские данные до отдельной production-приёмки.
