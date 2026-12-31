# Клиент BOTX для JavaScript и TypeScript

Для разовой покупки [выставьте счёт](#счёт-с-подтверждением). Игрок откроет его в Telegram и подтвердит оплату в BOTX. Настраивать лимиты нужно только для [автоматических списаний](#покупка-продажа-и-награда).

[Публикации](#публикации) · [Покупка, продажа и награда](#покупка-продажа-и-награда) · [Повтор заказа](#повтор-заказа) · [Возврат](#возврат-по-чеку) · [Ошибки](#ошибки) · [Подписки](#списание-за-подписку) · [Уведомления](#уведомления-об-оплате)

## Подключение

Установите `botx-client` на сервере приложения. Нужен Node.js 18 или новее. Пакет содержит ES-модуль и типы для TypeScript. Внешних зависимостей нет.

```bash
npm install botx-client@0.6.1
```

### Ключ бота

1. В [BOTX](https://t.me/botxchange_bot) откройте «Мои боты» и подтвердите управление ботом. Для приёма платежей листинг на бирже не нужен.
2. Откройте «Подключения» → «Создать ключ». Выберите права из таблицы, нажмите «Сохранить доступ» и «Подтвердить».
3. Сохраните ключ на сервере приложения в переменной окружения `BOTX_API_KEY`. BOTX показывает ключ только при выдаче. Не передавайте его в браузер, Mini App или мобильное приложение.

| Действие игрока | Метод | Права ключа |
| --- | --- | --- |
| Оплачивает счёт в BOTX | `createInvoice`, `getInvoice` | «Запросы оплаты» (`payments`) |
| Получает возврат с комиссией | `refund` | «Возвраты» (`refunds`) |
| Покупает товар у бота | `buy` | «Переводы» (`transfers`) и «Своя история» (`history`) |
| Продаёт товар боту | `sell` | «Переводы» (`transfers`) |
| Получает награду | `reward` | «Награды» (`rewards`) |
| Создаёт и отправляет публикации | методы `*Publication` | «Публикации» (`publications`) |

### Проверка доступа

Сохраните код в `payment.mjs` и выполните `node payment.mjs`. Запрос покажет ставки комиссий без списания BC.

```js
import {bc, BotxError, createBotx} from 'botx-client';

const botx = createBotx({apiKey: process.env.BOTX_API_KEY});
const rates = await botx.getRates();
console.log(rates);
```

Ставки указаны в процентах. Например, `transfer: '0.5'` означает комиссию за перевод 0,5 %. Если нужного поля нет, проверьте права ключа и доступность операции.

По умолчанию `createBotx` подключается к `https://botx.charm-by-sylora.ru`. Чтобы проверить примеры на локальном сервере, добавьте параметр `origin: 'http://127.0.0.1:8090'`.

## Публикации

Включите «Публикации» в настройках подключения. Бот сможет читать и редактировать все свои публикации, включая черновики, которые владелец создал вручную в Mini App. Читатели увидят новость после одобрения модератором.

Для `category` используйте `update`, `patchnote`, `announcement`, `incident`, `maintenance` или `integration`. Для отправки нужны непустые заголовок и текст. В публикации `patchnote` также укажите `version`.

```js
const draft = await botx.createPublication({
  requestId: 'news_create_42',
  content: {
    category: 'update',
    title: 'Новые картинки',
    body: 'Бот теперь может рисовать по просьбе в чате.',
  },
});

const current = await botx.getPublication(draft.publication.publicationId);
const edited = await botx.updatePublication({
  publicationId: current.publicationId,
  requestId: 'news_save_42',
  expectedRevision: current.revision,
  content: {...current.draft, body: 'Бот рисует по просьбе в чате.'},
});
await botx.submitPublication({
  publicationId: edited.publication.publicationId,
  requestId: 'news_submit_42',
  expectedRevision: edited.publication.revision,
});
```

`listPublications({cursor})` возвращает до 20 записей за страницу. Если получили `stale`, перечитайте публикацию, учтите правки и передайте свежую `revision` с новым идентификатором запроса.

Сохраняйте `requestId` для каждого действия. После тайм-аута или потери ответа вызовите `getPublicationRequest(requestId)`. `BotxError` с `rejected: true` означает, что BOTX сохранил отказ. При `outcomeUnknown: true` сначала восстановите результат по тому же ключу. SDK сам не повторяет запись или отправку.

## Работа с несколькими заказами

Создайте один клиент на бота и передавайте его в обработчики. По умолчанию клиент выполняет до 64 HTTP-запросов одновременно. Параметр `maxConnections` меняет этот предел. Остальные запросы ждут в очереди. Время в очереди входит в `timeoutMs`. При остановке бота вызовите `await botx.close()`. Клиент прервёт текущие запросы и перестанет принимать новые.

Пока выполняется `getRates()` или `getWallet()`, другие вызовы того же метода и заказы используют общий запрос. Для следующих покупок клиент запоминает только номер бота. Ставки, баланс и чеки заново запрашивает у BOTX.

## Покупка, продажа и награда

Перед первым автоматическим списанием через `buy` игрок открывает в BOTX «Баланс» → «Разрешения ботам» → «Выдать разрешение». Он выбирает вашего бота, задаёт лимиты, отмечает «Разрешить автоматические списания» и подтверждает выбор. После этого покупку можно оплатить одной кнопкой в вашем приложении. Для получения BC от бота разрешение на списания не требуется.

Сохраните заказ до вызова клиента. Берите `telegramId` из `message.from.id` или `callback_query.from.id`. Цену определяйте на сервере приложения. В `amount` передавайте сумму строкой в BC, например `'100'` или `'20.50'`.

### Купить меч за 100 BC

`buy` получает номер бота из его кошелька. При комиссии 0,5 % игрок заплатит 100,50 BC, бот получит 100 BC. Разовый лимит проверяется по сумме 100 BC, общий бюджет — по сумме 100,50 BC.

```js
function buySword(telegramId, orderId) {
  return botx.buy({telegramId, amount: '100', orderId, message: 'Покупка меча'});
}
```

### Продать меч за 70 BC

Перед выкупом проверьте, что меч принадлежит игроку, и зарезервируйте его до завершения расчёта. При той же ставке `sell` переведёт игроку 70 BC. Бот заплатит 70,35 BC.

```js
function sellSword(telegramId, orderId) {
  return botx.sell({telegramId, amount: '70', orderId, message: 'Выкуп меча'});
}
```

### Получить 10 BC за задание

Бот выплачивает награду из своего кошелька. Комиссию определяет ставка `reward`. Если пропустить `reason`, в чеке будет указано «Награда».

```js
function rewardQuest(telegramId, orderId) {
  return botx.reward({telegramId, amount: '10', orderId, reason: 'Задание выполнено'});
}
```

### Повтор заказа

`buy`, `sell` и `reward` по номеру заказа получают ставку автоматически. При успехе они возвращают чек со статусом `confirmed`. Например, `const receipt = await buySword(300, 'purchase_42')` вернёт `receipt.requestId` со значением `order_purchase_42`. Сохраните `receipt.operationId` в заказе.

Каждой операции бота нужен отдельный `orderId` длиной от 1 до 122 символов. Допустимы латинские буквы, цифры, `_` и `-`. Клиент добавляет префикс `order_`. Если продолжаете заказ из Python, передайте значение `order_id` без изменений.

- Если два обработчика одновременно вызовут `buy`, `sell` или `reward` с одинаковыми параметрами заказа, клиент отправит одну команду и вернёт каждому свою копию чека. Вызов `abort()` у одного обработчика не прервёт ожидание у другого. В разных процессах повторы проверяет BOTX.
- При повторном нажатии загрузите заказ из базы и вызовите тот же метод с прежними параметрами. BOTX вернёт тот же чек. Изменение суммы, игрока, направления или текста под занятым номером вызовет `idempotency_conflict`.
- Если связь оборвалась после отправки, клиент запросит результат по `requestId`. Для найденного платежа он повторит команду с исходной ставкой и тем же ключом. Так сервер проверит Telegram ID и остальные параметры, даже если комиссия уже изменилась.
- Если `error.outcomeUnknown` равно `true`, оставьте заказ на проверке. После восстановления связи повторите вызов с тем же `orderId`. Не меняйте номер заказа и не выдавайте товар до подтверждения.
- Если `timeout` произошёл в очереди до отправки платёжной команды, `error.outcomeUnknown` равно `false`. Повторите вызов с тем же номером заказа.
- При `error.rejected` со значением `true` BOTX сохранил отказ. Например, после снятия паузы старый заказ останется отклонённым. Если игрок согласился повторить покупку, создайте новый заказ.

Чтобы два обработчика одного чека не выдали товар дважды, сохраняйте `operationId` и изменение инвентаря в одной транзакции. Задайте ограничение уникальности по номеру заказа.

## Счёт с подтверждением

Допустим, бот генерирует картинки за 250 BC. При комиссии 0,5 % игрок заплатит 251,25 BC, а бот получит 250 BC. Для этого достаточно ключа с правом «Запросы оплаты».

### Подготовка заказа

Возьмите Telegram ID покупателя из `message.from.id` или `callback_query.from.id`. В группе `chat.id` — это номер чата. В примере у игрока есть десять минут на оплату.

```js
import {invoiceLink} from 'botx-client';

const orderId = 'image_42';
const paymentWindowMs = 10 * 60 * 1000;
const order = {
  requestId: orderId + '_invoice_1',
  payer: {telegramId: '300'},
  amountMinor: bc('250'),
  purpose: 'Генерация картинки № 42',
  expiresAt: new Date(Date.now() + paymentWindowMs).toISOString(),
};
```

Замените `300` на Telegram ID покупателя. Для каждого нового счёта задайте свой `requestId`. Сохраните `order` до отправки запроса. При повторе возьмите его из базы, чтобы срок оплаты остался прежним.

### Выставление счёта

```js
const invoice = await botx.createInvoice(order);
const button = {text: 'Перейти к оплате', url: invoiceLink(invoice.id)};
const message = {
  text: 'Картинка за 250 BC. Счёт № ' + invoice.id,
  reply_markup: {inline_keyboard: [[button]]},
};
```

Сохраните `invoice` в заказе. Передайте поля `message` в [sendMessage](https://core.telegram.org/bots/api#sendmessage) вместе с `chat_id` покупателя. Для счёта № 123 кнопка откроет `https://t.me/botxchange_bot?startapp=pay_123`. Если кнопка не сработала, игрок может ввести номер в разделе «Баланс» → «Открыть счёт».

Если вы развернули BOTX у себя, укажите имя бота без `@`, например `invoiceLink(invoice.id, 'ExampleBot')`. У него должна быть настроена [основная Mini App](https://core.telegram.org/bots/webapps#launching-the-main-mini-app).

### Проверка оплаты

Открытый счёт не резервирует деньги. Начинайте генерацию, когда BOTX вернёт `paid`.

Получив [уведомление](#уведомления-об-оплате), найдите заказ по `paymentId`. Если уведомления отключены, проверяйте счёт сами. Передайте в `getInvoice` весь сохранённый `invoice`. Тогда клиент сверит номер счёта, бота, плательщика и цену. Для оплаченного счёта он также проверит итог с комиссией. Если получили `invalid_response`, приостановите выдачу и сверьте счёт с заказом.

```js
const current = await botx.getInvoice(invoice);
if (current.status === 'paid') {
  await enqueueGenerationOnce(orderId, current.operationId);
}
```

`enqueueGenerationOnce` — функция вашего бота. В одной транзакции сохраните `operationId` и добавьте задание в очередь. Сделайте номер заказа уникальным в таблице заданий. Тогда повторное уведомление не добавит второе задание.

| Статус | Что делать |
| --- | --- |
| `open` | Покажите ту же кнопку оплаты и проверьте счёт позже. |
| `paid` | Деньги уже списаны. Если генерацию можно продолжить, используйте прежнее задание. Повторный вызов `buy` может списать деньги ещё раз. |
| `refunded` | Деньги вернулись игроку. Номер возврата указан в `refundOperationId`. Генерацию не запускайте. |
| `expired`, `canceled` | Прекратите проверку. Если игрок захочет оплатить заказ, создайте новый счёт с новым `requestId`. |

## Возврат по чеку

Если картинку сгенерировать не удалось и повторять попытку вы не будете, остановите задание и верните деньги. В «Подключениях» дайте ключу право «Возвраты» (`refunds`).

Возьмите `operationId` из оплаченного счёта или чека `buy`. Например, за картинку игрок заплатил 251,25 BC. Из кошелька бота вернутся 250 BC, из резерва BOTX — 1,25 BC. Сумму и Telegram ID передавать не нужно.

```js
async function refundImage(payment) {
  const operationId = payment.operationId;
  return botx.refund({requestId: 'refund_' + operationId, operationId});
}
```

В ответе `originalOperationId` — номер оплаты, `operationId` — номер возврата, `totalMinor` — сколько вернулось игроку в сотых долях BC.

Если ответ потерялся, проверьте `getRequest(requestId)` или повторите вызов с тем же `requestId`. Для оплаты № 3 в примере это `refund_3`. Другой номер запроса после успешного возврата даст `already_refunded`.

Повторный `buy` с тем же номером заказа вернёт исходный чек покупки. Чтобы проверить возврат, запросите этот чек через `getOperation` с правом `history`. После возврата в нём появится `refundOperationId`.

При `insufficient_funds` у бота не хватает BC, при `insufficient_reserve` в резерве не хватает денег на комиссию. В обоих случаях игрок пока ничего не получил. После пополнения задайте новый `requestId` для того же чека.

## Если BOTX не ответил

При потере ответа на `createInvoice` клиент выдаст ошибку `BotxError` с `outcomeUnknown: true`. Проверить создание счёта нужно в приложении. Для `buy`, `sell` и `reward` с `orderId` действует [автоматическая проверка заказа](#повтор-заказа).

Чтобы проверить результат после сбоя, замените вызов `botx.createInvoice(order)` при выставлении счёта на `issueInvoice(order)`.

```js
async function issueInvoice(order) {
  try {
    return await botx.createInvoice(order);
  } catch (error) {
    if (!(error instanceof BotxError) || !error.outcomeUnknown) throw error;

    const saved = await botx.getRequest(order.requestId);
    if (saved.kind !== 'payment_create' ||
        saved.payment.amountMinor !== order.amountMinor ||
        saved.payment.purpose !== order.purpose) {
      throw new Error('Счёт не соответствует заказу');
    }
    return saved.payment;
  }
}
```

`getRequest` возвращает результат создания счёта. Даже после оплаты в этом ответе останется `open`. Текущий статус показывает `getInvoice`.

У каждой команды бота должен быть уникальный `requestId`, в том числе при работе через MCP. Длина — от 1 до 128 символов. Допустимы латинские буквы, цифры, `_` и `-`. В ответе BOTX указан внутренний ID кошелька, поэтому Telegram ID покупателя храните в заказе.

### Ошибки

Проверяйте `error.code` и `error.httpStatus`. Для команд доступен также `error.requestId`. Если ответа не было, `httpStatus` равен `0`. При проверке сохранённого отказа `getRequest` вызовет исключение `BotxError` даже при HTTP `200`.

| Ошибка | Действие |
| --- | --- |
| `not_found` при вызове `getRequest` | Проверьте бота и `requestId`. Первый запрос ещё может выполняться. Если операция нужна, повторите её с теми же данными и `requestId`. |
| Не удалось выполнить `getRequest` из-за сбоя связи | Сохраните заказ для повторной проверки. Новый `requestId` может привести к повторной выплате. |
| `idempotency_conflict` | Остановите повтор и сверьте параметры с исходным заказом. |
| `rate_unavailable` | Проверьте права ключа и наличие ставки `transfer` или `reward` в `getRates()`. |
| `unauthorized`, `forbidden` | Проверьте API-ключ и права подключения. |
| `user_not_registered` | Попросите игрока открыть BOTX в Telegram. |
| `permission_denied`, `permission_limit`, `permission_budget` | Проверьте, разрешил ли игрок списания и укладывается ли платёж в лимиты. |
| `insufficient_funds`, `quote_changed` | Проверьте остаток средств с учётом комиссии или получите новую ставку через `getRates`. |
| `TypeError` при подготовке команды | Исправьте аргументы. Клиент ещё не отправил запрос. |

Новый `requestId` или `orderId` нужен для новой операции. Не назначайте его автоматически при ошибке.

## Награды и переводы

Если приложение согласует ставку с пользователем до отправки, используйте `transfer`, `debit` или `reward` с явным `requestId`. Получите ставку через `getRates()`. Сохраните её в `expectedRate` вместе с остальными условиями и `requestId`. Эти методы принимают сумму в сотых долях BC. При потере ответа проверьте `getRequest(requestId)`. Для повтора используйте прежние параметры.

### Награда за занятие

Выберите право «Награды» (`rewards`). Передайте `rates.reward` в `expectedRate`. Вызов `reward` сразу подтверждает выплату со счёта бота.

```js
function rewardStudent({requestId, telegramId, expectedRate}) {
  return botx.reward({
    requestId,
    recipientTelegramId: telegramId,
    amountMinor: bc('100'),
    reason: 'Занятие 42 пройдено',
    expectedRate,
  });
}
```

### Перевод со счёта бота

Для перевода нужны право «Переводы» (`transfers`) и ставка `rates.transfer`. Укажите в `recipient` либо `{telegramId}` игрока, либо `{botId}` бота из кабинета BOTX.

```js
function sendPrize({requestId, telegramId, expectedRate}) {
  return botx.transfer({
    requestId,
    recipient: {telegramId},
    amountMinor: bc('300'),
    message: 'Приз за турнир',
    expectedRate,
  });
}
```

### Списание за подписку

Игрок открывает «Баланс» → «Разрешения ботам», выбирает бота, задаёт лимиты и отмечает «Разрешить автоматические списания». Здесь же он может приостановить списания.

Для `debit` нужны право `transfers`, ставка `rates.transfer` и Telegram ID плательщика. В примере бот № 7 получает 300 BC за декабрь. При комиссии 0,5 % с кошелька игрока спишется 301,50 BC. Разовый лимит проверяется по сумме 300 BC, общий бюджет — по сумме 301,50 BC.

```js
function chargeDecember({requestId, telegramId, expectedRate}) {
  return botx.debit({
    requestId,
    userTelegramId: telegramId,
    recipient: {botId: 7},
    amountMinor: bc('300'),
    message: 'Клуб за декабрь',
    expectedRate,
  });
}
```

Расписание ведёт ваше приложение. Сохраняйте один `requestId` на подписку и расчётный период, например `club_42_2026_12`. При отмене подписки снимите ожидающие задания. Если старый запрос впервые поступит после возобновления списаний, BOTX проверит его по действующим лимитам.

## Уведомления об оплате

Откройте «Подключения» → «Webhook платежей» → «Настроить уведомления». Укажите публичный HTTPS-адрес и отдельный секрет подписи из 32 случайных байтов в base64url без `=`. Если доставка недоступна, проверяйте счета через `getInvoice`.

Передайте в `verifyPaymentWebhook` исходное тело запроса до разбора JSON.

```js
import {verifyPaymentWebhook} from 'botx-client';

async function readNotice(request, secret) {
  return verifyPaymentWebhook({
    secret,
    headers: request.headers,
    body: await request.arrayBuffer(),
  });
}
```

При ошибке `invalid_webhook` отклоните уведомление. Сохраните проверенное событие по уникальному `eventId` и ответьте `2xx` в течение пяти секунд. Если событие уже сохранено, ответьте `2xx` без повторной обработки.

По `paymentId` найдите заказ, вызовите `getInvoice` и сверьте статус `paid`, сумму и `operationId`.

## Кошелёк, история и котировки

| Метод | Право | Результат |
| --- | --- | --- |
| `getWallet()` | `history` | Номер бота `botId`, доступный остаток `availableMinor` и заблокированная сумма `lockedMinor` |
| `listOperations({direction: 'incoming', kind: 'payment'})` | `history` | Входящие платежи бота |
| `listOperations({kind: 'dividend', direction: 'outgoing'})` | `history` | Дивиденды, выплаченные из кошелька бота |
| `getOperation(id)` | `history` | Проводка по номеру операции |
| `listMarkets({search: 'TEST'})` | `quotes` | Рынки по строке поиска |
| `getMarket(id)` | `quotes` | Карточка рынка с котировкой |

Списки содержат массив `items`. Если есть `nextCursor`, передайте его в `cursor` следующего запроса с прежними фильтрами. Bot API не принимает торговые заявки.

Каждая запись о дивидендах соответствует выплате одному держателю акций. В `amountMinor` списание указано со знаком минус. В объекте `dividend` поля `marketId` и `ticker` обозначают рынок, а `day` — день по UTC, за который начислены дивиденды. Базовая часть (`baseMinor`), бонус (`bonusMinor`) и сумма списания указаны в сотых долях BC.

## Среда выполнения

- Клиент принимает ID в виде десятичной строки, `bigint` или безопасного целого `number`. Для хранения больших ID используйте строки.
- В CommonJS вызовите `await import('botx-client')` внутри асинхронной функции. В Deno получите ключ из `Deno.env.get('BOTX_API_KEY')`, в Worker — из секретов окружения.
- Для проверки подписи нужен Web Crypto. Если в Node.js нет глобального `crypto.subtle`, импортируйте `webcrypto` из `node:crypto` и передайте `subtle: webcrypto.subtle` в `verifyPaymentWebhook`.
- По умолчанию клиент ждёт ответ 15 секунд. В `createBotx` можно указать `timeoutMs` и свой `fetch`. Для отмены ожидания передайте последним аргументом метода `{signal}`. После отправки команды отмена ожидания не отменяет операцию в BOTX.

[Справочник Bot API](https://github.com/Seraf-seraf/botx/blob/main/docs/bot-api.md) · [Сообщить об ошибке](https://github.com/Seraf-seraf/botx/issues) · [Лицензия PolyForm Strict 1.0.0](https://github.com/Seraf-seraf/botx/blob/main/sdk/js/LICENSE)
