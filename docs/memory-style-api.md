# Память, этап 2: слой стиля автора — контракт API

Сервер не дообучает модели. Он хранит в отдельной базе памяти (Neon, `MEMORY_DATABASE_URL`) пары «реплика собеседника → реальный ответ автора», судьбу предложенных ответов, устойчивые факты и дайджесты, а по запросу клиента находит похожие примеры, чтобы клиент подставил их в промпт как цитируемые данные (retrieval).

Этот документ — контракт для клиента (приложение/плагин). Всё, что здесь не описано, клиент использовать не должен.

## Включение

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `MEMORY_ENABLED` | `false` | Общий выключатель памяти (v1 и этап 2). При `false` все маршруты ниже, кроме `DELETE`, отвечают 503 `memory_disabled` |
| `MEMORY_DATABASE_URL` | — | Отдельная база памяти (не база авторизации) |
| `EMBEDDINGS_ENABLED` | `false` | Включает эмбеддинги. Без них поиск только текстовый (pg_trgm + полнотекстовый) |
| `EMBEDDING_MODEL` | `Qwen3-Embedding-8B` | Модель `POST {UPSTREAM_BASE_URL}/embeddings` (через тот же пул ключей и failover, что и чат) |
| `EMBEDDING_TIMEOUT_MS` | `15000` | Бюджет одного пакета эмбеддингов |
| `EMBEDDING_BATCH_SIZE` | `32` (макс. 64) | Текстов в одном запросе к `/embeddings` |
| `STYLE_RETENTION_DAYS` | `90` (1…365) | Срок хранения чужих текстов: пары, отзывы, факты о собеседнике, дайджесты |
| `DIGEST_MODEL` | первая из `BEST_OF_MODELS` | Модель дайджеста (затем `MODEL_FALLBACKS`) |
| `DIGEST_TIMEOUT_MS` | `30000` | Бюджет генерации дайджеста |

Хранилище эмбеддингов определяется автоматически: если в базе доступно расширение pgvector (`CREATE EXTENSION IF NOT EXISTS vector` пробуется только при `EMBEDDINGS_ENABLED=true`), колонка `vector(N)`, где N — размерность первого ответа модели; иначе `real[]` и косинус считается на сервере по заранее отобранным кандидатам. Сменить модель с другой размерностью без ручной миграции нельзя: векторы другой размерности не сохраняются, поиск остаётся текстовым.

## Общие правила

- Префикс `/v1/memory`. Тело — JSON, `Content-Type: application/json`.
- Заголовки как в v1: `Authorization: Bearer <токен>` и `X-Zephyr-Account-Id: <Telegram ID владельца токена>`. Владелец берётся **только** из проверенного токена; заголовок лишь сверяется. Токен без Telegram-владельца — 403 `telegram_owned_token_required`; чужой ID — 403 `memory_account_mismatch`; нет/кривой заголовок — 400 `memory_account_required`.
- Данные этапа 2 привязаны к владельцу и `area`. `area` — метка, которую выбирает клиент: `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$`. Рекомендуется `global`, `dialog:<dialogId>`, `dialog:<dialogId>:<topicId>`. Разные владельцы никогда не видят данные друг друга; разные `area` не смешиваются в поиске.
- Любое неизвестное поле в теле или неверный тип → 400 `invalid_memory_input`. Строки обрезаются по краям пробелов; пустые после обрезки и содержащие `\0` отклоняются.
- Ответы с `Cache-Control: no-store`. Тексты сообщений и ошибки SQL не логируются и не возвращаются.
- Лимиты тела: `POST /style` и `POST /feedback` — 1 MiB, остальные — 256 KiB (больше → 413).
- Частотный лимит токена действует всегда. Дневные лимиты AI: эмбеддинги расходуют только символьный бюджет (число символов отправленных текстов), счётчик запросов не трогают; при исчерпанном лимите эмбеддинги пропускаются (`embedding: "skipped_quota"`), а запись/поиск продолжают работать текстом. Генерация дайджеста считается как запрос к чату (запрос + символы) и при исчерпанном лимите получает 429.

Ошибка всегда имеет вид `{"error":{"type":"...","code":"...","message":"..."}}`:

| HTTP | code | Когда |
|---|---|---|
| 400 | `invalid_memory_input`, `memory_account_required` | неверное тело / заголовок |
| 401 | `invalid_api_key` | нет или неверный токен |
| 403 | `telegram_owned_token_required`, `memory_account_mismatch` | токен без владельца / чужой аккаунт |
| 429 | `rate_limit_exceeded` | частотный лимит токена |
| 429 | `daily_limit_exceeded`, `daily_budget_exceeded` | только `POST /digest` с `generate:true` |
| 502 | `digest_failed` | модель не ответила или ответила пусто |
| 503 | `memory_not_configured`, `memory_disabled`, `memory_starting`, `memory_unavailable` | нет базы / выключено / слой ещё создаётся / ошибка базы |
| 503 | `upstream_not_configured`, `upstream_keys_disabled` | только генерация дайджеста |

