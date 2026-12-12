# BOTX

Игровая биржа Telegram-ботов с виртуальной валютой BC. В `frontend/` находится демонстрационное приложение, в `backend/` — сервер на Go. Frontend пока работает с локальными данными.

## Сервер

Нужны Go 1.27.5 или новее и PostgreSQL (проверено на 17.12). Выполняйте команды из `backend/`. Создайте пустую локальную базу и выдайте роли для миграций права создания таблиц в целевой схеме. Для `serve` нужны доступ к схеме, SELECT на `schema_migrations`, SELECT, INSERT и UPDATE на `users`, SELECT, INSERT, UPDATE и DELETE на `auth_sessions`, а также USAGE на последовательность идентификаторов `users`. Одного чтения журнала недостаточно. Для обоих режимов используйте одинаковую базу и схему.

Укажите строку подключения pgx в переменной окружения `BOTX_DATABASE_URL`. Пример для локальной аутентификации через Unix-сокет без пароля в командной строке приведён ниже. Подставьте каталог сокета своего экземпляра. Сервер принимает один документ YAML со строгой проверкой полей. При переходе с TOML создайте локальный YAML по образцу и перенесите настройки HTTP и БД. Передайте его путь через `-config`. Храните секреты в окружении. В `config.example.yaml` задаются адрес, лимит соединений и положительные таймауты в формате Go.

Перед запуском `serve` передайте токен Telegram-бота BOTX в переменной окружения `BOTX_TELEGRAM_BOT_TOKEN` через защищённое окружение процесса. Для `migrate` этот токен не нужен.

```sh
createdb botx_local
export BOTX_DATABASE_URL='host=/var/run/postgresql dbname=botx_local'
go build -o /tmp/botx ./cmd/botx
/tmp/botx migrate -config config.example.yaml
/tmp/botx serve -config config.example.yaml
```

Для запуска из исходников замените `/tmp/botx` в последних двух командах на `go run ./cmd/botx`. SQL встроен в бинарник. `migrate` применяет новые файлы `internal/migrate/sql/NNNN_name.sql` одной транзакцией. Начинайте номер с 0001 и добавляйте версии по порядку. Повторный запуск с теми же файлами сохраняет журнал. При расхождении версий или контрольных сумм проверьте соответствие сборки и базы. Сохраняйте уже применённые файлы и записи журнала.

`serve` проверяет схему до открытия порта. На пустой базе сначала выполните `migrate`. Из второй оболочки проверьте процесс и доступность схемы.

```sh
curl -i http://127.0.0.1:8090/healthz
curl -i http://127.0.0.1:8090/readyz
```

Ожидаются HTTP 200 и статусы `ok` и `ready`. При сбое БД или несовместимой схеме `/readyz` вернёт HTTP 503 и `unavailable`. SIGINT или SIGTERM останавливает сервер с ожиданием активных запросов в пределах `shutdown_timeout`.

### Вход через Telegram Mini App

В `auth.admin_telegram_ids` укажите список положительных числовых Telegram ID. По умолчанию список пуст. Пример секции с условными ID.

```yaml
auth:
  init_data_max_age: 5m
  session_ttl: 24h
  admin_telegram_ids: [123456789, 987654321]
```

Каждый вошедший пользователь получает роль `player` с правами `profile.read.self` и `session.revoke.self`. Совпадение подтверждённого Telegram ID со списком добавляет `admin` с правом `admin.access`. Измените список в серверном YAML и перезапустите сервер. Права пересчитаются при следующем запросе, в том числе для действующих сессий. Учитывайте изменения списка в истории конфигурации окружения. Смена username сохраняет внутренний ID.

| Запрос | Вход | Результат |
| --- | --- | --- |
| `POST /api/v1/auth/telegram` | `Content-Type: application/json` и единственное поле `initData` с исходной строкой `Telegram.WebApp.initData`. Лимит тела 64 КиБ | 200, `accessToken`, `tokenType` со значением `Bearer`, `expiresAt` в UTC и `user` |
| `GET /api/v1/me` | `Authorization: Bearer <токен>` | 200 и объект `user` текущего игрока |
| `DELETE /api/v1/auth/session` | Тот же заголовок Authorization | 204 без тела, включая повторный выход. Другие сессии продолжают работать |

