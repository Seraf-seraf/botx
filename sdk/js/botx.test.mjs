import assert from 'node:assert/strict';
import {createHmac, webcrypto} from 'node:crypto';
import {test} from 'node:test';
import {BotxError, bc, createBotx, verifyPaymentWebhook} from './botx.mjs';

const apiKey = 'test-secret';
const root = 'https://botx.charm-by-sylora.ru/api/bot/v1';
const invoice = {
  id: '1', providerBotId: '7', payer: {kind: 'user', id: '2'},
  amountMinor: '10000', purpose: 'Занятие', status: 'open',
  expiresAt: '2027-01-02T03:04:05Z',
};
const order = {
  requestId: 'lesson_42', payer: {telegramId: 300},
  amountMinor: invoice.amountMinor, purpose: invoice.purpose, expiresAt: invoice.expiresAt,
};
const creation = {
  kind: 'payment_create', status: 'confirmed', requestId: order.requestId, payment: invoice,
};
const paid = {...invoice, status: 'paid', operationId: '3', eventId: '2'};
const charge = {
  requestId: 'club_42', userTelegramId: 300, recipient: {botId: 7},
  amountMinor: '30000', expectedRate: '0.5',
};
const receipt = {
  requestId: charge.requestId, status: 'confirmed', kind: 'transfer', operationId: '12',
  quote: {
    amountMinor: charge.amountMinor, rate: '0.5', feeMinor: '150', totalMinor: '30150',
    sender: {kind: 'user', id: '2'}, recipient: {kind: 'bot', id: '7'},
  },
};
const outgoing = {
  ...receipt,
  quote: {...receipt.quote, sender: receipt.quote.recipient, recipient: receipt.quote.sender},
};

function mock(...responses) {
  const calls = [];
  const botx = createBotx({
    apiKey,
    async fetch(url, init) {
      calls.push({
        url: String(url), method: init.method, redirect: init.redirect,
        headers: new Headers(init.headers), body: init.body && JSON.parse(init.body),
      });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response instanceof Response ? response : Response.json(response);
    },
  });
  return {botx, calls};
}

test('создание и восстановление счёта не означают, что игрок заплатил', async () => {
  const {botx, calls} = mock(creation, creation, paid);
  const created = await botx.createInvoice(order);
  assert.deepEqual(created, invoice);
  assert.equal((await botx.getRequest(order.requestId)).payment.status, 'open');
  assert.deepEqual(await botx.getInvoice(created), paid);
  assert.deepEqual(calls.map(c => [c.method, c.url]), [
    ['POST', root + '/payment-requests'],
    ['GET', root + '/requests/lesson_42'],
    ['GET', root + '/payment-requests/1'],
  ]);
  assert.deepEqual(calls[0].body, {...order, payer: {kind: 'user', telegramId: '300'}});
  assert.equal(calls[0].headers.get('content-type'), 'application/json');
  for (const call of calls) {
    assert.equal(call.headers.get('authorization'), 'Bearer ' + apiKey);
    assert.equal(call.redirect, 'error');
  }
});

test('нельзя выдать услугу по чужому или неполному чеку', async () => {
  for (const change of [
    {id: '2'}, {providerBotId: '8'}, {amountMinor: '1'}, {payer: {kind: 'user', id: '9'}},
    {payer: {kind: 'bot', id: '2'}}, {operationId: ''}, {eventId: undefined}, {status: 'unknown'},
  ]) {
    const {botx} = mock({...paid, ...change});
    await assert.rejects(botx.getInvoice(invoice), {code: 'invalid_response'});
  }
});

test('перевод бота, списание у игрока и награда имеют разные команды', async () => {
  const {botx, calls} = mock(receipt, {...outgoing, requestId: 'send'},
      {...outgoing, requestId: 'gift', kind: 'reward'});
  const amountMinor = bc('300');
  const expectedRate = '0.5';
  const recipient = {telegramId: 300n};
  assert.deepEqual(await botx.debit(charge), receipt);
  await botx.transfer({requestId: 'send', recipient, amountMinor, expectedRate, message: 'Приз'});
  await botx.reward({
    requestId: 'gift', recipientTelegramId: 300, amountMinor, expectedRate, reason: 'Бонус',
  });
  assert.deepEqual(calls.map(c => c.url), [
    root + '/transfers', root + '/transfers', root + '/rewards',
  ]);
  assert.deepEqual(calls.map(c => c.body), [
    {...charge, userTelegramId: '300', recipient: {kind: 'bot', id: '7'}},
    {requestId: 'send', recipient: {kind: 'user', telegramId: '300'},
      amountMinor, expectedRate, message: 'Приз'},
    {requestId: 'gift', recipientTelegramId: '300', amountMinor, expectedRate,
      reason: 'Бонус', confirmed: true},
  ]);
});

