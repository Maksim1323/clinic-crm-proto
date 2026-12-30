# TEN-04/05 — tenant Telegram Bot API webhook и registry

**Кодовая реализация TEN-04/05 и AI-02/03 есть; эксплуатационная приёмка не пройдена.** Bot registry, tenant AI queue/worker и scheduler доступны только при явном `CRM_STORAGE_MODE=tenant` с заранее подготовленной bot-schema и ключами. Это не переключает Render и не выполняет DDL при старте. До независимой проверки PostgreSQL и staging rehearsal используйте только синтетические данные и отдельного тестового бота; наличие кода не означает разрешение patient-data pilot.

## Настройка

1. Подготовьте базовую `crm_tenant` отдельной подтверждаемой операцией. `DATABASE_URL` и `TENANT_DATABASE_NAME` должны указывать на ту же заранее выбранную базу.
2. Создайте случайный 32-байтовый hex-ключ и сохраните его как секрет `TENANT_BOT_ENCRYPTION_KEY` отдельно от базы. Ключ должен оставаться постоянным: безопасная ротация encryption key здесь не реализована.
3. Отдельно задайте постоянный случайный 32-байтовый hex-ключ `INTEGRATION_SECRETS_KEY`. Он шифрует ключ AI-провайдера с organization-bound AES-256-GCM AAD и не заменяет `TENANT_BOT_ENCRYPTION_KEY`; при совпадении байтов startup tenant runtime откажется запускаться. Изменение/потеря ключа делает сохранённые настройки недоступными.
4. На той же базе выполните явную дополнительную подготовку:

   ```sh
   TENANT_BOT_PREPARE_CONFIRM=PREPARE_TENANT_BOT_SCHEMA_V2 npm run tenant:bot-schema
   ```

   Команда проверяет точное имя базы и ключ, добавляет/обновляет только `crm_tenant` bot-таблицы и закрывает соединение. Она не вызывает Telegram, не создаёт webhook и не запускается при deploy/startup. Не запускайте её на production без отдельного одобрения, backup и проверенной процедуры восстановления.
5. Укажите публичный HTTPS origin в `TELEGRAM_WEBHOOK_BASE_URL` (без пути, query или fragment). Если значение не задано, используется `RENDER_EXTERNAL_URL`. Адрес не берётся из HTTP `Host` и не принимается от клиента.
6. Подключайте выделенного тестового бота. Если у него уже есть другой webhook, CRM откажется заменять его без явного `replaceExistingWebhook: true`; старый URL/секрет не сохраняется для восстановления. Используйте бота, не занятого другими системами.

`TELEGRAM_BOT_TOKEN` и `TELEGRAM_WEBHOOK_SECRET` остаются запрещёнными глобальными настройками. Не записывайте токены, webhook secret, сообщения или пациентские данные в логи, issue, Git или чат.

## Tenant API

Все management endpoints требуют активный bearer session управляющего клиники. Они не принимают `organizationId`, `clinicId` или `tenantId`; клиника определяется только по серверной сессии.

- `GET /api/manage/telegram/bot` — возвращает только статус, без bot token, bot ID, route или webhook secret.
- `POST /api/manage/telegram/bot` — тело `{ "botToken": "...", "replaceExistingWebhook": false }`; подтверждение необязательно, если внешнего webhook нет. Сначала проверяются token и `getMe`, затем подготавливается уникальные route/secret и вызывается `setWebhook`.
- `POST /api/manage/telegram/bot/rotate` — то же тело; новый токен должен относиться к тому же bot identity. Webhook secret и route меняются, старый route принимает уже отправленные события в течение короткого grace window. Старый token/secret в API не возвращаются.
- `POST /api/manage/telegram/bot/reconcile` — пустое тело; повторяет тот же `setWebhook` или `deleteWebhook`, если предыдущий внешний запрос имел неопределённый результат. Пока операция ещё выполняется, API откажет; не делайте слепой повтор.
- `DELETE /api/manage/telegram/bot` — отключает webhook без удаления pending updates у Telegram, очищает зашифрованный token и routes. При изменившемся внешнем webhook нужно явное `{ "confirmExternalWebhook": true }`.
- `POST /api/telegram/webhook/<random-route>` — публичный callback Telegram; принимает только точный `X-Telegram-Bot-Api-Secret-Token`. Route → bot → tenant разрешается в серверном registry. Tenant ID из JSON body игнорируется. Telegram `update_id` сохраняется с уникальным ограничением, поэтому replay/duplicate возвращает успех без повторной обработки.
- `GET/PUT /api/manage/integrations` — manager-only настройки AI-провайдера текущей клиники (Gemini, GigaChat или OpenAI-compatible HTTPS endpoint). API key шифруется ключом `INTEGRATION_SECRETS_KEY` с AAD организации; публичный ответ содержит только признак наличия ключа. Формы неподдерживаемых tenant-каналов скрыты и API отвергает их изменение.
- `GET /api/manage/ai-jobs` — manager-only список последних `unknown`, `failed` и `dead_letter` задач без текста ответа/секретов.
- `POST /api/manage/ai-jobs/<job-id>/reconcile` — явное `{ "outcome": "sent", "confirmSent": true }` либо `{ "outcome": "not_sent", "confirmNotSent": true }`. Повтор доступен только при активном scheduler, неизменившемся диалоге в режиме ожидания и подтверждении сотрудником; отправляется только ранее записанный текст. Статус `unknown` никогда не повторяется автоматически.

После успешного disable сохраняется минимальная ownership tombstone и журнал update ID, чтобы этот Bot ID нельзя было автоматически передать другой клинике или повторно обработать старый update. Повторное подключение того же бота разрешено только прежнему tenant; перевод бота между клиниками не входит в эту задачу.

Webhook принимает входящие события в состояние одной клиники. После готовности registry запускается bounded tenant scheduler: AI worker использует только активного бота этой организации, её зашифрованную конфигурацию провайдера и tenant-scoped транзакции. Ручной `POST /api/telegram/conversations/:id/send` в multi-tenant режиме пока возвращает 503; автоматические ответы включаются только при активном Telegram-боте и настроенном AI-провайдере. Истёкшая lease во время `sending` переводит ledger в `unknown`, а не в автоматический retry. `deleteWebhook` не удаляет ожидающие у Telegram события; при повторном подключении того же бота они могут поступить в ту же клинику.

## Проверка и ограничения

Синтетические тесты покрывают проверку/ошибки bot token, identity, подпись webhook, изоляцию двух клиник, replay/duplicate, rotation, disable и сверку неопределённого результата. Query doubles не доказывают SQL/lock-конкурентность настоящего PostgreSQL, работу публичного HTTPS endpoint, поведение Telegram или доступность Render. Отдельная PostgreSQL integration и staging rehearsal здесь не выполнялись. Не подключайте реальные пациентские данные и не считайте эту задачу разрешением на эксплуатацию.