В `user` поля `id` и `telegramId` передаются десятичными строками, `username` может быть null, `roles` содержит массив имён ролей. Клиент хранит токен только в памяти. Используйте HTTPS вне локальной разработки. Не помещайте токены и подписанные данные в URL и журналы.

При неверном формате сервер возвращает 400, при превышении размера 413, при неверном типе содержимого 415. Код 401 означает недействительные данные входа или сессии, 403 — нехватку прав, 409 — повторный обмен подписи, 503 — недоступность хранилища. Ошибки содержат поле `code`. После потери ответа на вход или ошибки `replay` заново откройте Mini App для получения свежих подписанных данных. Выход не позволяет повторно использовать предыдущую подпись. Сервер хранит хеши и при входе удаляет до 100 записей, для которых истекли оба срока.

### Проверки сервера

Для интеграционных тестов нужна отдельная одноразовая БД с правом создания схем. Тесты требуют `BOTX_TEST_DATABASE_URL` и не подставляют прикладную строку подключения. Для `-race` нужен компилятор C. Выполните из `backend/`, заменив путь сокета при необходимости.

```sh
go mod verify
go vet -tags=integration ./...
go test -count=1 ./...
createdb botx_be01_test
export BOTX_TEST_DATABASE_URL='host=/var/run/postgresql dbname=botx_be01_test'
go test -race -tags=integration -count=1 ./...
```

## Локальный запуск frontend

Нужен Node.js 24.

```sh
cd frontend
npm ci
npm run dev
```