test('ошибка источника не может привести к списанию у бота', async () => {
  const {botx, calls} = mock();
  const {userTelegramId, ...own} = charge;
  for (const id of [null, undefined, 0, '03', -1, 1.1, 2 ** 53, '9223372036854775808']) {
    await assert.rejects(botx.debit({...charge, userTelegramId: id}), TypeError);
  }
  await assert.rejects(botx.debit(own), TypeError);
  for (const extra of [
    {userTelegramId}, {userId: 1}, {expectedRevision: 1}, {recipient: {kind: 'user', id: 2}},
    {recipient: {botId: 7, telegramId: 300}}, {amountMinor: 0}, {expectedRate: undefined},
    {requestId: ' '}, {requestId: 'x'.repeat(129)},
  ]) {
    await assert.rejects(botx.transfer({...own, ...extra}), TypeError);
  }
  assert.equal(calls.length, 0);
});

test('суммы в BC преобразуются в сотые без округления', () => {
  assert.equal(bc('0.01'), '1');
  assert.equal(bc('0.1'), '10');
  assert.equal(bc('100'), '10000');
  assert.equal(bc('92233720368547758.07'), '9223372036854775807');
  for (const value of ['0', '1.001', '1e3', '-1', '92233720368547758.08', 0.1]) {
    assert.throws(() => bc(value), TypeError);
  }
});

test('котировки, пагинация и история используют точные адреса Bot API', async () => {
  const market = {marketId: '23', ticker: 'TST'};
  const wallet = {botId: '7', availableMinor: '10000', lockedMinor: '0'};
  const operation = {operationId: '45', amountMinor: '-100'};
  const {botx, calls} = mock(
      {reward: '0'}, wallet, {items: [market]}, market, {items: [operation]}, operation);
  assert.equal((await botx.getRates()).reward, '0');
  assert.deepEqual(await botx.getWallet(), wallet);
  const search = 'Клуб & доставка';
  assert.deepEqual((await botx.listMarkets({search, cursor: '500:23'})).items, [market]);
  assert.deepEqual(await botx.getMarket(23), market);
  const query = {kind: 'transfer', direction: 'outgoing', cursor: '51'};
  assert.deepEqual((await botx.listOperations(query)).items, [operation]);
  assert.deepEqual(await botx.getOperation('45'), operation);
  assert.deepEqual(calls.map(c => c.url.split('?')[0].slice(root.length)),
      ['/rates', '/wallet', '/markets', '/markets/23', '/operations', '/operations/45']);
  assert.deepEqual(Object.fromEntries(new URL(calls[2].url).searchParams),
      {search, cursor: '500:23'});
  assert.deepEqual(Object.fromEntries(new URL(calls[4].url).searchParams), query);
  await assert.rejects(botx.getRequest('../wallet'), TypeError);
  await assert.rejects(botx.getInvoice('1?token=x'), TypeError);
  assert.equal(calls.length, 6);
});

