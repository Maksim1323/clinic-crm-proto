# Статическая публикация Frontend в Cloudflare Pages

`cloudflare-pages/` — статическая копия только ресурсов, необходимых текущему UI. Backend и PostgreSQL остаются отдельными сервисами. Деплой и обращения к production/staging в рамках подготовки не выполнялись.

## Параметры Cloudflare Pages

- **Framework preset:** `None`
- **Root directory:** `cloudflare-pages`
- **Build command:** пусто
- **Build output directory:** `.`

Каталог Pages не содержит Backend, `.env`, базу, секреты интеграций или package runtime. UI-файлы копируются из корня; `cloudflare-pages/js/config.js` — отдельная deployment-настройка, где может отличаться только `apiBaseUrl`. Локальный `js/config.js` оставляйте пустым для same-origin-разработки. `npm run check:pages` проверяет синхронность логики, выбранные файлы и совпадение Pages API origin с CSP.

## Настроить до подключения отдельного Backend

Публичный адрес Backend намеренно не задан. До публикации задайте его в двух местах, используя **точный HTTPS origin** вашего Backend (только схема и host/port, без `/api`, пути, query, fragment и учётных данных):

1. В `cloudflare-pages/js/config.js` заполните `apiBaseUrl`. Пустое значение оставляет запросы same-origin и предназначено для существующей локальной разработки; Pages на отдельном домене так работать не будет.
2. В `cloudflare-pages/_headers` добавьте тот же origin к источникам `connect-src` в CSP. Не заменяйте его на `https:` и не используйте `*` или маску.
3. На Backend задайте `CRM_CORS_ALLOWED_ORIGINS` точным HTTPS origin Pages-сайта (например, его конкретный `pages.dev` host или назначенный custom domain — не шаблон). Для нескольких явно разрешённых сайтов используйте запятые. Изменение действует только после отдельного обновления конфигурации Backend.

Backend отвечает на preflight только для exact origins из allowlist, разрешая необходимые методы `GET, POST, PUT, DELETE` и заголовки `Authorization, Content-Type`. Cookie/credentialed CORS не включён; `Access-Control-Allow-Credentials` и wildcard origin не выдаются. API bearer-аутентификация и серверные проверки прав остаются обязательными и не меняются. Если Pages preview использует другой origin, его можно добавить только отдельной явной записью после согласования; не разрешайте wildcard `*.pages.dev`.

В браузере bearer-токен сохраняется в `sessionStorage` текущего Frontend origin, не в cookie и не в Pages-конфигурации. Другие черновики интерфейса также используют `sessionStorage`; `localStorage` читается только для совместимого импорта старых локальных карточек/задач и не является серверной аутентификацией. Не помещайте секреты провайдеров, пароли, токены Backend или данные пациентов в `js/config.js`.

## Проверки и ограничения

- `npm run check:pages` проверяет, что Pages содержит только ожидаемую статическую выборку и что копии совпадают с исходниками.
- `npm run check:syntax`, `npm run test:unit` и `npm run test:providers` запускаются локально; тесты API/CORS работают с синтетической конфигурацией и локальными временными данными.
- Отдельный Frontend origin требует фактически настроенных CSP и CORS на обоих сервисах. Пока реальный hostname не задан и Backend не обновлён, cross-origin сценарий намеренно не считается готовым.
- До получения разрешения не выполнять деплой, не проверять production/staging API и не подключать реальную БД. Эта подготовка сама по себе не является аудитом соответствия медицинским или регуляторным требованиям.
