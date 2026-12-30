import assert from 'node:assert/strict';
import {createHmac, webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {BotxError, bc, createBotx, invoiceLink, verifyPaymentWebhook} from './botx.mjs';
import {executeOrder} from './orders.mjs';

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
const paid = {
  ...invoice, status: 'paid', operationId: '3', eventId: '2',
  rate: '0.5', feeMinor: '50', totalMinor: '10050',
};
const refund = {
  requestId: 'refund_42', kind: 'refund', status: 'confirmed',
  originalOperationId: '3', operationId: '4', createdAt: '2027-01-01T10:00:00Z',
  amountMinor: '10000', rate: '0.5', feeMinor: '50', totalMinor: '10050',
};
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
  return mockApi(() => responses.shift());
}

function mockApi(replyFor) {
  const calls = [];
  const botx = createBotx({
    apiKey,
    async fetch(url, init) {
      calls.push({
        url: String(url), method: init.method, redirect: init.redirect,
        headers: new Headers(init.headers), body: init.body && JSON.parse(init.body),
      });
      const response = replyFor(init.method, String(url).slice(root.length));
      if (response instanceof Error) throw response;
      if (typeof response === 'function') return response(init);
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

test('черновик публикации проходит путь создания, редактирования, модерации и восстановления', async () => {
  const content = {category: 'update', title: 'Новый рисунок', body: 'Бот теперь рисует.'};
  const draft = {publicationId: '42', revision: '1', latestRevision: '1', status: 'draft',
    draft: content, updatedAt: '2027-01-01T10:00:00Z'};
  const edited = {...draft, revision: '2', latestRevision: '2',
    draft: {...content, body: 'Бот рисует по просьбе.'}};
  const submitted = {...edited, revision: '3', status: 'in_review'};
  const created = {requestId: 'news_create_42', kind: 'publication_create', status: 'confirmed',
    code: 'ok', createdAt: draft.updatedAt, publication: draft};
  const saved = {requestId: 'news_save_42', kind: 'publication_save', status: 'confirmed',
    code: 'ok', createdAt: edited.updatedAt, publication: edited};
  const sent = {requestId: 'news_submit_42', kind: 'publication_submit', status: 'confirmed',
    code: 'ok', createdAt: submitted.updatedAt, publication: submitted};
  const {botx, calls} = mock(created, {items: [draft], nextCursor: '41'}, draft,
      saved, sent, created);

  assert.deepEqual(await botx.createPublication({requestId: 'news_create_42', content}), created);
  assert.deepEqual(await botx.listPublications({cursor: '43'}), {items: [draft], nextCursor: '41'});
  assert.deepEqual(await botx.getPublication(42), draft);
  assert.deepEqual(await botx.updatePublication({publicationId: 42, requestId: 'news_save_42',
    expectedRevision: 1, content: edited.draft}), saved);
  assert.deepEqual(await botx.submitPublication({publicationId: '42', requestId: 'news_submit_42',
    expectedRevision: '2'}), sent);
  assert.deepEqual(await botx.getPublicationRequest('news_create_42'), created);
  assert.deepEqual(calls.map(({method, url, body}) => [method, url.slice(root.length), body]), [
    ['POST', '/publications', {requestId: 'news_create_42', content}],
    ['GET', '/publications?cursor=43', undefined], ['GET', '/publications/42', undefined],
    ['PATCH', '/publications/42', {requestId: 'news_save_42', expectedRevision: '1',
      content: edited.draft}],
    ['POST', '/publications/42/submit', {requestId: 'news_submit_42', expectedRevision: '2'}],
    ['GET', '/publication-requests/news_create_42', undefined],
  ]);
});

test('ошибка версии публикации и потеря ответа требуют сверки без автоматического повтора', async () => {
  const publication = {publicationId: '42', revision: '1', latestRevision: '1', status: 'draft',
    draft: {category: 'update', title: 'Заголовок', body: 'Текст'},
    updatedAt: '2027-01-01T10:00:00Z'};
  const {botx, calls} = mock(
      Response.json({requestId: 'news_save_42', kind: 'publication_save', status: 'rejected',
        code: 'stale'}, {status: 409}),
      {requestId: 'news_save_42', kind: 'publication_save', status: 'rejected', code: 'stale'},
      new Error('offline'));
  await assert.rejects(botx.updatePublication({publicationId: '42', requestId: 'news_save_42',
    expectedRevision: '1', content: publication.draft}),
  {code: 'stale', rejected: true, outcomeUnknown: false});
  await assert.rejects(botx.getPublicationRequest('news_save_42'),
      {code: 'stale', rejected: true, outcomeUnknown: false});
  await assert.rejects(botx.submitPublication({publicationId: '42', requestId: 'news_submit_42',
    expectedRevision: '1'}), {code: 'network_error', requestId: 'news_submit_42', outcomeUnknown: true});
  assert.equal(calls.length, 3);
  await assert.rejects(botx.createPublication({requestId: 'bad', content: {
    category: 'update', title: '', body: ' ', unexpected: true,
  }}), TypeError);
});

test('клиент отклоняет неполные и расширенные ответы публикаций', async () => {
  const publication = {publicationId: '42', revision: '1', latestRevision: '1', status: 'draft',
    draft: {category: 'update', title: 'Заголовок', body: 'Текст'},
    updatedAt: '2027-01-01T10:00:00Z', ownerId: '9'};
  const {botx} = mock(publication);
  await assert.rejects(botx.getPublication('42'),
      {name: 'BotxError', code: 'invalid_response', outcomeUnknown: false});
});

test('счёт со статусом open, canceled или expired не подтверждает оплату', async () => {
  for (const status of ['open', 'canceled', 'expired']) {
    const {botx, calls} = mock({...invoice, status});
    const current = await botx.getInvoice(invoice);
    assert.equal(current.status, status);
    assert.equal(current.operationId, undefined);
    assert.deepEqual(calls.map(c => [c.method, c.url]), [['GET', root + '/payment-requests/1']]);
  }
});

test('нельзя выдать услугу по чужому или неполному чеку', async () => {
  for (const change of [
    {id: '2'}, {providerBotId: '8'}, {payer: {kind: 'user', id: '9'}},
    {amountMinor: '20000', feeMinor: '100', totalMinor: '20100'},
    {payer: {kind: 'bot', id: '2'}}, {operationId: ''}, {eventId: undefined}, {status: 'unknown'},
  ]) {
    const {botx} = mock({...paid, ...change});
    await assert.rejects(botx.getInvoice(invoice), {code: 'invalid_response'});
  }
});

test('оплаченный счёт требует согласованного итога с комиссией', async () => {
  for (const change of [
    {totalMinor: '10000'}, {feeMinor: undefined}, {rate: undefined}, {status: 'open'},
  ]) {
    const {botx} = mock({...paid, ...change});
    await assert.rejects(botx.getInvoice(invoice), {code: 'invalid_response'});
  }
  const noFee = {...paid, rate: '0', feeMinor: '0', totalMinor: paid.amountMinor};
  const {botx} = mock(noFee);
  assert.deepEqual(await botx.getInvoice(invoice), noFee);
});

test('возврат по чеку включает комиссию и связывает обе операции', async () => {
  const refunded = {...paid, status: 'refunded', refundOperationId: '4'};
  const operation = {kind: 'refund', operationId: '4', originalOperationId: '3'};
  const original = {kind: 'payment', operationId: '3', refundOperationId: '4'};
  const {botx, calls} = mock(refund, refunded, {items: [operation]}, original);
  const result = await botx.refund({requestId: refund.requestId, operationId: 3n});
  assert.deepEqual(result, refund);
  assert.deepEqual(await botx.getInvoice(paid), refunded);
  assert.deepEqual((await botx.listOperations({kind: 'refund'})).items, [operation]);
  assert.deepEqual(await botx.getOperation(result.originalOperationId), original);
  assert.deepEqual(calls.map(c => [c.method, c.url]), [
    ['POST', root + '/refunds'],
    ['GET', root + '/payment-requests/1'],
    ['GET', root + '/operations?kind=refund'],
    ['GET', root + '/operations/3'],
  ]);
  assert.deepEqual(calls[0].body, {requestId: 'refund_42', operationId: '3'});
});

test('после обрыва можно сверить возврат, повторный возврат даёт сохранённый отказ', async () => {
  const rejected = {
    kind: 'refund', requestId: 'second', status: 'rejected', code: 'already_refunded',
    originalOperationId: '3', createdAt: '2027-01-01T10:01:00Z',
  };
  const {botx, calls} = mock(new Error('offline'), refund,
      Response.json(rejected, {status: 409}), rejected);
  const operationId = paid.operationId;
  await assert.rejects(botx.refund({requestId: refund.requestId, operationId}),
      {code: 'network_error', outcomeUnknown: true, requestId: refund.requestId});
  assert.equal(calls.length, 1);
  assert.deepEqual(await botx.getRequest(refund.requestId), refund);
  const expected = {code: 'already_refunded', rejected: true, outcomeUnknown: false};
  await assert.rejects(botx.refund({requestId: 'second', operationId}),
      {...expected, httpStatus: 409});
  await assert.rejects(botx.getRequest('second'), {...expected, httpStatus: 200});
});

test('чужой чек и неверный итог не подтверждают возврат', async () => {
  const {botx} = mock({...refund, originalOperationId: '8'}, {...refund, totalMinor: '10000'},
      {operationId: '4', kind: 'refund'});
  const command = {requestId: refund.requestId, operationId: paid.operationId};
  await assert.rejects(botx.refund(command), {code: 'invalid_response', outcomeUnknown: true});
  await assert.rejects(botx.getRequest(command.requestId), {code: 'invalid_response'});
  await assert.rejects(botx.getOperation('4'), {code: 'invalid_response'});
  for (const change of [
    {status: 'refunded'}, {refundOperationId: '4'},
    {status: 'refunded', refundOperationId: '4', operationId: '8'},
  ]) {
    const {botx} = mock({...paid, ...change});
    await assert.rejects(botx.getInvoice(paid), {code: 'invalid_response'});
  }
});

test('клиент отклоняет неполный счёт при создании, восстановлении и чтении', async () => {
  const {botx, calls} = mock({...creation, payment: null},
      {...creation, payment: {...invoice, amountMinor: '0'}},
      {...creation, payment: paid}, paid, {...paid, payer: {...paid.payer, name: 'Иван'}});
  await assert.rejects(botx.getInvoice({...invoice, payer: {}}), TypeError);
  assert.equal(calls.length, 0);
  await assert.rejects(botx.createInvoice(order), {code: 'invalid_response', outcomeUnknown: true});
  await assert.rejects(botx.getRequest(order.requestId), {code: 'invalid_response'});
  await assert.rejects(botx.createInvoice(order), {code: 'invalid_response', outcomeUnknown: true});
  assert.deepEqual(await botx.getInvoice(invoice.id), paid);
  assert.equal((await botx.getInvoice(invoice)).operationId, paid.operationId);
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
    {recipient: {botId: 7, telegramId: 300}}, {recipient: null},
    {amountMinor: 0}, {expectedRate: undefined},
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
  for (const value of [false, 0.1, '0', '00', '1.', '.4', ' 1', '1.001', '1e3', '-1', '１',
    '92233720368547758.08']) {
    assert.throws(() => bc(value), TypeError);
  }
});

test('ссылка открывает счёт в Telegram у выбранного бота', () => {
  assert.equal(invoiceLink('123'), 'https://t.me/botxchange_bot?startapp=pay_123');
  assert.equal(invoiceLink(123, 'ExampleBot'), 'https://t.me/ExampleBot?startapp=pay_123');
  assert.throws(() => invoiceLink(0), TypeError);
  assert.throws(() => invoiceLink(123, '@ExampleBot'), TypeError);
});

test('котировки, пагинация и история используют точные адреса Bot API', async () => {
  const market = {marketId: '23', ticker: 'TST'};
  const wallet = {botId: '7', availableMinor: '10000', lockedMinor: '0'};
  const operation = {operationId: '45', amountMinor: '-100'};
  const {botx, calls} = mock(
      {reward: '0'}, wallet, {items: [market], nextCursor: '9:3'}, market,
      {items: [operation]}, operation);
  assert.equal((await botx.getRates()).reward, '0');
  assert.deepEqual(await botx.getWallet(), wallet);
  const search = 'Клуб & доставка';
  const page = await botx.listMarkets({search, cursor: '500:23'});
  assert.deepEqual(page.items, [market]);
  assert.equal(page.nextCursor, '9:3');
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
      Response.json({}, {status: 408}),
      new Response('<html>offline'), {...receipt, requestId: 'other'},
      {...receipt, operationId: undefined}, {...receipt, kind: 'reward'},
      {...receipt, quote: {amountMinor: '1'}}, [], {...receipt, status: 'pending'},
      {...receipt, code: 'permission_denied'},
      Response.json({code: 'forbidden'}, {status: 403}));
  await assert.rejects(botx.debit(charge), {code: 'idempotency_conflict', outcomeUnknown: false});
  await assert.rejects(botx.debit(charge), {code: 'unavailable', outcomeUnknown: true});
  await assert.rejects(botx.debit(charge), {code: 'http_error', httpStatus: 408, outcomeUnknown: true});
  for (let i = 0; i < 8; i++) {
    await assert.rejects(botx.debit(charge), {code: 'invalid_response', outcomeUnknown: true});
  }
  await assert.rejects(botx.getWallet(), {code: 'forbidden', httpStatus: 403});
  assert.equal(calls.length, 12);
});

test('ключ уходит только на настроенный сервер, HTTP разрешён для loopback', async () => {
  for (const origin of ['http://example.org', 'https://x:y@example.org', 'https://example.org/x',
    'https://a.test/#x', 'https://a.test?secret=1', 'https://a.test:0', 'https://a.test\n']) {
    assert.throws(() => createBotx({apiKey, origin}), TypeError);
  }
  assert.throws(() => createBotx({apiKey: ''}), TypeError);
  assert.throws(() => createBotx({apiKey, fetch: null}), TypeError);
  for (const config of [{timeoutMs: 0}, {timeoutMs: NaN}, {maxConnections: 0},
    {maxConnections: true}, {maxConnections: 1.5}]) {
    assert.throws(() => createBotx({apiKey, ...config}), TypeError);
  }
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
    {totalMinor: '30151'}, {amountMinor: '5'}, {rate: '1'},
  ]) {
    const {botx} = mock({...receipt, quote: {...receipt.quote, ...change}});
    await assert.rejects(botx.debit(charge), {code: 'invalid_response', outcomeUnknown: true});
  }
  const large = {...receipt, quote: {...receipt.quote,
    amountMinor: '9007199254740992', feeMinor: '1', totalMinor: '9007199254740992'}};
  await assert.rejects(mock(large).botx.getRequest(charge.requestId), {code: 'invalid_response'});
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
  await assert.rejects(botx.buy(purchase, {signal: controller.signal}),
      {code: 'aborted', requestId: bought.requestId, outcomeUnknown: false});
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
  function signed(eventId, payload = body) {
    const timestamp = '1800000000';
    const signature = createHmac('sha256', secret)
        .update(timestamp + '.' + eventId + '.').update(payload).digest('hex');
    return {
      secret: secret.toString('base64url'), body: payload, subtle: webcrypto.subtle,
      headers: new Headers({
        'X-Botx-Timestamp': timestamp, 'X-Botx-Event-ID': eventId,
        'X-Botx-Signature': 'sha256=' + signature,
      }),
    };
  }
  assert.deepEqual(await verifyPaymentWebhook(signed('2')), notice);
  const {subtle, ...options} = signed('2');
  if (globalThis.crypto?.subtle) {
    assert.deepEqual(await verifyPaymentWebhook(options), notice);
  } else {
    await assert.rejects(verifyPaymentWebhook(options), /Web Crypto/);
  }
  await assert.rejects(verifyPaymentWebhook({...options, subtle: null}), /Web Crypto/);
  await assert.rejects(verifyPaymentWebhook({...signed('2'), secret: 'bad'}), TypeError);
  await assert.rejects(verifyPaymentWebhook({...signed('2'), secret: 'A'.repeat(42) + 'B'}),
      TypeError);
  await assert.rejects(verifyPaymentWebhook({...signed('2'), body: body.toString()}), TypeError);
  for (const params of [
    signed('2', Buffer.from('{')), signed('2', Buffer.from('[]')),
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

test('запросы и результаты заказов совпадают с общими примерами SDK', async t => {
  const file = new URL('../python/tests/testdata/orders.json', import.meta.url);
  const {cases, replies} = JSON.parse(await readFile(file, 'utf8'));
  for (const example of cases) {
    await t.test(example.name, async () => {
      const {botx, calls} = mockApi((method, path) => {
        const key = example.responses[method + ' ' + path]?.shift();
        const reply = replies[key];
        if (reply === null) return new Error('dropped');
        return Response.json(reply.body, {status: reply.status});
      });
      try {
        const order = botx[example.action](example.input);
        if (example.error) {
          await assert.rejects(order, {name: 'BotxError', ...example.error});
        } else {
          const {requestId, operationId, status, kind} = await order;
          assert.deepEqual({requestId, operationId, status, kind}, example.result);
        }
      } finally {
        await botx.close();
      }

      const requests = calls.map(({method, url, body}) => {
        assert.ok(url.startsWith(root));
        const path = url.slice(root.length);
        return body === undefined ? [method, path] : [method, path, body];
      });
      // Only the two initial reads can run in either order.
      if (requests[0]?.[1] === '/wallet' && requests[1]?.[1] === '/rates') {
        [requests[0], requests[1]] = [requests[1], requests[0]];
      }
      assert.deepEqual(requests, example.requests);
      assert.ok(Object.values(example.responses).every(queue => !queue.length));
    });
  }
});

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

test('номер заказа задаёт один ключ для всех методов, параметры фиксируются до запросов', async () => {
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
    await assert.rejects(botx.buy(purchase), {code, outcomeUnknown: false, rejected: true});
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
    {...sold, quote: {...sold.quote, amountMinor: '42', totalMinor: '192'}},
  ]) {
    const client = mock(rates, conflict(), other);
    await assert.rejects(client.botx.sell(input), {code: 'idempotency_conflict'});
    assert.equal(client.calls.length, 3);
  }
});

test('после обрыва чужой чек означает конфликт без повторного списания', async () => {
  const other = {...bought, quote: {...bought.quote, recipient: {kind: 'bot', id: '8'}}};
  const {botx, calls} = mock(rates, ownWallet, new Error('dropped'), other);
  await assert.rejects(botx.buy(purchase), {
    code: 'idempotency_conflict', requestId: bought.requestId, httpStatus: 200,
    outcomeUnknown: false, rejected: false,
  });
  assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'POST', 'GET']);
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

  // The waiter can finish before the shared order sees the failed submission.
  const pending = new AbortController();
  const order = {
    action: 'sell', requestId: sold.requestId, telegramId: '300', amountMinor: '30000',
  };
  let lookups = 0;
  await assert.rejects(executeOrder(order, {
    BotxError,
    signal: pending.signal,
    getRates: async () => rates,
    async submit() {
      pending.abort();
      throw new BotxError('aborted', {requestId: sold.requestId, outcomeUnknown: true});
    },
    async getRequest() {
      lookups++;
      return sold;
    },
  }), {code: 'aborted', requestId: sold.requestId, outcomeUnknown: true});
  assert.equal(lookups, 0);
});

function latch() {
  let release;
  const ready = new Promise(resolve => {
    release = resolve;
  });
  return {ready, release};
}

function waitForAbort({signal}) {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  });
}