test('потеря ответа не создаёт вторую команду, повтор сохраняет ключ и тело', async () => {
  const {botx, calls} = mock(new Error(apiKey), receipt, receipt);
  await assert.rejects(botx.debit(charge), error => {
    assert.ok(error instanceof BotxError);
    assert.equal(error.code, 'network_error');
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.requestId, charge.requestId);
    assert.ok(!JSON.stringify(error).includes(apiKey));
    assert.ok(!String(error).includes(apiKey));
    return true;
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(await botx.getRequest(charge.requestId), receipt);
  assert.deepEqual(await botx.debit(charge), receipt);
  assert.deepEqual(calls[0].body, calls[2].body);
  assert.ok(!JSON.stringify(botx).includes(apiKey));
});

test('отказ в POST и тот же отказ при сверке с HTTP 200 обрабатываются одинаково', async () => {
  const rejection = {
    requestId: charge.requestId, kind: 'transfer', status: 'rejected', code: 'permission_denied',
  };
  const {botx} = mock(Response.json(rejection, {status: 422}), rejection);
  const expected = {code: rejection.code, requestId: charge.requestId, outcomeUnknown: false};
  await assert.rejects(botx.debit(charge), {...expected, httpStatus: 422});
  await assert.rejects(botx.getRequest(charge.requestId), {...expected, httpStatus: 200});
});

test('нельзя считать конфликт, неполное тело или чужой результат подтверждением', async () => {
  const {botx, calls} = mock(
      Response.json({code: 'idempotency_conflict'}, {status: 409}),
      Response.json({code: 'unavailable'}, {status: 503}),
      new Response('<html>offline'), {...receipt, requestId: 'other'},
      {...receipt, operationId: undefined}, {...receipt, kind: 'reward'},
      {...receipt, quote: {amountMinor: '1'}},
      Response.json({code: 'forbidden'}, {status: 403}));
  await assert.rejects(botx.debit(charge), {code: 'idempotency_conflict', outcomeUnknown: false});
  await assert.rejects(botx.debit(charge), {code: 'unavailable', outcomeUnknown: true});
  for (let i = 0; i < 5; i++) {
    await assert.rejects(botx.debit(charge), {code: 'invalid_response', outcomeUnknown: true});
  }
  await assert.rejects(botx.getWallet(), {code: 'forbidden', httpStatus: 403});
  assert.equal(calls.length, 8);
});

test('ключ уходит только на настроенный сервер, HTTP разрешён для loopback', async () => {
  for (const origin of ['http://example.org', 'https://x:y@example.org', 'https://example.org/x']) {
    assert.throws(() => createBotx({apiKey, origin}), TypeError);
  }
  assert.throws(() => createBotx({apiKey: ''}), TypeError);
  assert.throws(() => createBotx({apiKey, baseURL: 'http://127.0.0.1:8080'}), TypeError);
  let address;
  const botx = createBotx({
    apiKey, origin: 'http://127.0.0.1:8080/',
    async fetch(url) {
      address = String(url);
      return Response.json({});
    },
  });
  await botx.getRates();
  assert.equal(address, 'http://127.0.0.1:8080/api/bot/v1/rates');
});

test('квитанция должна совпадать с направлением списания и получателем', async () => {
  for (const change of [
    {sender: {kind: 'bot', id: '7'}},
    {recipient: {kind: 'bot', id: '8'}},
    {recipient: {kind: 'user', id: '7'}},
    {feeMinor: undefined},
  ]) {
    const {botx} = mock({...receipt, quote: {...receipt.quote, ...change}});
    await assert.rejects(botx.debit(charge), {code: 'invalid_response', outcomeUnknown: true});
  }
});

test('отмена в полёте прерывает чтение тела, но не доказывает отмену платежа', async () => {
  const controller = new AbortController();
  const botx = createBotx({
    apiKey,
    async fetch(url, {signal}) {
      return {
        status: 200,
        async text() {
          controller.abort();
          signal.throwIfAborted();
          return JSON.stringify(receipt);
        },
      };
    },
  });
  await assert.rejects(botx.debit(charge, {signal: controller.signal}),
      {code: 'aborted', outcomeUnknown: true, requestId: charge.requestId});
});

test('отмена до отправки и таймаут после отправки различимы', async () => {
  let sent = 0;
  const botx = createBotx({
    apiKey, timeoutMs: 20,
    fetch(url, {signal}) {
      sent++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      });
    },
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(botx.debit(charge, {signal: controller.signal}),
      {code: 'aborted', outcomeUnknown: false});
  assert.equal(sent, 0);
  await assert.rejects(botx.debit(charge), {code: 'timeout', outcomeUnknown: true});
  assert.equal(sent, 1);
});

test('webhook проверяется по исходным байтам и номеру события', async () => {
  const secret = Buffer.alloc(32, 12);
  const notice = {
    eventId: '2', paymentId: '1', operationId: '3', status: 'paid', amountMinor: '10000',
  };
  const body = Buffer.from(JSON.stringify(notice));
  function signed(eventId) {
    const timestamp = '1800000000';
    const signature = createHmac('sha256', secret)
        .update(timestamp + '.' + eventId + '.').update(body).digest('hex');
    return {
      secret: secret.toString('base64url'), body, subtle: webcrypto.subtle,
      headers: new Headers({
        'X-Botx-Timestamp': timestamp, 'X-Botx-Event-ID': eventId,
        'X-Botx-Signature': 'sha256=' + signature,
      }),
    };
  }
  assert.deepEqual(await verifyPaymentWebhook(signed('2')), notice);
  for (const params of [
    {...signed('2'), body: Buffer.concat([body, Buffer.from('\n')])},
    signed('3'), {...signed('2'), headers: {}},
    {...signed('2'), secret: Buffer.alloc(32, 13).toString('base64url')},
  ]) {
    await assert.rejects(verifyPaymentWebhook(params), {code: 'invalid_webhook'});
  }
});

const rates = {transfer: '0.5', reward: '0'};
const ownWallet = {botId: '7', availableMinor: '50000', lockedMinor: '0'};
const purchase = {orderId: 'club_42', telegramId: 300, amount: '300'};
const bought = {...receipt, requestId: 'order_club_42'};
const sold = {...outgoing, requestId: 'order_sale_43'};
const prize = {
  ...outgoing, kind: 'reward', requestId: 'order_gift_44',
  quote: {...outgoing.quote, rate: '0', feeMinor: '0', totalMinor: '30000'},
};

test('buy, sell и reward выбирают кошельки и ставки по виду операции', async () => {
  const {botx, calls} = mock(rates, ownWallet, bought, rates, sold, rates, prize);
  assert.deepEqual(await botx.buy({...purchase, message: 'Меч'}), bought);
  assert.deepEqual(await botx.sell({...purchase, orderId: 'sale_43'}), sold);
  assert.deepEqual(await botx.reward({
    ...purchase, orderId: 'gift_44', telegramId: 300n, reason: 'Победа',
  }), prize);
  assert.deepEqual(calls.map(c => c.url.slice(root.length)), [
    '/rates', '/wallet', '/transfers', '/rates', '/transfers', '/rates', '/rewards',
  ]);
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.body), [
    {requestId: bought.requestId, amountMinor: '30000', expectedRate: '0.5',
      recipient: {kind: 'bot', id: '7'}, userTelegramId: '300', message: 'Меч'},
    {requestId: sold.requestId, amountMinor: '30000', expectedRate: '0.5',
      recipient: {kind: 'user', telegramId: '300'}},
    {requestId: prize.requestId, amountMinor: '30000', expectedRate: '0',
      recipientTelegramId: '300', confirmed: true, reason: 'Победа'},
  ]);
});

