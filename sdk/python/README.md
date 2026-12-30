# Клиент BOTX для Python

Для разовой покупки [выставьте счёт](#счёт-с-подтверждением). Игрок откроет его в Telegram и подтвердит оплату в BOTX. Настраивать лимиты нужно только для [автоматических списаний](#покупка-продажа-и-награда).

[Подключение](#подключение) · [Публикации](#публикации) · [Покупка, продажа и награда](#покупка-продажа-и-награда) · [Повтор заказа](#повтор-заказа) · [Возврат](#возврат-по-чеку) · [Счета](#счёт-с-подтверждением) · [Ошибки](#ошибки)

## Подключение

Установите `botx-client` в окружение бота. Нужен Python 3.10 или новее. Клиент работает с `asyncio`. Библиотеку `aiohttp` установит `pip`.

```bash
python -m pip install botx-client==0.6.0
```

### Ключ бота

1. В [BOTX](https://t.me/botxchange_bot) откройте «Мои боты» и подтвердите управление ботом. Для приёма платежей листинг на бирже не нужен.
2. Откройте «Подключения» → «Создать ключ». Выберите права из таблицы, нажмите «Сохранить доступ» и «Подтвердить».
3. Сохраните ключ на сервере приложения в переменной окружения `BOTX_API_KEY`. BOTX показывает ключ только при выдаче. Не передавайте его в чат и Mini App.

| Действие | Метод | Права ключа |
| --- | --- | --- |
| Счёт с подтверждением | `create_invoice`, `get_invoice` | «Запросы оплаты» (`payments`) |
| Возврат с комиссией | `refund` | «Возвраты» (`refunds`) |
| Покупка у бота | `buy` | «Переводы» и «Своя история» |
| Продажа боту | `sell` | «Переводы» |
| Награда | `reward` | «Награды» |
| Баланс и проводки | `get_wallet`, `list_operations`, `get_operation` | «Своя история» |
| Рынки | `list_markets`, `get_market` | «Котировки» |
| Публикации | `*_publication`, `list_publications` | «Публикации» |

### Проверка доступа

Чтобы проверить доступ без списания BC, сохраните код в `check_botx.py` и выполните `python check_botx.py`.

```python
import asyncio
import os

from botx_client import BotxClient


async def main():
    async with BotxClient(os.environ['BOTX_API_KEY']) as botx:
        print(await botx.get_rates())


if __name__ == '__main__':
    asyncio.run(main())
```

## Публикации

Включите «Публикации» в настройках подключения. Бот сможет читать и редактировать все свои публикации, включая черновики, которые владелец создал вручную в Mini App. Читатели увидят новость после одобрения модератором.

Для `category` используйте `update`, `patchnote`, `announcement`, `incident`, `maintenance` или `integration`. Для отправки нужны непустые заголовок и текст. В публикации `patchnote` также укажите `version`.

```python
async def publish_update(botx):
    content = {
        'category': 'update',
        'title': 'Новые картинки',
        'body': 'Бот теперь может рисовать по просьбе в чате.',
    }
    draft = await botx.create_publication(request_id='news_create_42', content=content)
    current = await botx.get_publication(draft['publication']['publicationId'])
    edited = await botx.update_publication(
        publication_id=current['publicationId'],
        request_id='news_save_42',
        expected_revision=current['revision'],
        content={**current['draft'], 'body': 'Бот рисует по просьбе в чате.'},
    )
    await botx.submit_publication(
        publication_id=edited['publication']['publicationId'],
        request_id='news_submit_42',
        expected_revision=edited['publication']['revision'],
    )
```

`list_publications(cursor=...)` возвращает до 20 записей за страницу. Если получили `stale`, перечитайте публикацию, учтите правки и передайте свежую `revision` с новым идентификатором запроса.

Сохраняйте `request_id` для каждого действия. После тайм-аута или потери ответа вызовите `get_publication_request(request_id)`. `BotxError` с `rejected=True` означает, что BOTX сохранил отказ. При `outcome_unknown=True` сначала восстановите результат по тому же ключу. SDK сам не повторяет запись или отправку.

Ставки указаны в процентах. Например, `{'transfer': '0.5', 'reward': '0'}` означает комиссию 0,5 % за перевод и 0 % за награду. Если поля нет, проверьте права ключа и доступность операции.

## Работа с несколькими заказами

При запуске бота создайте один `BotxClient` и передавайте его в обработчики. Выполняйте обработку событий внутри `async with`. Если вы создали клиент вручную, при остановке бота вызовите `await botx.close()`.

Клиент повторно использует HTTP-соединения. Параметр `max_connections` ограничивает число соединений в пуле, по умолчанию их до 64. Параметр `timeout` задаёт время ожидания одного запроса в секундах, по умолчанию 15. Запросы идут на `https://botx.charm-by-sylora.ru`. Для локального сервера укажите `origin='http://127.0.0.1:8090'`.

Пока выполняется `get_rates()` или `get_wallet()`, другие вызовы того же метода и заказы используют общий запрос. Для следующих покупок клиент запоминает только номер бота. Ставки, баланс и чеки заново запрашивает у BOTX. Время в очереди за соединением входит в `timeout`.

## Покупка, продажа и награда

Сохраните заказ в базе до обращения к BOTX. Берите `telegram_id` из `message.from.id` или `callback_query.from.id`, цену — из каталога приложения. Передавайте `amount` строкой в BC, например `'100'` или `'20.50'`.

### Покупка

Перед первым автоматическим списанием через `buy` игрок открывает «Баланс» → «Разрешения ботам» → «Выдать разрешение». Он выбирает вашего бота, задаёт лимиты, отмечает «Разрешить автоматические списания» и подтверждает выбор. После этого игрок оплачивает покупки в вашем боте без перехода в BOTX.

```python
async def buy_sword(botx, telegram_id, order_id):
    return await botx.buy(
        telegram_id=telegram_id,
        amount='100',
        order_id=order_id,
        message='Покупка меча',
    )
```

При комиссии 0,5 % игрок заплатит 100,50 BC, бот получит 100 BC. Разовый лимит проверяется по сумме 100 BC, общий бюджет — по сумме 100,50 BC.

### Продажа

Проверьте, что меч принадлежит игроку, и зарезервируйте его до завершения расчёта. При ставке 0,5 % игрок получит 70 BC, бот заплатит 70,35 BC.

```python
async def sell_sword(botx, telegram_id, order_id):
    return await botx.sell(
        telegram_id=telegram_id,
        amount='70',
        order_id=order_id,
        message='Выкуп меча',
    )
```

### Награда

Бот выдаёт награду из своего кошелька. Для получения BC игроку достаточно один раз войти в BOTX. Если пропустить `reason`, в чеке будет указано «Награда».

```python
async def reward_quest(botx, telegram_id, order_id):
    return await botx.reward(
        telegram_id=telegram_id,
        amount='10',
        order_id=order_id,
        reason='Задание выполнено',
    )
```

### Повтор заказа

После успешной покупки `receipt = await buy_sword(botx, 300, 'purchase_42')` вернёт чек со статусом `confirmed`. Сохраните `receipt['operationId']` и измените инвентарь в одной транзакции. Задайте ограничение уникальности по номеру заказа, чтобы не выдать товар дважды.

Каждой операции нужен отдельный `order_id` длиной от 1 до 122 символов. Допустимы латинские буквы, цифры, `_` и `-`. Клиент добавляет префикс `order_`. Номер `purchase_42` в Python и `orderId: 'purchase_42'` в JavaScript дают одинаковый `requestId` — `order_purchase_42`.

- Если два обработчика одновременно вызовут `buy`, `sell` или `reward` с одинаковыми параметрами заказа, клиент отправит одну команду и вернёт каждому свою копию чека. Отмена одной задачи не прервёт ожидание у другой.
- При повторном нажатии загрузите заказ из базы и передайте те же параметры. В разных процессах повторы проверяет BOTX. Изменение суммы, игрока, направления или текста под занятым номером вызовет `idempotency_conflict`.
- Если ответ потерялся, клиент запрашивает результат по `requestId`. Для найденного платежа он отправляет исходную команду под тем же ключом с прежней ставкой. Так BOTX сверяет Telegram ID, сумму и другие условия.
- Если результат остался неизвестным, сохраните заказ для проверки. Повторите вызов с прежним `order_id` после восстановления связи. Отмена задачи `asyncio` после отправки запроса не отменяет платёж.
- Если `timeout` произошёл в очереди до отправки платёжной команды, `error.outcome_unknown` равно `False`. Повторите вызов с тем же номером заказа.

## Счёт с подтверждением

Допустим, бот генерирует картинки за 250 BC. При комиссии 0,5 % игрок заплатит 251,25 BC, а бот получит 250 BC. Для этого достаточно ключа с правом «Запросы оплаты».

### Подготовка заказа

Возьмите Telegram ID покупателя из `message.from.id` или `callback_query.from.id`. В группе `chat.id` — это номер чата. В примере у игрока есть десять минут на оплату.

```python
from datetime import datetime, timedelta, timezone

from botx_client import bc, invoice_link

order_id = 'image_42'
order = {
    'request_id': order_id + '_invoice_1',
    'payer': {'telegram_id': 300},
    'amount_minor': bc('250'),
    'purpose': 'Генерация картинки № 42',
    'expires_at': (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat(),
}
```

Замените `300` на Telegram ID покупателя. Для каждого нового счёта задайте свой `request_id`. Сохраните `order` до отправки запроса. При повторе возьмите его из базы, чтобы срок оплаты остался прежним.

### Выставление счёта

```python
async def issue_invoice(botx, order):
    invoice = await botx.create_invoice(**order)
    button = {'text': 'Перейти к оплате', 'url': invoice_link(invoice['id'])}
    message = {
        'text': f"Картинка за 250 BC. Счёт № {invoice['id']}",
        'reply_markup': {'inline_keyboard': [[button]]},
    }
    return invoice, message
```

Сохраните `invoice` в заказе. Передайте поля `message` в [sendMessage](https://core.telegram.org/bots/api#sendmessage) вместе с `chat_id` покупателя. Для счёта № 123 кнопка откроет `https://t.me/botxchange_bot?startapp=pay_123`. Если кнопка не сработала, игрок может ввести номер в разделе «Баланс» → «Открыть счёт».

Если вы развернули BOTX у себя, укажите имя бота без `@`, например `invoice_link(invoice['id'], bot_username='ExampleBot')`. У него должна быть настроена [основная Mini App](https://core.telegram.org/bots/webapps#launching-the-main-mini-app).

### Проверка оплаты

Открытый счёт не резервирует деньги. Начинайте генерацию, когда BOTX вернёт `paid`.

Получив [уведомление](#уведомления-об-оплате), найдите заказ по `paymentId`. Если уведомления отключены, проверяйте счёт сами. Передайте в `get_invoice` весь сохранённый `invoice`. Тогда клиент сверит номер счёта, бота, плательщика и цену. Для оплаченного счёта он также проверит итог с комиссией. Если получили `invalid_response`, приостановите выдачу и сверьте счёт с заказом.

```python
async def check_payment(botx, order_id, invoice):
    current = await botx.get_invoice(invoice)
    if current['status'] == 'paid':
        await enqueue_generation_once(order_id, current['operationId'])
    return current['status']
```

`enqueue_generation_once` — функция вашего бота. В одной транзакции сохраните `operationId` и добавьте задание в очередь. Сделайте номер заказа уникальным в таблице заданий. Тогда повторное уведомление не добавит второе задание.

| Статус | Что делать |
| --- | --- |
| `open` | Покажите ту же кнопку оплаты и проверьте счёт позже. |
| `paid` | Деньги уже списаны. Если генерацию можно продолжить, используйте прежнее задание. Повторный вызов `buy` может списать деньги ещё раз. |
| `refunded` | Деньги вернулись игроку. Номер возврата указан в `refundOperationId`. Генерацию не запускайте. |
| `expired`, `canceled` | Прекратите проверку. Если игрок захочет оплатить заказ, создайте новый счёт с новым `request_id`. |

`get_request(request_id)` возвращает результат создания счёта. Даже после оплаты в нём останется `open`. Текущий статус показывает `get_invoice`.

### Возврат по чеку

Если картинку сгенерировать не удалось и повторять попытку вы не будете, остановите задание и верните деньги. В «Подключениях» дайте ключу право «Возвраты» (`refunds`).

Возьмите `operationId` из оплаченного счёта или чека `buy`. Например, за картинку игрок заплатил 251,25 BC. Из кошелька бота вернутся 250 BC, из резерва BOTX — 1,25 BC. Сумму и Telegram ID передавать не нужно.

```python
async def refund_image(botx, payment):
    operation_id = payment['operationId']
    return await botx.refund(
        request_id='refund_' + operation_id,
        operation_id=operation_id,
    )
```

В ответе `originalOperationId` — номер оплаты, `operationId` — номер возврата, `totalMinor` — сколько вернулось игроку в сотых долях BC.

Если ответ потерялся, проверьте `get_request(request_id)` или повторите вызов с тем же `request_id`. Для оплаты № 3 в примере это `refund_3`. Другой номер запроса после успешного возврата даст `already_refunded`.

Повторный `buy` с тем же номером заказа вернёт исходный чек покупки. Чтобы проверить возврат, запросите этот чек через `get_operation` с правом `history`. После возврата в нём появится `refundOperationId`.

При `insufficient_funds` у бота не хватает BC, при `insufficient_reserve` в резерве не хватает денег на комиссию. В обоих случаях игрок пока ничего не получил. После пополнения задайте новый `request_id` для того же чека.

### Уведомления об оплате

В «Подключениях» → «Webhook платежей» укажите публичный HTTPS-адрес и отдельный секрет подписи. Для секрета закодируйте 32 случайных байта в base64url без `=`. В обработчике `aiohttp` передайте исходное тело запроса до разбора JSON.

```python
from botx_client import verify_payment_webhook


async def read_notice(request, secret):
    return verify_payment_webhook(
        secret=secret, headers=request.headers, body=await request.read()
    )
```

При ошибке `invalid_webhook` отклоните уведомление. Сохраните проверенное событие по уникальному `eventId` и ответьте `2xx` в течение пяти секунд. Повторно доставленное событие подтвердите без новой выдачи. По `paymentId` найдите заказ, запросите счёт и сверьте `paid`, сумму и `operationId`.

## Перевод с согласованной комиссией

Если пользователь заранее подтвердил сумму с комиссией, сохраните ставку из `get_rates()` в `expected_rate`. Методы `transfer`, `debit` и `reward` с явным `request_id` принимают сумму в сотых долях BC. Функция `bc('20.50')` вернёт `'2050'`.

```python
async def send_prize(botx, request_id, telegram_id, expected_rate):
    return await botx.transfer(
        request_id=request_id,
        recipient={'telegram_id': telegram_id},
        amount_minor=bc('20.50'),
        expected_rate=expected_rate,
    )
```

- `transfer` платит из кошелька бота. Для перевода другому боту задайте `recipient={'bot_id': 7}` с номером получателя в BOTX.
- `debit` принимает те же параметры и обязательный `user_telegram_id` плательщика. Для подписки используйте один `request_id` на договор и расчётный период. Расписание ведёт ваше приложение.
- Для `reward` с явной ставкой передайте `request_id`, `recipient_telegram_id`, `amount_minor`, `expected_rate` и `reason`. Для награды берите ставку `reward`, для обоих переводов — `transfer`.

При потере ответа команды с явным `request_id` проверяйте через `get_request(request_id)`. Для повтора сохраняйте исходное тело, включая ставку и срок. Оставьте префикс `order_` для заказов.

## Ошибки

При ошибке клиент выдаёт исключение `BotxError`. Если `error.outcome_unknown` равно `True`, проверьте результат до выдачи товара. В `error.request_id` указан ключ команды, в `error.http_status` — статус HTTP или `0`, если сервер не ответил.

| Поле или код | Действие приложения |
| --- | --- |
| `error.rejected` равно `True` | BOTX сохранил отказ. Устраните причину и согласуйте новую попытку с новым номером. При сверке через `get_request` такой отказ возможен при HTTP 200. |
| `idempotency_conflict` | Остановите повтор и сверьте исходные параметры заказа. |
| `rate_unavailable`, `forbidden`, `unauthorized` | Проверьте доступность операции, ключ и его права. |
| `user_not_registered` | Попросите игрока открыть BOTX в Telegram. |
| `permission_denied`, `permission_limit`, `permission_budget` | Проверьте разрешение на списания, разовый лимит и остаток бюджета с комиссией. |
| `insufficient_funds`, `quote_changed` | Проверьте остаток с учётом комиссии или согласуйте новую ставку. |
| `not_found` при проверке команды | Проверьте бота и ключ. Первый запрос ещё может выполняться. |

Ошибки аргументов вызывают `ValueError` или `TypeError` до отправки команды.

## Баланс, история и котировки

`get_wallet()` возвращает `botId`, доступную сумму `availableMinor` и заблокированную сумму `lockedMinor`. Для поиска входящих платежей вызовите `list_operations(kind='payment', direction='incoming')`, для отдельной проводки — `get_operation(operation_id)`.

Для поиска рынка используйте `list_markets(search='TEST')`, для чтения котировки — `get_market(market_id)`. Списки содержат массив `items`. Для следующей страницы передайте `nextCursor` в параметр `cursor` с теми же фильтрами.

[Справочник Bot API](https://github.com/Seraf-seraf/botx/blob/main/docs/bot-api.md) · [Сообщить об ошибке](https://github.com/Seraf-seraf/botx/issues) · [Лицензия PolyForm Strict 1.0.0](https://github.com/Seraf-seraf/botx/blob/main/sdk/python/LICENSE)