test('отмена одного покупателя не прерывает общий запрос одинаковых заказов', async () => {
  const started = latch();
  const release = latch();
  const {botx, calls} = mock(rates, ownWallet, async () => {
    started.release();
    await release.ready;
    return Response.json(bought);
  }, rates, bought);
  const controller = new AbortController();
  const first = botx.buy(purchase, {signal: controller.signal});
  const peers = Array.from({length: 23}, () =>
    botx.buy({...purchase, telegramId: '300', amount: '300.00'}));
  await started.ready;
  controller.abort();
  await assert.rejects(first, {code: 'aborted', requestId: bought.requestId, outcomeUnknown: true});
  release.release();
  const results = await Promise.all(peers);
  assert.ok(results.every(item => item.operationId === bought.operationId));
  assert.equal(calls.length, 3);
  results[0].quote.sender.id = '8';
  assert.deepEqual(results.at(-1), bought);
  await botx.buy(purchase);
  assert.deepEqual(calls.map(c => c.url.slice(root.length)),
      ['/rates', '/wallet', '/transfers', '/rates', '/transfers']);
});

test('30 разных покупок делят запросы ставок и кошелька и получают отдельные чеки', async () => {
  let active = 0;
  let peak = 0;
  const paths = [];
  const botx = createBotx({apiKey, maxConnections: 3, async fetch(url, init) {
    const path = url.slice(root.length);
    paths.push(path);
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (path === '/rates') return Response.json(rates);
    if (path === '/wallet') return Response.json(ownWallet);
    return Response.json({...bought, requestId: JSON.parse(init.body).requestId});
  }});
  const orders = Array.from({length: 30}, (_, i) => ({...purchase, orderId: 'item_' + i}));
  const receipts = await Promise.all(orders.map(o => botx.buy(o)));
  assert.deepEqual(receipts.map(r => r.requestId), orders.map(o => 'order_' + o.orderId));
  assert.equal(paths.filter(path => path === '/transfers').length, 30);
  assert.equal(paths.length, 32);
  assert.equal(peak, 3);
});

