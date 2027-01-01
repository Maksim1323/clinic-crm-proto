# Статический Frontend в Cloudflare Pages

Единственный исходный пакет Pages находится в `apps/web/`. Это статические HTML/CSS/JS и `_headers`; в каталоге нет Backend, server filesystem, npm runtime dependencies, сертификатов, базы данных или секретов. Ранее синхронизируемая копия `cloudflare-pages/` удалена, поэтому UI-компоненты больше не поддерживаются в двух местах.

## Настройки проекта Pages

В Cloudflare Pages укажите:

- **Framework preset:** `None`
- **Root directory:** `apps/web`
- **Build command:** `node ../../scripts/build-pages.cjs`
- **Build output directory:** `dist`
- **Build environment variable:** `CRM_API_BASE_URL`

`CRM_API_BASE_URL` должен быть точным HTTPS-origin независимого API (только `https://` и host, без учётных данных, пути, query, fragment, wildcard или завершающего `/api`). Значение публичное: скрипт сборки вставляет его в `dist/js/config.js` и добавляет ровно этот origin к `connect-src` в собранном `_headers`. Секреты в эту переменную не помещаются. Пустой или некорректный origin останавливает сборку; готовый Pages сайт не будет молча запрашивать API по своему домену.

Реальный Backend origin намеренно не задан: используйте адрес только после создания и отдельного согласования API-сервиса. Не копируйте API URL в исходный `apps/web/js/config.js`, CSP вручную не расширяйте и не добавляйте URL/ключи в Git. В локальной исходной конфигурации `apiBaseUrl` остаётся пустым и означает same-origin для тестового/локального harness.

## CORS и безопасность браузера

Pages выполняет прямые cross-origin вызовы к API; он не является proxy. На Backend задайте `CRM_CORS_ALLOWED_ORIGINS` точным HTTPS-origin Pages (с конкретным `pages.dev` host или собственным доменом после его назначения). Backend принимает preflight только для перечисленных origin, методов `GET, POST, PUT, DELETE` и заголовков `Authorization, Content-Type`. Cookies и `Access-Control-Allow-Credentials` не используются. Не разрешайте `*`, `*.pages.dev`, широкий `https:` или случайные preview-домены. Существующие bearer-сессии и проверки ролей остаются обязательными.

CSP исходника содержит только `connect-src 'self'`; build добавляет только настроенный API origin. `script-src 'self'`, `script-src-attr 'none'`, ограничения объектов/base/form, nosniff, Referrer-Policy и Permissions-Policy сохраняются. Секреты интеграций и пациентские данные не попадают в Pages artifact.

## Проверки

- `npm run check:pages` проверяет точный allowlist статических исходников, ссылки HTML и базовую CSP.
- `npm run build:web` использует тот же сборщик из корня и требует `CRM_API_BASE_URL`.
- Тесты сборки проверяют, что конфигурация и CSP получают один exact origin, а package.json, `.env` и PEM-файлы не попадают в artifact.
- Никакой Pages deployment или production/staging API-запрос в рамках подготовки не выполнялся. Полная карта Render/Aiven и оставшиеся DB prerequisites — в [deployment.md](deployment.md).