test('для всех методов orderId задаёт один ключ, параметры фиксируются до запросов', async () => {
  const input = {...purchase, orderId: 'a'.repeat(122), amount: '20.50'};
  const requestId = 'order_' + input.orderId;
  const {botx, calls} = mock(rates, ownWallet, {
    ...bought, requestId,
    quote: {...bought.quote, amountMinor: '2050', feeMinor: '10', totalMinor: '2060'},
  }, rates, {...sold, requestId}, rates, {...prize, requestId});
  const pending = botx.buy(input);
  Object.assign(input, {amount: '99', telegramId: 888, orderId: 'changed'});
  assert.equal((await pending).requestId, requestId);
  assert.equal(calls[2].body.userTelegramId, '300');
  assert.equal(calls[2].body.amountMinor, '2050');
  await botx.sell({...purchase, orderId: 'a'.repeat(122)});
  await botx.reward({...purchase, orderId: 'a'.repeat(122)});
  assert.equal(calls[6].body.reason, 'Награда');
  for (const c of calls.filter(c => c.body)) assert.equal(c.body.requestId, requestId);
});

test('ошибки аргументов и смешение форматов отклоняются до первого запроса', async () => {
  const {botx, calls} = mock();
  for (const method of ['buy', 'sell', 'reward']) {
    for (const change of [
      {orderId: ''}, {orderId: undefined}, {orderId: 'a'.repeat(123)}, {orderId: 'bad/path'},
      {orderId: 1}, {amount: 300}, {amount: '0'}, {amount: '0.123'}, {telegramId: null},
      {telegramId: 0}, {telegramId: 2 ** 53}, {expectedRate: '0'}, {requestId: 'alternate'},
      {recipient: {botId: '8'}}, {userTelegramId: 300}, {amountMinor: '100'},
      {recipientTelegramId: '2'}, method === 'reward' ? {reason: ' '} : {message: 42},
    ]) {
      await assert.rejects(botx[method]({...purchase, ...change}), TypeError);
    }
  }
  assert.equal(calls.length, 0);
});

test('нет ставки или прав на чтение кошелька — нет списания', async () => {
  const denied = Response.json({code: 'forbidden'}, {status: 403});
  const absent = () => Response.json({code: 'not_found'}, {status: 404});
  const {botx, calls} = mock(rates, denied, {}, absent(), {}, absent());
  await assert.rejects(botx.buy(purchase), {code: 'forbidden', requestId: bought.requestId});
  await assert.rejects(botx.sell(purchase), {code: 'rate_unavailable'});
  await assert.rejects(botx.reward(purchase), {code: 'rate_unavailable'});
  assert.ok(calls.every(c => c.method === 'GET'));
});