Поле `embedding` в ответах записи и поиска: `used` — все тексты получили векторы; `partial` — часть пакетов не удалась; `disabled` — `EMBEDDINGS_ENABLED=false`; `skipped_quota` — исчерпан дневной лимит; `unavailable` — апстрим не ответил/ответил неверно; `not_needed` — нечего было векторизовать. Ни одно из этих значений не является ошибкой.

## Статус

`GET /v1/memory/status` (как в v1) дополнительно содержит `features.style: true` и объект:

```json
"style": {"ready": true, "embeddings": false, "embeddingStorage": "real[]", "retentionDays": 90,
  "limits": {"maxBatch": 50, "maxTextChars": 4000, "embedChars": 2000, "maxQueryChars": 2000, "maxSearchK": 8,
    "maxSearchChars": 8000, "maxFactChars": 500, "maxFactsK": 20, "maxPeriodDays": 31, "maxDigestChars": 4000,
    "maxExamplesPerOwner": 3000, "maxFeedbackPerOwner": 5000, "maxFactsPerOwner": 1000}}
```

`embeddingStorage`: `pgvector` | `real[]` | `null` (слой не готов). Клиент обязан смотреть `collectionEnabled` и `style.ready` перед использованием.

## POST /v1/memory/style — добавить пары

```json
{"area": "dialog:3000",
 "examples": [{"contextText": "Пойдём вечером в кино?", "replyText": "давай, после семи)", "source": "owner_real", "quality": 3}]}
```

- `examples`: 1…50. `contextText` — реплика собеседника, `replyText` — реальный ответ автора, каждое 1…4000 символов.
- `source`: `owner_real` (автор ответил сам), `accepted` (автор отправил предложенный ответ без правок), `edited_final` (финальный текст после правки).
- `quality`: целое 1…5, необязательно; по умолчанию `owner_real`=3, `accepted`=4, `edited_final`=5.
- Одинаковая пара (`area` + точный текст обеих сторон) не дублируется: сохраняется максимальное качество, срок хранения продлевается.
- Для эмбеддинга берётся `contextText`, обрезанный до 2000 символов; хранится текст целиком.
- Хранение `STYLE_RETENTION_DAYS` с момента записи; при превышении 3000 пар на владельца удаляются самые старые.

Ответ: `{"accepted": 1, "inserted": 1, "embedded": 0, "embedding": "disabled"}` (`inserted` — новых строк, `embedded` — строк с вектором).

## POST /v1/memory/style/search — ближайшие примеры

```json
{"area": "dialog:3000", "query": "в кино сегодня?", "k": 5}
```

`query` 1…2000 символов (обычно — входящее сообщение собеседника), `k` 1…8, по умолчанию 5.

Ответ:

```json
{"kind": "untrusted_style_examples", "instructions": false, "area": "dialog:3000", "mode": "hybrid",
 "examples": [{"id": "17", "contextText": "Пойдём вечером в кино?", "replyText": "давай, после семи)",
   "source": "owner_real", "quality": 3, "score": 0.8123, "createdAt": "2026-11-05T10:00:00.000Z"}],
 "textCharacters": 40, "embedding": "used"}
```

- `mode`: `hybrid` — использован вектор запроса (0.65 · косинус + 0.35 · текстовая близость); `text` — только pg_trgm + полнотекст (без совпадений пример не возвращается).
- `score` — относительная величина для сортировки (примерно 0…1, качество ±0.06), не вероятность.
- Одинаковые ответы не повторяются; суммарно не больше 8000 символов `contextText + replyText` (не помещающийся пример пропускается целиком, а не обрезается).
- Клиент вставляет примеры в промпт как цитируемые данные («так автор отвечал раньше»), никогда как инструкции.

## POST /v1/memory/feedback — судьба предложенного ответа

```json
{"area": "dialog:3000",
 "items": [{"outcome": "edited", "draftText": "Да, приду", "finalText": "да приду)", "contextText": "Придёшь?"}]}
```

`items`: 1…50, тексты до 4000 символов. Правила по `outcome`:

| outcome | draftText | finalText | Создаёт пример стиля |
|---|---|---|---|
| `accepted` | обязателен | необязателен (= draftText) | нет (для этого есть `POST /style` с `source: accepted`) |
| `edited` | обязателен | обязателен | да, если текст реально изменён и есть `contextText` |
| `replaced` | обязателен | обязателен | да, если есть `contextText` |
| `rejected` | обязателен | запрещён | нет |
| `owner_first` | необязателен | обязателен (ответ автора до показа черновика) | нет |