test('общий номер заказа не объединяет платежи с разными параметрами', async () => {
  const posts = [];
  const botx = createBotx({apiKey, async fetch(url, init) {
    if (url.endsWith('/rates')) return Response.json(rates);
    if (url.endsWith('/wallet')) return Response.json(ownWallet);
    if (init.method === 'GET') return Response.json(bought);
    const command = JSON.parse(init.body);
    posts.push(command);
    if (command.userTelegramId === '300' && command.amountMinor === '30000' && !command.message) {
      return Response.json(bought);
    }
    return Response.json({code: 'idempotency_conflict'}, {status: 409});
  }});
  const [accepted, ...failed] = await Promise.allSettled([
    botx.buy(purchase), botx.buy({...purchase, telegramId: 301}),
    botx.buy({...purchase, amount: '99'}), botx.buy({...purchase, message: 'другое'}),
    botx.sell(purchase), botx.reward(purchase), botx.reward({...purchase, reason: 'бонус'}),
  ]);
  assert.deepEqual(accepted.value, bought);
  for (const result of failed) assert.equal(result.reason.code, 'idempotency_conflict');
  assert.equal(posts.length, 7);
  assert.ok(posts.every(p => p.requestId === bought.requestId));
});

test('ошибка общего запроса ставок сохраняет номер каждого заказа', async () => {
  const {botx, calls} = mock(Response.json({code: 'unavailable'}, {status: 503}), rates, sold);
  const sale = {...purchase, orderId: 'sale_43'};
  const errors = await Promise.allSettled([
    botx.sell(sale), botx.reward({...purchase, orderId: 'gift_44'}),
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(errors.map(x => x.reason.requestId), [sold.requestId, prize.requestId]);
  for (const {reason} of errors) {
    assert.equal(reason.code, 'unavailable');
    assert.equal(reason.outcomeUnknown, false);
  }
  assert.deepEqual(await botx.sell(sale), sold);
  assert.equal(calls.length, 3);
});

test('отмена до расчёта не отправляет платёж, закрытый клиент отклоняет запросы', async () => {
  const {botx, calls} = mock(waitForAbort);
  const controller = new AbortController();
  const result = botx.sell(purchase, {signal: controller.signal});
  controller.abort();
  await assert.rejects(result, {code: 'aborted', outcomeUnknown: false});
  await botx.close();
  await botx.close();
  await assert.rejects(botx.getRates(), /closed/);
  await assert.rejects(botx.getOperation(1), /closed/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);
});

test('клиент не следует перенаправлению и не раскрывает ключ', async () => {
  const {botx, calls} = mock(new Response(apiKey, {status: 307, headers: {Location: '/other'}}));
  await assert.rejects(botx.getWallet(), error => {
    assert.equal(error.httpStatus, 307);
    assert.ok(!String(error).includes(apiKey));
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, 'error');
});

test('прямые запросы и заказы делят чтение ставок и кошелька только до ответа', async () => {
  const updated = {...ownWallet, availableMinor: '101'};
  const {botx, calls} = mock(rates, ownWallet, bought, {transfer: '2'}, updated, rates, bought);
  const [a, b, x, y] = await Promise.all([
    botx.getRates(), botx.getRates(), botx.getWallet(), botx.getWallet(), botx.buy(purchase),
  ]);
  a.transfer = '3';
  x.botId = '8';
  assert.deepEqual(b, rates);
  assert.deepEqual(y, ownWallet);
  assert.equal(calls.length, 3);
  assert.deepEqual(await botx.getRates(), {transfer: '2'});
  assert.deepEqual(await botx.getWallet(), updated);
  await botx.buy(purchase);
  assert.equal(calls[6].body.recipient.id, '7');
});

test('отмена запроса в очереди освобождает место без отправки команды', async () => {
  const gate = latch();
  const methods = [];
  const botx = createBotx({apiKey, maxConnections: 1, async fetch(url, init) {
    methods.push(init.method);
    await gate.ready;
    return Response.json(url.endsWith('/rates') ? rates : ownWallet);
  }});
  const first = botx.getRates();
  const controller = new AbortController();
  const queued = botx.debit(charge, {signal: controller.signal});
  const last = botx.getWallet();
  controller.abort();
  await assert.rejects(queued, {code: 'aborted', outcomeUnknown: false});
  gate.release();
  assert.deepEqual(await Promise.all([first, last]), [rates, ownWallet]);
  assert.deepEqual(methods, ['GET', 'GET']);

  // Both orders get the same rates. Only the first gets a slot for its POST.
  const started = latch();
  const release = latch();
  const submitted = [];
  const client = createBotx({apiKey, maxConnections: 1, async fetch(url, init) {
    if (init.method === 'GET') return Response.json(rates);
    submitted.push(JSON.parse(init.body).requestId);
    started.release();
    await release.ready;
    return Response.json(sold);
  }});
  const waiting = new AbortController();
  const active = client.sell({...purchase, orderId: 'sale_43'});
  const next = client.sell(purchase, {signal: waiting.signal});
  await started.ready;
  waiting.abort();
  try {
    await assert.rejects(next, {
      code: 'aborted', requestId: bought.requestId, outcomeUnknown: false,
    });
  } finally {
    release.release();
  }
  assert.deepEqual(await active, sold);
  assert.deepEqual(submitted, [sold.requestId]);
});

test('при таймауте в очереди клиент знает, что команда не отправлена', async t => {
  const release = latch();
  const commands = [];
  const botx = createBotx({apiKey, maxConnections: 1, timeoutMs: 30, async fetch(url, init) {
    commands.push(JSON.parse(init.body).requestId);
    await release.ready;
    return Response.json(receipt);
  }});
  const first = assert.rejects(botx.debit(charge), {code: 'timeout', outcomeUnknown: true});
  try {
    await assert.rejects(botx.debit({...charge, requestId: 'queued'}),
        {code: 'timeout', requestId: 'queued', outcomeUnknown: false});
  } finally {
    release.release();
    await first;
  }
  assert.deepEqual(commands, [charge.requestId]);

  // A freed connection can wake the next promise before the event loop
  // handles its timeout. The command must still stay off the wire.
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const timeoutMs = 1000;
  const delayed = createBotx({apiKey, maxConnections: 1, timeoutMs, async fetch(url, init) {
    commands.push(JSON.parse(init.body).requestId);
    return Response.json(receipt);
  }});
  const active = delayed.debit(charge);
  const expired = delayed.debit({...charge, requestId: 'expired'});
  now += timeoutMs;
  await Promise.all([
    active,
    assert.rejects(expired, {code: 'timeout', requestId: 'expired', outcomeUnknown: false}),
  ]);
  assert.deepEqual(commands, [charge.requestId, charge.requestId]);
});

test('запросы разных клиентов и прямые команды выполняются независимо', async () => {
  const a = mock(rates, ownWallet, bought, receipt, receipt);
  const b = mock(rates, ownWallet, bought);
  await Promise.all([a.botx.buy(purchase), b.botx.buy(purchase)]);
  await Promise.all([a.botx.debit(charge), a.botx.debit(charge)]);
  assert.equal(a.calls.filter(c => c.method === 'POST').length, 3);
  assert.equal(b.calls.filter(c => c.method === 'POST').length, 1);
});

test('одновременные повторы продажи и награды восстанавливают один чек на заказ', async () => {
  for (const [action, result, input] of [
    ['sell', sold, {orderId: 'sale_43'}], ['reward', prize, {orderId: 'gift_44'}],
  ]) {
    const {botx, calls} = mock(rates, new Error('dropped'), result, result);
    const order = {...purchase, ...input};
    const orders = Array.from({length: 10}, (_, i) =>
      botx[action](action === 'reward' && i ? {...order, reason: 'Награда'} : order));
    for (const value of await Promise.all(orders)) assert.deepEqual(value, result);
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET', 'POST']);
    assert.deepEqual(calls[1].body, calls[3].body);
  }
});

test('повтор после общего отказа снова проверяет заказ в BOTX', async () => {
  const rejected = () => Response.json({
    requestId: sold.requestId, kind: 'transfer', status: 'rejected', code: 'insufficient_funds',
  }, {status: 422});
  const {botx, calls} = mock(rates, rejected(), rates, rejected());
  const order = {...purchase, orderId: 'sale_43'};
  const result = await Promise.allSettled([botx.sell(order), botx.sell(order)]);
  assert.notEqual(result[0].reason, result[1].reason);
  for (const {reason} of result) assert.equal(reason.rejected, true);
  assert.equal(calls.length, 2);
  await assert.rejects(botx.sell(order), {code: 'insufficient_funds', rejected: true});
  assert.equal(calls.length, 4);
});

test('чтение отклоняет неверные ставки, балансы, номера и страницы', async () => {
  const {botx} = mock({transfer: 0.5}, {...ownWallet, availableMinor: '-1'},
      {marketId: '2'}, {operationId: '2'}, {items: [{marketId: '0'}]},
      {items: [], nextCursor: 3}, {items: [{operationId: 1}]}, {...ownWallet, code: 'forbidden'});
  for (const run of [() => botx.getRates(), () => botx.getWallet(), () => botx.getMarket(1),
    () => botx.getOperation(1), () => botx.listMarkets(), () => botx.listOperations(),
    () => botx.listOperations(), () => botx.getWallet()]) {
    await assert.rejects(run(), {code: 'invalid_response'});
  }
});

test('закрытие клиента отменяет активные и ожидающие запросы', async () => {
  const started = latch();
  let requests = 0;
  const botx = createBotx({apiKey, maxConnections: 1, async fetch(url, init) {
    requests++;
    started.release();
    return waitForAbort(init);
  }});
  const pending = Promise.allSettled([botx.getRates(), botx.getRates(), botx.buy(purchase)]);
  await started.ready;
  await botx.close();
  for (const item of await pending) assert.equal(item.reason.code, 'aborted');
  assert.equal(requests, 1);
  await assert.rejects(botx.buy(purchase), /closed/);
});

test('закрытие клиента прерывает прямую команду и снимает следующую с очереди', async () => {
  const started = latch();
  const commands = [];
  const botx = createBotx({apiKey, maxConnections: 1, async fetch(url, init) {
    commands.push(JSON.parse(init.body).requestId);
    started.release();
    return waitForAbort(init);
  }});
  const results = Promise.allSettled([
    botx.debit(charge), botx.debit({...charge, requestId: 'next'}),
  ]);
  await started.ready;
  await botx.close();
  const [active, queued] = await results;
  assert.equal(active.reason.code, 'aborted');
  assert.equal(active.reason.outcomeUnknown, true);
  assert.equal(queued.reason.code, 'aborted');
  assert.equal(queued.reason.outcomeUnknown, false);
  assert.deepEqual(commands, [charge.requestId]);
});