test('отказ в оплате и смена ставки не запускают повторную выплату', async () => {
  for (const code of ['permission_denied', 'permission_budget', 'insufficient_funds',
    'permission_limit', 'quote_changed']) {
    const {botx, calls} = mock(rates, ownWallet, Response.json({
      kind: 'transfer', status: 'rejected', code, requestId: bought.requestId,
    }, {status: code === 'quote_changed' ? 409 : 422}));
    await assert.rejects(botx.buy(purchase), {code, outcomeUnknown: false});
    assert.equal(calls.length, 3);
    assert.equal(calls[2].body.userTelegramId, '300');
  }
});

test('после обрыва сверяем запись и подтверждаем исходные параметры у сервера', async () => {
  const {botx, calls} = mock(rates, ownWallet, new Error('dropped'), bought, bought);
  assert.deepEqual(await botx.buy(purchase), bought);
  assert.equal(calls[3].url, root + '/requests/' + bought.requestId);
  assert.deepEqual(calls[4].body, calls[2].body);
  assert.equal(calls.length, 5);
});

test('при неизвестном результате повтор откладывается до решения приложения', async () => {
  const truncated = new Response(new ReadableStream({
    start(controller) {
      controller.error(new Error('connection lost during body read'));
    },
  }));
  for (const result of [Response.json({code: 'not_found'}, {status: 404}),
    new Error('offline'), {invalid: true}, truncated]) {
    const {botx, calls} = mock(rates, new Error('dropped'), result);
    await assert.rejects(botx.sell({...purchase, orderId: 'sale_43'}),
        {code: 'network_error', requestId: sold.requestId, outcomeUnknown: true});
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  }
  const rejected = {
    requestId: prize.requestId, status: 'rejected', kind: 'reward', code: 'insufficient_funds',
  };
  const {botx, calls} = mock(rates, new Response('error', {status: 503}), rejected);
  await assert.rejects(botx.reward({...purchase, orderId: 'gift_44'}),
      {code: rejected.code, outcomeUnknown: false, rejected: true});
  assert.equal(calls.length, 3);
});

test('если сверка прервалась, известный платёж нельзя считать отклонённым', async () => {
  for (const reply of [
    Response.json({code: 'forbidden'}, {status: 403}),
    {...sold, operationId: '51'}, new Error('cannot verify'),
  ]) {
    const {botx, calls} = mock(rates, new Error('dropped'), sold, reply);
    await assert.rejects(botx.sell({...purchase, orderId: 'sale_43'}),
        {outcomeUnknown: true, requestId: sold.requestId});
    assert.equal(calls.length, 4);
  }
});

test('старую выплату можно проверить после изменения или отключения ставки', async () => {
  const conflict = Response.json({code: 'idempotency_conflict'}, {status: 409});
  const {botx, calls} = mock({transfer: '1'}, conflict, sold, sold, {}, prize, prize);
  assert.deepEqual(await botx.sell({...purchase, orderId: 'sale_43'}), sold);
  assert.equal(calls[1].body.expectedRate, '1');
  assert.deepEqual(calls[3].body, {...calls[1].body, expectedRate: '0.5'});
  assert.deepEqual(await botx.reward({...purchase, orderId: 'gift_44'}), prize);
  assert.equal(calls[6].body.expectedRate, '0');
});

test('сверка не принимает чужую выплату и проверяет Telegram ID по исходной команде', async () => {
  const conflict = () => Response.json({code: 'idempotency_conflict'}, {status: 409});
  const input = {...purchase, orderId: 'sale_43', telegramId: '999'};
  const {botx, calls} = mock(rates, new Error('dropped'), sold, conflict());
  await assert.rejects(botx.sell(input), {code: 'idempotency_conflict'});
  assert.equal(calls[3].body.recipient.telegramId, '999');
  for (const other of [
    {...bought, requestId: sold.requestId}, {...prize, requestId: sold.requestId},
    {...sold, quote: {...sold.quote, amountMinor: '42'}},
  ]) {
    const client = mock(rates, conflict(), other);
    await assert.rejects(client.botx.sell(input), {code: 'idempotency_conflict'});
    assert.equal(client.calls.length, 3);
  }
});

test('после отмены отправленной команды клиент не выполняет запросы в фоне', async () => {
  const controller = new AbortController();
  const calls = [];
  const botx = createBotx({apiKey, async fetch(url, init) {
    calls.push(url);
    if (init.method === 'GET') return Response.json(rates);
    controller.abort();
    throw new Error('aborted');
  }});
  await assert.rejects(botx.sell(purchase, {signal: controller.signal}),
      {code: 'aborted', outcomeUnknown: true});
  assert.equal(calls.length, 2);
});