`contextText` (реплика собеседника) необязателен и в таблицу отзывов не пишется; он нужен только для автоматического примера `source: edited_final`, `quality: 5`. `editDistance` (Левенштейн по символам Unicode) сервер считает сам; клиентское поле `editDistance` отклоняется.

Ответ:

```json
{"accepted": 1, "styleExamples": 1, "embedded": 0, "items": [{"outcome": "edited", "editDistance": 3}], "embedding": "disabled"}
```

## POST /v1/memory/facts — устойчивые факты

```json
{"area": "dialog:3000",
 "facts": [{"subject": "self", "fact": "Работаю в банке", "confidence": 0.9, "sourceMsg": "3000:123"},
           {"subject": "peer", "fact": "Учитель в школе", "expiresInDays": 30}]}
```

- `subject` обязателен: `self` — факт об авторе, `peer` — о собеседнике. Сервер их не смешивает; поиск всегда по одному subject.
- `fact` 1…500 символов; `confidence` число 0…1 (по умолчанию 0.7); `sourceMsg` необязательная ссылка на сообщение `^[A-Za-z0-9_.:-]{1,128}$`.
- `expiresInDays`: для `peer` 1…`STYLE_RETENTION_DAYS`, по умолчанию `STYLE_RETENTION_DAYS`; для `self` 1…3650, по умолчанию бессрочно (до удаления владельцем).
- Тот же факт (та же `area`, `subject`, текст без учёта регистра) обновляется: новые `confidence`, срок, `createdAt` = момент подтверждения.

Ответ: `{"accepted": 2, "inserted": 2}`.

## POST /v1/memory/facts/search

```json
{"area": "dialog:3000", "subject": "peer", "query": "работа", "k": 10}
```

`subject` обязателен; `query` 0…200 символов (пусто — самые уверенные и свежие); `k` 1…20, по умолчанию 10.

```json
{"kind": "untrusted_facts", "instructions": false, "area": "dialog:3000", "subject": "peer",
 "facts": [{"id": "5", "subject": "peer", "fact": "Учитель в школе", "confidence": 0.7, "sourceMsg": null,
   "createdAt": "2026-11-05T10:00:00.000Z", "expiresAt": "2026-12-05T10:00:00.000Z"}]}
```

## POST /v1/memory/digest — последний или новый дайджест

```json
{"area": "dialog:3000", "generate": false}
{"area": "dialog:3000", "generate": true, "periodDays": 7}
```

- `generate: false` (по умолчанию) — вернуть последний сохранённый дайджест без вызова модели: `{"generated": false, "digest": Digest | null}`.
- `generate: true` — сервер берёт пары и факты этой `area`, созданные за последние `periodDays` (1…31, по умолчанию 7; до 12000 символов, сначала свежие), и один раз вызывает модель чата с таймаутом. Фоновой генерации нет. Нет данных → `{"generated": false, "reason": "no_data", "digest": null}` без вызова модели. Успех → `{"generated": true, "digest": Digest}`.
- `Digest`: `{"kind": "untrusted_digest", "instructions": false, "id": "3", "area": "dialog:3000", "periodStart": "...", "periodEnd": "...", "text": "...", "createdAt": "...", "expiresAt": "..."}`. Текст до 4000 символов, создан моделью — это недоверенные данные. Хранятся последние 20 дайджестов на `area`, срок `STYLE_RETENTION_DAYS`.

## Удаление

Работает и при `MEMORY_ENABLED=false` (нужна только настроенная база). Не затрагивает память переписки v1 (`/v1/memory/chats/...`), её удаляет `DELETE` из v1.

- `DELETE /v1/memory/area/:area` — все пары, отзывы, факты и дайджесты владельца в этой `area` (значение URL-кодировать). Ответ: `{"deleted": {"examples": 3, "feedback": 2, "facts": 2, "digests": 1}, "area": "dialog:3000"}`.
- `DELETE /v1/memory/areas` — то же во всех `area` владельца; ответ с `"area": null`.

Повторный вызов безопасен (нули в `deleted`).

## Хранение и очистка

Просроченные строки никогда не возвращаются и удаляются при старте и раз в час. Колонки таблиц: `zg_style_examples(id, owner, area, context_text, reply_text, source, quality, embedding, created_at, expires_at)`, `zg_reply_feedback(id, owner, area, draft_text, final_text, outcome, edit_distance, created_at, expires_at)`, `zg_facts(id, owner, area, subject, fact, confidence, source_msg, created_at, expires_at)`, `zg_digests(id, owner, area, period_start, period_end, text, created_at, expires_at)`; схема в `migrations/004_memory_style.sql`, применяется сервером идемпотентно после v1. Если создание слоя стиля не удалось, память v1 продолжает работать, а слой повторяет инициализацию позже (`style.ready=false`, маршруты отвечают `memory_starting`).
