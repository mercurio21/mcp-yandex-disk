# mcp-yandex-disk

MCP-сервер Яндекс Диска для агентов: список и поиск файлов, метаданные, папки, копирование/перемещение/удаление (в корзину или насовсем), чтение и запись текста, ссылки на скачивание и загрузку, загрузка по URL, публичные ссылки (свои и чужие), корзина. 26 инструментов `disk_*`; изменяющие помечены `readOnlyHint: false`, необратимые — `destructiveHint: true`.

## Как это работает
- Stateless MCP по HTTP (JSON, без SSE) в Yandex Cloud Function за API Gateway (шлюз нужен, чтобы заголовок `Authorization` дошёл до функции).
- Ключей на сервере нет. Токен Яндекс ID приходит с каждым запросом от роутера: `Authorization: Bearer <t>` (OAuth роутера) или `X-Yandex-Oauth-Token`; прямой вызов — `Authorization: OAuth <t>`.
- Файлы больше ~1 МБ через MCP не гоняем (лимит тела у Cloud Functions ~3.5 МБ): текст — `disk_read_text`/`disk_write_text`, остальное — ссылки `disk_download_url`, `disk_upload_link`, `disk_upload_from_url`.
- Ошибки Диска переводятся в текст для агента (можно ли повторять, что делать). Асинхронные операции (папки, загрузка по URL) ждут до 15 с.

## Токен
Приложение на https://oauth.yandex.ru/ с правами Диска: `cloud_api:disk.read`, `cloud_api:disk.write`, `cloud_api:disk.info` (и `cloud_api:disk.app_folder`, если нужна только папка приложения).

## Разработка
```
npm ci && npm run check && npm test && npm run build
npm run dev   # http://127.0.0.1:8787/mcp
```

## Деплой
Пуш в `main` → GitHub Actions: проверки, тесты, сборка, деплой функции и шлюза, смоук-тест `tools/list`. Нужны секрет `YC_SA_JSON_CREDENTIALS` и переменные `YC_FOLDER_ID`, `YC_FUNCTION_NAME`, `YC_GATEWAY_NAME`.