Дизайн BOTX в Figma задаёт экраны, состояния и исходную библиотеку значков. [Макет BOTX](https://www.figma.com/design/K9Dwu6tr9j5oOWjiuThWjF?node-id=4-171).

## Демоданные

Котировки обновляются раз в 12 секунд, пока приложение активно. Сделки, портфель, история и ежедневный бонус сохраняются в `localStorage` этого браузера. Контракт источника данных определён в `frontend/src/shared/data/contracts.ts`, локальная реализация находится в `demo-source.ts`, а создаёт её `createAppDataSource.ts` в той же папке.

Для воспроизводимой локальной проверки используйте ссылки `/?scenario=market-loading#/`, `/?scenario=market-error#/`, `/?scenario=market-empty#/` и `/?scenario=market-paused#/`. Приложение добавляет параметр `session`: сценарий хранит данные отдельно в `sessionStorage`, а перезагрузка продолжает ту же сессию. Ссылка без `session` начинает новую. Прежние ссылки `#/?demo=loading` и `#/?demo=error` также поддерживаются.

Торговые сценарии: `/?scenario=buy-repriced#/asset/QST/buy`, `/?scenario=buy-insufficient#/asset/QST/buy`, `/?scenario=trade-unknown#/asset/QST/buy`, `/?scenario=trade-paused#/asset/QST/buy` и `/?scenario=portfolio-empty#/portfolio`. Они изолированы от обычного аккаунта и друг от друга; сохраните полный URL с параметром `session`, чтобы вернуться к прежнему состоянию. Аккаунт версии v1 читается новым источником, а изменения сохраняются в v2. Прежние операции остаются в истории с исходными суммами; комиссия применяется к новым сделкам.

Локальные сценарии оплаты услуги: `/?scenario=payment-open#/payments/study-bot`, `/?scenario=payment-expired#/payments/study-bot` и `/?scenario=payment-unknown#/payments/study-bot`. Данные и результат сохраняются в той же изолированной сессии; обычный прямой маршрут `#/payments/study-bot` использует текущий локальный аккаунт. Эти сценарии работают без платёжного сервера или внешней платёжной системы.

Административные экраны открываются по адресам `#/admin/listings`, `#/admin/listings/study-bot` и `#/admin/fees`. Для проверки состояний используйте `/?scenario=listing-pending#/admin/listings/study-bot`, `/?scenario=listing-approved#/admin/listings`, `/?scenario=listing-rejected#/admin/listings`, `/?scenario=fees-save-error#/admin/fees` и `/?scenario=fees-save-unknown#/admin/fees`. Состояние каждой такой ссылки изолировано в сессии; прямые маршруты без сценария используют обычный локальный аккаунт.

Экраны интеграций доступны по прямым адресам `#/integrations/api` и `#/integrations/mcp`. Изолированные состояния: `/?scenario=api-connected#/integrations/api`, `/?scenario=api-disconnected#/integrations/api`, `/?scenario=mcp-connected#/integrations/mcp` и `/?scenario=mcp-disconnected#/integrations/mcp`. Состояние разрешений и лимита сохраняется в локальном аккаунте или отдельной сессии сценария. Источник создаётся в `frontend/src/shared/data/createAppDataSource.ts` и соответствует интерфейсу `AppDataSource`, что позволяет позднее заменить локальную реализацию. Подключение внешних сервисов здесь не выполняется.

## Проверки и сборка

Из `frontend/` выполните:

```sh
npm run typecheck
npm run lint
npm run test -- --run
npx playwright install chromium
npm run test:e2e
npm run build
```

Playwright проверяет сценарии покупки, продажи, бонуса, клавиатурной навигации, адаптивности и работу Telegram bridge с подменой SDK. Vite собирает статическое приложение в `frontend/dist/`.

## Публикация

Публичная версия 1 работает на Sites. Её статическая сборка получена из коммита `5a2cfe2cd477c5e084f8b32a66f3473c2f29b773`. Для новой версии соберите `frontend/dist/` из `frontend/` и опубликуйте его через Sites. Публикация запускается отдельно от push в GitHub. [Открыть BOTX](https://botx.s-e-r-a-f.chatgpt.site/)

## Настройка Telegram Mini App

1. В [@BotFather](https://t.me/BotFather) выполните `/newbot`. Укажите имя **BOTX** и свободный username, который заканчивается на `bot`. Храните токен приватно. Для frontend он не нужен.
2. Откройте **/mybots → BOTX → Bot Settings → Configure Mini App → Enable Mini App**. Укажите URL `https://botx.s-e-r-a-f.chatgpt.site/`.
3. Выполните `/setmenubutton`, выберите BOTX, укажите тот же HTTPS URL и подпись **Открыть биржу**. Та же настройка есть в **Bot Settings → Menu Button**.
4. В **Edit Bot** добавьте описание и аватар. Откройте Mini App из профиля или меню бота в Telegram на телефоне и компьютере. Проверьте загрузку, кнопку «Назад», поля поиска и количества при открытой клавиатуре, отсутствие перекрытий и обновление котировок примерно через 12 секунд.

Frontend открывается из меню бота. Ответы на `/start` и другие сообщения требуют серверного обработчика. [Документация Telegram Mini Apps](https://core.telegram.org/bots/webapps#launching-the-main-mini-app)

## Лицензия

Авторский исходный код проекта предоставляется по [PolyForm Strict License 1.0.0](LICENSE): разрешены изучение исходников и запуск в личных и иных некоммерческих целях. Лицензия не разрешает изменять код, распространять копии или использовать его коммерчески без отдельного разрешения правообладателя. Шрифт Inter распространяется по [SIL Open Font License 1.1](frontend/src/shared/assets/fonts/LICENSE). Остальные сторонние компоненты и материалы сохраняют собственные условия лицензирования.

## Кошельки и экономика BC

Контракт в [backend/openapi.yaml](backend/openapi.yaml). Примените обычную команду migrate. Для serve используйте отдельную роль без владения таблицами и без права отключения триггеров. Помимо прав BE02 нужны SELECT, INSERT на operations, postings, economy_requests и admin_audit, SELECT, INSERT, UPDATE на wallets, SELECT, UPDATE на economy_settings и USAGE на последовательности wallets, operations и admin_audit. Приложение не изменяет историю. Корректировка создаёт новую операцию.

Добавьте Telegram ID администратора в auth.admin_telegram_ids до запуска. В админке откройте настройки резерва, укажите сумму и причину, проверьте расчёт и подтвердите создание. До этого вход работает, выдача BC недоступна. Последующий выпуск требует отдельно разрешить вид счёта. Разрешение не меняет остаток. Для каждой операции откройте предпросмотр, передайте выданный confirmation вместе с исходными полями, confirmed=true, причиной и новым requestId. Для корректировки положительная сумма зачисляется получателю из резерва, отрицательная возвращается в резерв. Источники и цели проверяются на сервере.

GET /api/v1/admin/economy/settings возвращает revision и values. PATCH принимает expectedRevision, изменения values, необязательный clear со списком снимаемых настроек, reason, confirmed и requestId. Все значения в values являются строками. Суммы startMinor, tradeLimitMinor и поля с окончанием LimitMinor или BudgetMinor выражены в сотых BC. Сумму бюджета переводов или наград и соответствующий период в секундах задавайте и снимайте вместе. Проценты buyRate и sellRate независимы. Ставки будущих операций не применяются до подключения этих операций. При конфликте перечитайте состояние и подтвердите новые условия. При неизвестном результате сначала проверьте GET /api/v1/requests/{requestId}. Повторяйте только неизменённый запрос под исходным ключом.

### Серверный режим Mini App

В frontend/ выполните `VITE_DATA_SOURCE=server npm run build`. Отдавайте dist и /api/v1 с одного HTTPS-источника. Без этого флага сохраняется демонстрационная сборка. Серверный режим открывает баланс, историю и доступные администратору экраны экономики. Для повторного входа откройте Mini App заново с новой подписью Telegram. Сессия живёт в памяти. При сбое связи клиент хранит в sessionStorage только привязанный к аккаунту ключ незавершённой команды.

Первая попытка начисления идёт после входа. Недостаток резерва не мешает администратору подготовить запуск. После пополнения игрок может нажать «Проверить начисление». Новый размер старта действует для ещё не получивших выплату аккаунтов, в том числе созданных до BE03. Кошельки ботов отделены от пользовательских. Привязка бота к реестру, торговля и пользовательские переводы появятся в последующих модулях.

### Сквозная проверка BE03

Проверено с Go 1.27.5, PostgreSQL 17, Node.js 24 и Chromium из Playwright. Нужны Bash, curl и утилиты PostgreSQL в PATH. Из корня репозитория запустите в отдельной оболочке обычного пользователя.

```bash
set -eu
work=$(mktemp -d /tmp/botx-be03.XXXXXXXX)
initdb -D "$work/data" -U botx_test --auth-local=trust --auth-host=reject --no-locale -E UTF8
pg_ctl -D "$work/data" -l "$work/postgres.log" -o "-k $work -c listen_addresses=''" -w start
trap 'pg_ctl -D "$work/data" -m fast -w stop && rm -rf -- "$work"' EXIT
export PGHOST="$work" PGUSER=botx_test PGPORT=5432 PGDATABASE=postgres
createdb botx_be03_test
export BOTX_TEST_DATABASE_URL="host=$work port=5432 dbname=botx_be03_test user=botx_test sslmode=disable"
(cd backend && go vet ./... && go test -count=1 ./... && go test -race -count=1 -tags integration ./... && go build ./...)
(cd frontend && npm ci && npx playwright install chromium && npm run test:e2e:server)
```

Команда test:e2e:server создаёт отдельную БД внутри временного кластера, готовит конфигурацию из образца, запускает Go на 127.0.0.1:18093 и Vite preview на 127.0.0.1:4176. Освободите эти порты перед проверкой. Браузер получает локально подписанные тестовые данные вместо подключения к Telegram. Запросы к серверу выполняются реально. Проверяются потеря ответа после фиксации эмиссии и повторное открытие после перезапуска Go. Для проверки деморежима отдельно запустите npm run test:e2e из frontend/.
