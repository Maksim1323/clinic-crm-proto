# Этап 1: безопасная подготовка tenant-хранилища

**Статус: частично реализовано, не готово к публичной эксплуатации.** `apps/api/src/server-bootstrap.js` подключает tenant connection только при явном `CRM_STORAGE_MODE=tenant`; запуск не создаёт DDL и не переносит данные. Текущий вариант использует общую существующую PostgreSQL-базу с `crm_tenant` рядом с `clinic_state`, как описано в [плане общей базы](shared-database-plan.md). Самостоятельная регистрация не подтверждает владение клиникой.

## Сохраняющиеся компоненты

- `scripts/prepare-shared-tenant-schema.js` — отдельная подтверждаемая подготовка базовой схемы. Startup выполняет только read-only проверку.
- `apps/api/src/storage/tenant-connection.js` — tenant connection pool с проверкой ожидаемой базы и схемы; unscoped `transact()` запрещён.
- `apps/api/src/storage/tenant-store.js` — `transactByToken` разрешает клинику по серверной сессии, блокирует строку организации и изменяет индексы только внутри транзакции.
- Tenant mode поддерживает session-scoped CRM storage/auth, но не наследует глобальные provider secrets и не включает Telegram transport или фоновые AI workers.
- Тесты используют подставные соединения и HTTP/application fixtures. Они не заменяют проверку SQL, concurrency и schema permissions на отдельной одноразовой PostgreSQL-базе.

## Удалённые компоненты

Tenant Bot API registry, webhook lifecycle/routing, bot-schema preparation, tenant-specific Telegram auto-reply worker/scheduler и связанные локальные synthetic tenant-server/smoke harnesses удалены. Telegram в tenant mode не принимает и не отправляет сообщения. Пользовательский MTProto transport остаётся в одноклиническом legacy runtime; глобальная MTProto-сессия в tenant mode отклоняется. См. [текущее состояние многоклинического режима](render-multiclinic-work.md).

## Необходимые действия до эксплуатации

1. Согласовать отдельный план подключения и изменения Render; не менять действующий `DATABASE_URL` самостоятельно.
2. На отдельной PostgreSQL-базе проверить read-only preflight, транзакционность, конкурентные изменения, ошибки и повторную проверку сессий.
3. Завершить распределённую защиту регистрации/входа, план backup/restore, проверку прав БД и независимую проверку безопасности.
4. Подготовить staging rehearsal с синтетическими данными и отдельное согласованное переключение/rollback.
5. Не использовать персональные или медицинские данные до отдельной production-приёмки.
