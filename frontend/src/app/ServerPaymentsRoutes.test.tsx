import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';
import type {TelegramApp} from '../shared/telegram/bridge';

const scroll = HTMLElement.prototype.scrollTo;
const createdAt = '2026-12-27T13:16:00Z';
interface Call {
  path: string;
  method: string;
  body: Record<string, unknown>;
}
type Reply = (call: Call) => Response | Promise<Response>;
interface Launch {
  url: string;
  initData: string;
  back?: TelegramApp['BackButton'];
}
function start(path: string | Launch, reply: Reply, admin = false, userId = '1'): Call[] {
  const calls: Call[] = [];
  const {url, initData, back}: Launch = typeof path === 'string' ? {url: '/#' + path, initData: 'signed'} : path;
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {initData, platform: 'web', BackButton: back}});
  vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
    if (input.endsWith('/auth/telegram')) {
      expect(JSON.parse(String(init.body))).toEqual({initData});
      return Response.json({accessToken: 'secret', user: {id: userId, roles: admin ? ['admin', 'player'] : ['player']}});
    }
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret');
    const call = {path: input.slice('/api/v1'.length), method: init.method!, body: init.body ? JSON.parse(String(init.body)) : {}};
    calls.push(call);
    if (call.path === '/wallet') return Response.json({granted: true, ready: true, availableMinor: '328000', lockedMinor: '0'});
    return reply(call);
  });
  window.history.replaceState(null, '', url);
  render(<App />);
  return calls;
}
afterEach((): void => {
  vi.useRealTimers();
  HTMLElement.prototype.scrollTo = scroll;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
async function click(name: string | RegExp): Promise<void> {
  fireEvent.click(await screen.findByRole('button', {name}));
}
async function enter(label: RegExp, value: string): Promise<void> {
  fireEvent.change(await screen.findByLabelText(label), {target: {value}});
}

it('retries the economy read and separates 24-hour trades from lifetime turnover', async (): Promise<void> => {
  let attempts = 0;
  start('/admin/economy', ({path}: Call): Response => {
    expect(path).toBe('/admin/economy');
    if (++attempts === 1) return Response.json({}, {status: 503});
    return Response.json({
      configured: false, supplyMinor: '34000', turnoverMinor: '2600', feesMinor: '30',
      transfersMinor: '200', paymentsMinor: '600', rewardsMinor: '400',
      last24h: {asOf: createdAt, tradeTotalMinor: '800', buyMinor: '500', sellMinor: '300', tradeFeesMinor: '8',
        transferVolumeMinor: '200', transferFeesMinor: '2', paymentFeesMinor: '6', rewardFeesMinor: '4', feesTotalMinor: '20'},
    });
  }, true);
  await click('Повторить');
  expect(await screen.findByText('За последние 24 часа')).toBeVisible();
  expect(screen.getByText('8,00 BC')).toBeVisible();
  expect(screen.getByText('0,20 BC')).toBeVisible();
  expect(screen.getByText('Оборот').nextElementSibling).toHaveTextContent('26,00 BC');
  fireEvent.click(screen.getByRole('link', {name: /Оборот и комиссии/}));
  expect(await screen.findByText('Оборот торгов за 24 часа')).toBeVisible();
  for (const value of ['5,00', '3,00', '0,08', '2,00', '0,02', '0,06', '0,04', '0,20']) {
    expect(screen.getByText(value + ' BC')).toBeVisible();
  }
});

it.each([false, true])('links a confirmed issuance to its own audit event, recovery %s', async (lost: boolean) => {
  let requestId = '';
  let lookups = 0;
  const receipt = (): object => ({
    requestId, kind: 'issuance', status: 'confirmed', operationId: '37', amountMinor: '500', feeMinor: '0',
    createdAt, revision: '2',
  });
  const calls = start('/admin/economy/mint', ({path, body}: Call): Response => {
    if (path === '/admin/economy/preview') return Response.json({
      confirmation: 'p', reserveMinor: '200', reserveAfterMinor: '700', supplyMinor: '600', supplyAfterMinor: '1100',
    });
    if (path === '/admin/economy/issuance') {
      requestId = String(body.requestId);
      return lost ? Response.json({}, {status: 503}) : Response.json(receipt());
    }
    if (path === '/requests/' + requestId) {
      lookups++;
      return lookups === 1 ? Response.json({}, {status: 503}) : Response.json(receipt());
    }
    expect(path).toBe('/admin/economy/audit?operationId=37');
    return Response.json({items: [{
      id: '18', kind: 'issuance', reason: 'Зачислить в резерв', actorId: '1', createdAt,
      parameters: {target: 'system', amountMinor: '500'}, result: receipt(),
    }]});
  }, true);
  await enter(/Сумма, BC/, '5');
  await enter(/Причина/, 'Зачислить в резерв');
  await click('Проверить операцию');
  await click('Подтвердить');
  if (lost) await click('Проверить результат операции');
  expect(await screen.findByRole('heading', {name: 'Операция №37 выполнена'})).toBeVisible();
  expect(screen.queryByLabelText('Сумма, BC')).toBeNull();
  expect(screen.queryByText('Проверьте результат перед новой операцией.')).toBeNull();
  fireEvent.click(screen.getByRole('link', {name: 'Событие аудита'}));
  expect((await screen.findByText('Операция №37')).nextElementSibling).toHaveTextContent('5,00 BC');
  expect(screen.getByText('Причина').nextElementSibling).toHaveTextContent('Зачислить в резерв');
  await click(lost ? 'Назад' : 'К квитанции');
  expect(await screen.findByRole('heading', {name: 'Операция №37 выполнена'})).toBeVisible();
  expect(screen.getByText('Системный кошелёк · 7,00 BC')).toBeVisible();
  expect(screen.getByText('BC в обращении · 11,00 BC')).toBeVisible();
  expect(screen.queryByLabelText('Сумма, BC')).toBeNull();
  expect(calls.filter(({path}) => path === '/admin/economy/preview')).toHaveLength(1);
  expect(calls.filter(({path}) => path === '/admin/economy/issuance')).toHaveLength(1);
  expect(lookups).toBe(lost ? 2 : 0);
});

it('reloads the effective settings after recovering an accepted change', async (): Promise<void> => {
  let requestId = '';
  let lookups = 0;
  const calls = start('/admin/economy/initial-balance', ({path, body, method}: Call): Response => {
    if (method === 'PATCH') {
      requestId = String(body.requestId);
      return Response.json({}, {status: 503});
    }
    if (path === '/requests/' + requestId) {
      lookups++;
      return lookups === 1 ? Response.json({}, {status: 503}) :
        Response.json({requestId, kind: 'settings', status: 'confirmed', revision: '2'});
    }
    return Response.json({revision: requestId ? '2' : '1', values: {startMinor: requestId ? '900' : '700'}});
  }, true);
  await enter(/Стартовый баланс, BC/, '9');
  await enter(/Причина/, 'Новая сумма');
  await click('Проверить изменения');
  await click('Подтвердить');
  await click('Проверить результат операции');
  expect(await screen.findByText('Настройки сохранены.')).toBeVisible();
  expect(await screen.findByLabelText('Стартовый баланс, BC')).toHaveValue('9,00');
  expect(screen.getByLabelText('Причина')).toHaveValue('');
  expect(calls.filter(({method}) => method === 'PATCH')).toHaveLength(1);
});

it('identifies the bot, initiator and the local start for a dividend settings audit event', async (): Promise<void> => {
  const values = {dividendEnabled: 'true', dividendBaseRate: '0', dividendCostShareRate: '66.67'};
  const event = {
    id: '18', kind: 'settings', reason: 'Настройка выплат', actorId: '23', createdAt,
    parameters: {botId: '9007199254740993', expectedDividendDay: '2026-12-28',
      values, clear: ['dividendMaxBonusRate']},
    result: {kind: 'settings', botId: '9007199254740993', status: 'confirmed', revision: '2',
      before: {dividendEnabled: 'false', dividendMaxBonusRate: '1.5'}, after: values},
  };
  const calls = start('/admin/audit', ({path}: Call): Response =>
    Response.json(path === '/admin/economy/audit/18' ? event : {items: [event]}), true);
  fireEvent.click(await screen.findByRole('link', {name: /Настройки дивидендов.*Бот №9007199254740993/}));
  expect((await screen.findByText('Инициатор')).nextElementSibling).toHaveTextContent(/^№23$/);
  expect(screen.queryByText('Администратор')).toBeNull();
  expect(screen.getByText('Бот').nextElementSibling).toHaveTextContent('№9007199254740993');
  expect(screen.getByText('Дата действия').nextElementSibling).toHaveTextContent(
    new Date('2026-12-28T00:00:00Z').toLocaleString('ru-RU', {dateStyle: 'short', timeStyle: 'short'}),
  );
  expect(screen.getByText('Начисление дивидендов').nextElementSibling).toHaveTextContent('Выключено → Включено');
  expect(screen.getByText('Базовая ставка, %').nextElementSibling).toHaveTextContent('По умолчанию → 0');
  expect(screen.getByText('Максимальный бонус, %').nextElementSibling).toHaveTextContent('1,5 → По умолчанию');
  expect(screen.getByText('Доля издержек на бонус, %').nextElementSibling).toHaveTextContent('По умолчанию → 66,67');
  expect(document.body).not.toHaveTextContent(/dividend[A-Z]|botId|expectedDividendDay/);
  expect(screen.queryByRole('button', {name: 'К квитанции'})).toBeNull();
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
});

it.each(['confirmed', 'rejected'])('identifies a bot requesting its own dividend settings change once (%s)', async (status: string): Promise<void> => {
  const botId = '9007199254740993';
  const values = {dividendBaseRate: '0.5'};
  const event = {
    id: '21', kind: 'settings', reason: 'Настройка выплат', actorBotId: botId, createdAt,
    parameters: {botId, expectedDividendDay: '2026-12-28', values},
    result: {kind: 'settings', botId, status, revision: '5',
      ...(status === 'confirmed' ? {before: {}, after: values} : {code: 'stale'})},
  };
  start('/admin/audit', ({path}: Call): Response =>
    Response.json(path === '/admin/economy/audit/21' ? event : {items: [event]}), true);
  const link = await screen.findByRole('link', {name: /Бот №9007199254740993/});
  expect(link).toHaveTextContent('Бот №' + botId + ' запросил изменение');
  fireEvent.click(link);
  expect((await screen.findByText('Инициатор')).nextElementSibling).toHaveTextContent('Бот №' + botId);
  expect(screen.getAllByText(/9007199254740993/)).toHaveLength(1);
  expect(document.body).not.toHaveTextContent(/Администратор|undefined|actorBotId/);
});

it('shows rejected bot dividend settings as requested values only', async (): Promise<void> => {
  start('/admin/audit/19', (): Response => Response.json({
    id: '19', kind: 'settings', reason: 'Корректировка', actorId: '14', createdAt,
    parameters: {botId: '14', expectedDividendDay: '2026-12-28', values: {dividendEnabled: 'false'}, clear: ['dividendBaseRate']},
    result: {kind: 'settings', botId: '14', status: 'rejected', code: 'stale', revision: '3'},
  }), true);
  expect((await screen.findByText('Результат')).nextElementSibling).toHaveTextContent('Отказ (данные изменились)');
  expect(screen.getByText('Инициатор').nextElementSibling).toHaveTextContent(/^№14$/);
  expect(screen.getByText('Бот').nextElementSibling).toHaveTextContent('№14');
  expect(screen.getByText('Дата в запросе').nextElementSibling).toHaveTextContent(
    new Date('2026-12-28T00:00:00Z').toLocaleString('ru-RU', {dateStyle: 'short', timeStyle: 'short'}),
  );
  expect(screen.getByText('Запрошенные значения')).toBeVisible();
  expect(screen.getByText('Начисление дивидендов').nextElementSibling).toHaveTextContent(/^Выключено$/);
  expect(screen.getByText('Базовая ставка, %').nextElementSibling).toHaveTextContent(/^По умолчанию$/);
  expect(document.body).not.toHaveTextContent(/stale|dividend[A-Z]|Администратор|→/);
  expect(screen.queryByRole('button', {name: 'К квитанции'})).toBeNull();
});

it('keeps global dividend settings attributed to the administrator', async (): Promise<void> => {
  start('/admin/audit/20', (): Response => Response.json({
    id: '20', kind: 'settings', reason: 'Общая ставка', actorId: '7', createdAt,
    parameters: {expectedDividendDay: '2026-12-28', values: {dividendBaseRate: '3'}},
    result: {kind: 'settings', status: 'confirmed', revision: '4', after: {dividendBaseRate: '3'}},
  }), true);
  expect((await screen.findByText('Администратор')).nextElementSibling).toHaveTextContent('№7');
  expect(screen.queryByText('Бот')).toBeNull();
  expect(screen.queryByText('Инициатор')).toBeNull();
});

it('returns from a financial audit item to its recorded receipt, then to the event list', async (): Promise<void> => {
  const event = {
    id: '18', kind: 'adjust', reason: 'Корректировка начисления', actorId: '1', createdAt,
    parameters: {target: 'user', ownerId: '13', amountMinor: '500'},
    result: {kind: 'adjust', status: 'confirmed', operationId: '37', amountMinor: '500', feeMinor: '0',
      createdAt, revision: '2', after: [{walletId: '1', availableMinor: '600'}, {walletId: '5', availableMinor: '700'}]},
  };
  const calls = start('/admin/audit', ({path}: Call): Response => {
    if (path === '/admin/economy/audit/18') return Response.json(event);
    return Response.json({items: [event]});
  }, true);
  fireEvent.click(await screen.findByRole('link', {name: /Корректировка начисления/}));
  expect((await screen.findByText('Операция №37')).nextElementSibling).toHaveTextContent('5,00 BC');
  await click('К квитанции');
  await screen.findByRole('heading', {name: 'Операция №37 выполнена'});
  expect(screen.getByText('Кошелёк №5').nextElementSibling).toHaveTextContent('7,00 BC');
  await click('Назад');
  expect((await screen.findByText('Операция №37')).nextElementSibling).toHaveTextContent('5,00 BC');
  await click('Назад');
  expect(await screen.findByRole('link', {name: /Корректировка начисления/})).toBeVisible();
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
});

it('retries a failed audit page and returns to the first page', async (): Promise<void> => {
  const event = (id: number): object => ({
    id: String(id), actorId: '1', createdAt, kind: 'settings', reason: 'Настройка ' + id,
    result: {status: 'confirmed'}, parameters: {},
  });
  let page = 0;
  const calls = start('/admin/audit', ({path}: Call): Response => {
    if (path === '/admin/economy/audit') return Response.json({items: Array.from({length: 20}, (_, i) => event(21 - i))});
    if (path === '/admin/economy/audit/1') return Response.json(event(1));
    expect(path).toBe('/admin/economy/audit?cursor=2');
    page++;
    return page === 1 ? Response.json({}, {status: 503}) : Response.json({items: [event(1)]});
  }, true);
  await click('Следующая страница');
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.queryAllByRole('link')).toHaveLength(0);
  expect(screen.getByRole('button', {name: 'Следующая страница'})).toBeDisabled();
  await click('Повторить');
  expect((await screen.findByText('Настройка 1')).closest('a')).toHaveAttribute('href', '#/admin/audit/1');
  expect(screen.getAllByRole('link')).toHaveLength(1);
  fireEvent.click(screen.getByText('Настройка 1'));
  expect((await screen.findByText('Причина')).nextElementSibling).toHaveTextContent('Настройка 1');
  await click('Назад');
  await screen.findByRole('heading', {name: 'Журнал аудита'});
  expect((await screen.findByText('Настройка 1')).closest('a')).toHaveAttribute('href', '#/admin/audit/1');
  expect(screen.getAllByRole('link')).toHaveLength(1);
  await click('В начало списка');
  expect((await screen.findByText('Настройка 21')).closest('a')).toHaveAttribute('href', '#/admin/audit/21');
  expect(screen.getAllByRole('link')).toHaveLength(20);
  expect(calls.filter(({path}) => path.includes('cursor=2'))).toHaveLength(2);
});

it('limits only the sale fee to 100 percent before confirmation', async (): Promise<void> => {
  start('/admin/fees', () => Response.json({revision: '2', values: {sellRate: '1', buyRate: '1'}}), true);
  await enter(/Причина/, 'Настройка');
  await enter(/Продажа, %/, '101');
  const review = screen.getByRole('button', {name: 'Проверить изменения'});
  expect(review).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Комиссия продажи не может превышать 100%');
  await enter(/Продажа, %/, '100,00');
  await enter(/Покупка, %/, '101');
  expect(review).toBeEnabled();
});

it('requires a period when adding a transfer budget', async (): Promise<void> => {
  start('/admin/settings/limits', () => Response.json({revision: '2', values: {}}), true);
  await enter(/Причина/, 'Лимиты');
  await enter(/Бюджет переводов/, '250');
  const review = screen.getByRole('button', {name: 'Проверить изменения'});
  expect(review).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Укажите период переводов');
  await enter(/Период переводов/, '60');
  expect(review).toBeEnabled();
});

it('keeps the existing period for edits and clears both settings together', async (): Promise<void> => {
  start('/admin/settings/limits', () => Response.json({
    revision: '2', values: {transferBudgetMinor: '25000', transferPeriodSeconds: '60'},
  }), true);
  await enter(/Причина/, 'Лимиты');
  await enter(/Бюджет переводов/, '0');
  const review = screen.getByRole('button', {name: 'Проверить изменения'});
  expect(review).toBeEnabled();
  await enter(/Бюджет переводов/, '');
  expect(review).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Укажите бюджет переводов');
  await enter(/Период переводов/, '');
  expect(review).toBeEnabled();
});

it('keeps the reward switch and never offers or sends retired quota settings', async (): Promise<void> => {
  const calls = start('/admin/settings/limits', ({method, body}: Call): Response => method === 'PATCH'
    ? Response.json({kind: 'settings', requestId: body.requestId, status: 'confirmed', createdAt})
    : Response.json({revision: '2', values: {rewardEnabled: 'true', rewardLimitMinor: '1', rewardBudgetMinor: '1', rewardPeriodSeconds: '1'}}), true);
  const flag = await screen.findByRole('combobox', {name: 'Награды'});
  expect(screen.queryByLabelText(/Лимит награды|Бюджет наград|Период наград/)).toBeNull();
  fireEvent.change(flag, {target: {value: 'false'}});
  await enter(/Причина/, 'Пауза');
  await click('Проверить изменения');
  await click('Подтвердить');
  await waitFor((): void => {
    expect(calls.find((c: Call): boolean => c.method === 'PATCH')?.body).toMatchObject({
      values: {rewardEnabled: 'false'}, clear: [], expectedRevision: '2',
    });
  });
});

const bot = {kind: 'bot', id: '31'};
const payer = {kind: 'user', id: '1'};
const invoice = {
  id: '3', providerBotId: bot.id, providerUsername: 'service_bot', payer, amountMinor: '5000', purpose: 'Занятие',
  createdAt, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), status: 'open', revision: '1', feeMinor: '0', totalMinor: '0', eventId: '4',
};
const price = {rate: '0.5', feeMinor: '25', totalMinor: '5025'};
const quote = {
  ...price, sender: payer, recipient: bot, initiator: 'user', initiatorId: '1', amountMinor: invoice.amountMinor,
  message: invoice.purpose, paymentId: invoice.id, confirmation: 'token', availableMinor: '328000', afterMinor: '322975',
};
const paid = {...invoice, ...price, status: 'paid', revision: '2', eventId: '5', operationId: '7', balanceAfterMinor: '322975'};
const refund = {
  operationId: '8', originalOperationId: paid.operationId, createdAt, kind: 'refund',
  amountMinor: price.totalMinor, afterMinor: '328000', feeMinor: price.feeMinor,
  transfer: {...price, sender: bot, recipient: payer, initiator: 'bot', initiatorId: bot.id,
    amountMinor: invoice.amountMinor, message: invoice.purpose},
};
function receipt(requestId: unknown): Response {
  return Response.json({requestId, kind: 'payment', status: 'confirmed', createdAt, quote, operationId: '7'});
}
const account = {botId: '31', username: invoice.providerUsername, availableMinor: '1250000', lockedMinor: '0', revision: '7'};
const ownerPath = '/owner/bots/31';
const customer = {kind: 'user', id: '2', username: 'student'};
async function selectCustomer(): Promise<void> {
  await enter(/Username или ID/, '@student');
  await click('Найти');
  await click(/@student · Игрок №2/);
}
async function pay(): Promise<void> {
  await click('Оплатить');
  await click('Подтвердить оплату');
}

it('opens an unlisted wallet through verification and the owner list, issues and cancels an invoice without debiting', async (): Promise<void> => {
  const listing = {
    id: '9', ownerId: '1', botId: '31', revision: '2', status: 'draft', updatedAt: createdAt, moderation: {},
    verification: {status: 'verified', requestedAt: createdAt, decidedAt: createdAt},
    draft: {username: account.username, name: 'Школа', description: 'Уроки', category: 'Обучение', contact: '@owner', links: ''},
  };
  const request = {...invoice, payer: {kind: 'user', id: '2'}};
  const calls = start('/owner/applications/9/verification', ({path, body}: Call): Response => {
    if (path === '/owner/bots') return Response.json({items: [{botId: listing.botId, username: account.username,
      name: listing.draft.name, revision: '1', profile: listing.draft, application: {id: '9', status: 'draft', verification: 'verified'}}]});
    if (path === '/owner/listings/9') return Response.json(listing);
    if (path === '/owner/listings') return Response.json({items: [listing]});
    if (path === ownerPath + '/wallet') return Response.json(account);
    if (path === '/recipients?q=%40student') return Response.json({items: [customer]});
    const result = {status: 'confirmed', requestId: body.requestId, createdAt};
    if (path === ownerPath + '/payment-requests') {
      return Response.json({...result, kind: 'payment_create', payment: {...request, expiresAt: body.expiresAt}});
    }
    if (path === '/payments/3') return Response.json(request);
    if (path === '/payments/3/cancel') return Response.json({
      ...result, kind: 'payment_cancel', payment: {...request, revision: '2', status: 'canceled', eventId: '5'},
    });
    throw Error(path);
  });
  await click('Открыть кошелёк бота');
  expect(await screen.findByText('12 500,00 BC')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Перевести BC'})).toBeVisible();
  await click('Назад');
  await click('Кошелёк @service_bot');
  await click('Выставить счёт');
  await selectCustomer();
  await enter(/Назначение/, invoice.purpose);
  await enter(/Сумма/, '50');
  await click('Создать счёт');
  expect(await screen.findByDisplayValue(/#\/payments\/3$/)).toBeVisible();
  expect(calls.find((c: Call): boolean => c.method === 'POST')?.body).toMatchObject({
    payer: request.payer, purpose: invoice.purpose, amountMinor: '5000', expiresAt: expect.stringMatching(/Z$/),
  });
  await click('Открыть счёт');
  await screen.findByText(invoice.purpose);
  expect(screen.queryByRole('button', {name: 'Оплатить'})).toBeNull();
  expect(screen.queryByText(/Списано/)).toBeNull();
  await click('Отменить счёт');
  await click('Подтвердить отмену');
  expect(await screen.findByRole('heading', {name: 'Счёт отменён'})).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method === 'POST').map((c: Call): string => c.path))
    .toEqual([ownerPath + '/payment-requests', '/payments/3/cancel']);
});

it('opens the initData invoice once and waits for explicit consent', async (): Promise<void> => {
  const calls = start({
    initData: 'start_param=pay_3&hash=signed',
    url: '/?tgWebAppStartParam=pay_9#tgWebAppData=start_param%3Dpay_3%26hash%3Dsigned',
  }, (): Response => Response.json({...invoice, quote}));
  expect(await screen.findByText('№3')).toBeVisible();
  expect(window.location.hash).toBe('#/payments/3');
  expect(screen.getByText('Комиссия · 0,5%')).toBeVisible();
  expect(screen.getByText('0,25 BC')).toBeVisible();
  expect(screen.getByText('К оплате')).toBeVisible();
  expect(screen.getByText('50,25 BC')).toBeVisible();
  await click('Оплатить');
  expect(await screen.findByRole('button', {name: 'Подтвердить оплату'})).toBeVisible();
  await click('Назад');
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Баланс'})).toBeVisible();
  expect(window.location.hash).toBe('#/balance');
  window.location.hash = '#/';
  await waitFor((): void => {expect(window.location.hash).toBe('#/balance');});
  expect(calls.filter(({path}: Call): boolean => path !== '/wallet'))
    .toEqual([{path: '/payments/3', method: 'GET', body: {}}]);
});

it('uses the Telegram query parameter when initData omits start_param', async (): Promise<void> => {
  start({initData: 'hash=signed', url: '/?tgWebAppStartParam=pay_3'}, (): Response => Response.json({...invoice, quote}));
  expect(await screen.findByText('№3')).toBeVisible();
  expect(window.location.hash).toBe('#/payments/3');
});

it.each(['', 'pay_', 'pay_abc', 'pay_3/pay', 'other_3'])(
  'keeps the normal launch for missing or invalid Telegram parameter %s', async (param: string): Promise<void> => {
    const initData = param ? 'hash=signed&start_param=' + encodeURIComponent(param) : 'hash=signed';
    const calls = start({initData, url: '/'}, (): Response => Response.json({}));
    expect(await screen.findByRole('heading', {name: 'Баланс'})).toBeVisible();
    expect(calls.every(({path}: Call): boolean => path === '/wallet')).toBe(true);
  });

it('preserves an explicit route on Telegram launch', async (): Promise<void> => {
  const calls = start({initData: 'start_param=pay_3&hash=signed', url: '/#/profile'}, (): Response => Response.json({}));
  expect(await screen.findByRole('heading', {name: 'Профиль'})).toBeVisible();
  expect(calls.every(({path}: Call): boolean => path === '/wallet')).toBe(true);
});

it('keeps an unresolved account operation visible on Telegram launch', async (): Promise<void> => {
  sessionStorage.setItem('botx.pending.1', 'pending');
  const calls = start({initData: 'start_param=pay_3&hash=signed', url: '/'}, ({path}: Call): Response =>
    path === '/requests/pending' ? Response.json({}, {status: 503}) : Response.json({...invoice, quote}));
  expect(await screen.findByRole('heading', {name: 'Баланс'})).toBeVisible();
  expect(screen.getByRole('button', {name: 'Проверить результат операции'})).toBeVisible();
  expect(calls.every(({path}: Call): boolean => path === '/wallet' || path === '/requests/pending')).toBe(true);
});

it('presents the debit before consent, then looks up a lost receipt before any replay', async (): Promise<void> => {
  const calls = start('/payments/3', ({path}: Call): Response => {
    if (path === '/payments/3') return Response.json({...invoice, quote});
    if (path.startsWith('/requests/')) return receipt(path.slice('/requests/'.length));
    throw new TypeError('response lost');
  });
  expect(await screen.findByText('50,25 BC')).toBeVisible();
  expect(screen.queryByText(/Списано/)).toBeNull();
  await click('Оплатить');
  expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  await click('Подтвердить оплату');
  expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
  const writes = calls.filter((c: Call): boolean => c.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({path: '/payments/3/pay', body: {expectedRevision: '1', confirmed: true, confirmation: 'token'}});
  expect(calls.some((c: Call): boolean => c.path === '/requests/' + writes[0]!.body.requestId)).toBe(true);
  expect(sessionStorage.getItem('botx.pending.payments')).toBeNull();
  expect(screen.queryByRole('button', {name: /оплат/i})).toBeNull();
});

it.each(['/payments/3', {initData: 'start_param=pay_3&hash=signed', url: '/'}])(
  'restores a pending payment on %j by reference without resubmitting', async (entry: string | Launch): Promise<void> => {
    const requestId = crypto.randomUUID();
    sessionStorage.setItem('botx.pending.payments', JSON.stringify({userId: '1', requestId, kind: 'payment'}));
    const calls = start(entry, ({path}: Call): Response => path === '/requests/' + requestId
      ? receipt(requestId) : Response.json({...invoice, quote}));
    expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
    expect(calls.every((c: Call): boolean => c.method === 'GET' && c.path !== '/payments/3')).toBe(true);
    expect(screen.queryByRole('button', {name: /оплат/i})).toBeNull();
  });

it.each([['К балансу', 'Баланс'], ['Открыть чек', 'Чек №7']])(
  'honours “%s” after payment recovery instead of reopening the Telegram invoice',
  async (button: string, heading: string): Promise<void> => {
    const requestId = crypto.randomUUID();
    sessionStorage.setItem('botx.pending.payments', JSON.stringify({userId: '1', requestId, kind: 'payment'}));
    const calls = start({initData: 'start_param=pay_9&hash=signed', url: '/'}, ({path}: Call): Response => {
      if (path === '/requests/' + requestId) return receipt(requestId);
      if (path === '/operations/7') return Response.json({operationId: '7', createdAt, amountMinor: '-5025',
        afterMinor: quote.afterMinor, kind: 'payment', transfer: quote});
      return Response.json({...invoice, id: '9', quote: {...quote, paymentId: '9'}});
    });
    expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
    await click(button);
    expect(await screen.findByRole('heading', {name: heading})).toBeVisible();
    expect(calls.every((c: Call): boolean => c.method === 'GET' && c.path !== '/payments/9')).toBe(true);
  });

it('retains only the unresolved reference and offers a status check when a lookup fails', async (): Promise<void> => {
  let recover = false;
  const calls = start('/payments/3', ({path}: Call): Response => {
    if (path === '/payments/3') return Response.json({...invoice, quote});
    if (recover && path.startsWith('/requests/')) return receipt(path.slice('/requests/'.length));
    return Response.json({code: 'unavailable'}, {status: 503});
  });
  await pay();
  expect(await screen.findByText('Результат пока неизвестен')).toBeVisible();
  expect(screen.getByRole('heading', {name: 'Проверяем платёж'})).toBeVisible();
  expect(screen.getByText('Занятие')).toBeVisible();
  expect(screen.getByText('№3')).toBeVisible();
  expect(screen.getByText('@service_bot · Бот №31')).toBeVisible();
  expect(screen.getByText('50,25 BC')).toBeVisible();
  expect(screen.queryByRole('button', {name: 'Оплатить'})).toBeNull();
  expect(screen.getByRole('button', {name: 'История операций'})).toBeVisible();
  expect(JSON.parse(sessionStorage.getItem('botx.pending.payments')!)).toEqual({
    userId: '1', requestId: calls.find((c: Call): boolean => c.method === 'POST')?.body.requestId, kind: 'payment',
  });
  recover = true;
  await click('Проверить статус');
  expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method === 'POST')).toHaveLength(1);
});

it.each([[paid, 'Услуга оплачена'], [{...invoice, status: 'expired'}, 'Срок действия истёк'],
  [{...invoice, status: 'canceled'}, 'Счёт отменён']] as const)('locks a terminal invoice %s', async (value, heading): Promise<void> => {
  start('/payments/3', (): Response => Response.json(value));
  expect(await screen.findByRole('heading', {name: heading})).toBeVisible();
  expect(screen.queryByRole('button', {name: /оплат|отмен/i})).toBeNull();
});

it('requires a new confirmation after repricing and reconciles a concurrent payment', async (): Promise<void> => {
  let writes = 0;
  const updated = {...quote, rate: '1', feeMinor: '50', totalMinor: '5050', afterMinor: '322950', confirmation: 'new'};
  const calls = start('/payments/3', ({method, body}: Call): Response => {
    if (method === 'GET') return Response.json(writes === 2 ? paid : {...invoice, quote: writes === 1 ? updated : quote});
    writes++;
    return Response.json({requestId: body.requestId, kind: 'payment', status: 'rejected', createdAt,
      code: writes === 1 ? 'quote_changed' : 'payment_paid',
      quote: writes === 1 ? updated : {...updated, code: 'payment_paid'}}, {status: 409});
  });
  await pay();
  expect(await screen.findByText('50,50 BC')).toBeVisible();
  expect(writes).toBe(1);
  expect(screen.queryByRole('button', {name: 'Подтвердить оплату'})).toBeNull();
  await pay();
  expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
  expect(screen.queryByRole('button', {name: /оплат/i})).toBeNull();
  const bodies = calls.filter((c: Call): boolean => c.method === 'POST').map((c: Call) => c.body);
  expect(bodies[1]?.confirmation).toBe('new');
  expect(bodies[1]?.requestId).not.toBe(bodies[0]?.requestId);
});

it('blocks payment for a shortfall', async (): Promise<void> => {
  start('/payments/3', (): Response => Response.json({...invoice, quote: {
    ...quote, code: 'insufficient_funds', availableMinor: '5000', afterMinor: '0', shortfallMinor: '25',
  }}));
  expect(await screen.findByText('Не хватает 0,25 BC')).toBeVisible();
  expect(screen.queryByRole('button', {name: 'Оплатить'})).toBeNull();
});

it.each([false, true])('confirms a trimmed reward once and permits the next, lost reply=%s', async (lost): Promise<void> => {
  const reward = {
    sender: bot, recipient: {kind: 'user', id: customer.id}, amountMinor: '5000', message: 'Успехи',
    initiator: 'owner', initiatorId: '1', rate: '0', feeMinor: '0', totalMinor: '5000',
  };
  let available = 1250000;
  let today = 3000000;
  let saved: Response | undefined;
  let lookup = '';
  const items: object[] = [];
  const calls = start(ownerPath + '/wallet', ({path, method, body}: Call): Response => {
    if (path === ownerPath + '/wallet') return Response.json(account);
    if (path === '/recipients?q=%40student') return Response.json({items: [customer, {...bot, username: 'student_bot'}]});
    if (path === lookup && saved) return saved.clone();
    if (path !== ownerPath + '/rewards') throw Error(path);
    if (method === 'GET') return Response.json({...account, availableMinor: String(available), todayMinor: String(today),
      rewardRate: '0', enabled: true, items});
    const availableMinor = String(available);
    available -= 5000;
    today += 5000;
    const afterMinor = String(available);
    const operationId = String(items.length + 1);
    items.unshift({operationId, createdAt, amountMinor: '-5000', kind: 'reward', afterMinor, transfer: reward});
    lookup = '/requests/' + body.requestId;
    saved = Response.json({requestId: body.requestId, kind: 'reward', status: 'confirmed', createdAt, operationId,
      quote: {...reward, availableMinor, afterMinor, confirmation: 'confirmed'}});
    if (lost && items.length === 1) throw Error('lost');
    return saved.clone();
  });
  await click('Награды');
  expect(await screen.findByText('30 000,00 BC')).toBeVisible();
  expect(screen.queryByText(/лимит|квота/i)).toBeNull();
  for (const [index, balance] of ['12 450,00 BC', '12 400,00 BC'].entries()) {
    await click('Выдать награду');
    await selectCustomer();
    await enter(/Сумма награды/, '50');
    await enter(/За что/, index === 0 ? '\u0085' + reward.message + '\u0085' : reward.message);
    await click('Продолжить');
    expect.soft(screen.getByText(/Успехи/).textContent).toBe(reward.message);
    await click('Подтвердить награду');
    expect(await screen.findByRole('heading', {name: 'Награда выдана'})).toBeVisible();
    expect(screen.getByRole('button', {name: 'Открыть чек'})).toBeVisible();
    expect(sessionStorage.getItem('botx.pending.payments')).toBeNull();
    expect(items).toHaveLength(index + 1);
    expect(screen.getByText(balance)).toBeVisible();
    await click('К наградам');
  }
  expect(await screen.findByText('30 100,00 BC')).toBeVisible();
  await click('История наград');
  expect(await screen.findAllByText('Успехи')).toHaveLength(2);
  const writes = calls.filter((c: Call): boolean => c.method === 'POST');
  expect(writes).toHaveLength(2);
  expect(writes[0]?.body.reason).toBe(reward.message);
  expect(calls.filter((c: Call): boolean => c.path.startsWith('/requests/')).map((c: Call): string => c.path))
    .toEqual(lost ? ['/requests/' + writes[0]?.body.requestId] : []);
  expect(writes[1]?.body).toMatchObject({confirmed: true, expectedRate: '0', recipientId: '2', amountMinor: '5000', reason: 'Успехи'});
  expect(writes[1]?.body.requestId).not.toBe(writes[0]?.body.requestId);
});

const issuedReward = {
  sender: bot, recipient: {kind: 'user', id: customer.id}, amountMinor: '5000', message: 'За урок',
  initiator: 'owner', initiatorId: '1', rate: '0', feeMinor: '0', totalMinor: '5000',
};
const rewardEntry = {operationId: '8', createdAt, amountMinor: '-5000', kind: 'reward', afterMinor: '1245000', transfer: issuedReward};
const rewardPage = {...account, availableMinor: rewardEntry.afterMinor, rewardRate: '0', enabled: true, todayMinor: '5000', items: [rewardEntry]};

it('returns from a restored reward receipt to the issuing bot after clearing its pending marker', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.pending.payments', JSON.stringify({userId: '1', requestId, kind: 'reward'}));
  const calls = start('/balance', ({path}: Call): Response => {
    if (path === '/requests/' + requestId) return Response.json({
      requestId, kind: 'reward', status: 'confirmed', createdAt, operationId: rewardEntry.operationId,
      quote: {...issuedReward, availableMinor: account.availableMinor, afterMinor: rewardEntry.afterMinor, confirmation: 'confirmed'},
    });
    if (path === ownerPath + '/rewards') return Response.json(rewardPage);
    throw Error(path);
  });
  await screen.findByRole('heading', {name: 'Награда выдана'});
  expect(sessionStorage.getItem('botx.pending.payments')).toBeNull();
  await click('Назад');
  await waitFor((): void => expect(window.location.hash).toBe('#' + ownerPath + '/rewards'));
  expect(await screen.findByRole('heading', {name: 'Награды'})).toBeVisible();
  expect(calls.every((call: Call): boolean => call.method === 'GET')).toBe(true);
});

it('returns from the reward journal entry to the same page of the bot’s rewards', async (): Promise<void> => {
  start(ownerPath + '/rewards/history', ({path}: Call): Response => {
    if (path === ownerPath + '/rewards') return Response.json({
      ...rewardPage, nextCursor: '12',
      items: [{...rewardEntry, operationId: '12', transfer: {...issuedReward, message: 'За практику'}}],
    });
    if (path === ownerPath + '/rewards?cursor=12') return Response.json(rewardPage);
    if (path === '/operations/8?botId=31') return Response.json(rewardEntry);
    return Response.json({items: []});
  });
  await click('Следующая страница');
  await click(/За урок/);
  await screen.findByRole('heading', {name: 'Чек №8'});
  await click('Назад');
  await screen.findByRole('heading', {name: 'История наград'});
  expect(await screen.findByText('За урок')).toBeVisible();
  await click('Предыдущая страница');
  expect(await screen.findByText('За практику')).toBeVisible();
});

it('distinguishes the bot wallet history from the reward journal on its receipt', async (): Promise<void> => {
  start(ownerPath + '/rewards/history', ({path}: Call): Response => {
    if (path === ownerPath + '/rewards') return Response.json(rewardPage);
    if (path === '/operations/8?botId=31') return Response.json(rewardEntry);
    return Response.json({items: []});
  });
  await click(/За урок/);
  await click('История операций');
  await screen.findByRole('heading', {name: 'История операций'});
  expect(window.location.hash).toBe('#/wallet/history?botId=31');
});

it('opens the source bot reward journal after losing both the reply and the status check', async (): Promise<void> => {
  const calls = start(ownerPath + '/rewards/new', ({path, method}: Call): Response => {
    if (path === '/recipients?q=%40student') return Response.json({items: [customer]});
    if (path === ownerPath + '/rewards' && method === 'GET') return Response.json({
      ...account, rewardRate: '0', enabled: true, items: [], todayMinor: '0',
    });
    return Response.json({code: 'unavailable'}, {status: 503});
  });
  await selectCustomer();
  await enter(/Сумма награды/, '50');
  await enter(/За что/, 'Успехи');
  await click('Продолжить');
  await click('Подтвердить награду');
  await screen.findByText('Результат пока неизвестен');
  const marker = sessionStorage.getItem('botx.pending.payments')!;
  expect(JSON.parse(marker)).toEqual({userId: '1', requestId: expect.any(String), kind: 'reward'});
  await click('История наград');
  await screen.findByRole('heading', {name: 'История наград'});
  expect(window.location.hash).toBe('#' + ownerPath + '/rewards/history');
  expect(await screen.findByText(/Результат уточняется/)).toBeVisible();
  expect(screen.getByText('Игрок №' + customer.id + ' · 50,00 BC')).toBeVisible();
  expect(screen.queryByText('Пока нет наград')).toBeNull();
  await click('Назад');
  await screen.findByRole('heading', {name: 'Награды'});
  await screen.findByRole('button', {name: 'История наград'});
  expect(screen.queryByRole('button', {name: 'Выдать награду'})).toBeNull();
  await click('К проверке статуса');
  await screen.findByText('Результат пока неизвестен');
  await click('Назад');
  await screen.findByRole('heading', {name: 'Награды'});
  expect(window.location.hash).toBe('#' + ownerPath + '/rewards');
  expect(calls.some((call: Call): boolean => call.path === '/wallet/history')).toBe(false);
  expect(calls.filter((call: Call): boolean => call.method === 'POST')).toHaveLength(1);
  expect(sessionStorage.getItem('botx.pending.payments')).toBe(marker);
});

it('rounds a half minor fee upward and checks funds with the fee before confirming a reward', async (): Promise<void> => {
  start(ownerPath + '/rewards/new', ({path}: Call): Response => path === '/recipients?q=%40student'
    ? Response.json({items: [customer]}) : Response.json({...account, availableMinor: '100', rewardRate: '0.5',
      enabled: true, items: [], todayMinor: '0'}));
  await selectCustomer();
  await enter(/Сумма награды/, '1');
  await enter(/За что/, 'Тест');
  expect(await screen.findByText('Не хватает 0,01 BC')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
});

it.each([ownerPath + '/rewards/new', ownerPath + '/wallet', ownerPath + '/payment-requests/new', '/payments/3'])(
  'hides unauthorized actions at %s', async (path: string): Promise<void> => {
    const calls = start(path, (): Response => Response.json({code: 'forbidden'}, {status: 403}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Недостаточно прав.');
    expect(screen.queryByRole('button', {name: /выдать|оплатить|выставить|найти/i})).toBeNull();
    expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  });

it('marks a personal balance as last confirmed until the payment result is known', async (): Promise<void> => {
  const calls = start('/payments/3', ({path}: Call): Response => path === '/payments/3'
    ? Response.json({...invoice, quote}) : Response.json({code: 'unavailable'}, {status: 503}));
  await pay();
  await screen.findByText('Результат пока неизвестен');
  await click('К балансу');
  await screen.findByRole('heading', {name: 'Баланс'});
  expect(screen.queryByText('Доступно')).toBeNull();
  expect(screen.getByText('Последний подтверждённый баланс')).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method === 'POST')).toHaveLength(1);
});

it.each(['open', 'confirmation', 'late click'])('stops payment when an invoice expires at %s', async (step): Promise<void> => {
  vi.useFakeTimers({toFake: ['Date']});
  const now = Date.now();
  const expiresAt = new Date(now + 60_000).toISOString();
  const calls = start('/payments/3', (): Response => Date.now() < Date.parse(expiresAt)
    ? Response.json({...invoice, expiresAt, quote}) : Response.json({...invoice, expiresAt, status: 'expired'}));
  await screen.findByRole('button', {name: 'Оплатить'});
  if (step !== 'open') await click('Оплатить');
  vi.setSystemTime(Date.parse(expiresAt));
  if (step === 'late click') fireEvent.click(screen.getByRole('button', {name: 'Подтвердить оплату'}));
  else act((): void => {document.dispatchEvent(new Event('visibilitychange'));});
  expect(await screen.findByRole('heading', {name: 'Срок действия истёк'})).toBeVisible();
  expect(screen.queryByRole('button', {name: /Оплатить|Подтвердить|Отменить счёт/})).toBeNull();
  expect(calls.every(({method}) => method === 'GET')).toBe(true);
  expect(calls.filter(({path}) => path === '/payments/3')).toHaveLength(2);
});

it('requires an explicit payment retry after a read-only status check returns 404', async (): Promise<void> => {
  let writes = 0;
  const calls = start('/payments/3', ({path, body}: Call): Response => {
    if (path === '/payments/3') return Response.json({...invoice, quote});
    if (path.startsWith('/requests/')) return Response.json({code: 'not_found'}, {status: 404});
    if (++writes === 1) throw new TypeError('response lost');
    return receipt(body.requestId);
  });
  await pay();
  await click('Проверить статус');
  await screen.findByText('Результат пока неизвестен');
  expect(writes).toBe(1);
  await click('Повторить оплату');
  expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
  const sequence = calls.filter((c: Call): boolean => c.method === 'POST' || c.path.startsWith('/requests/'));
  expect(sequence.map((c: Call): string => c.path)).toEqual([
    '/payments/3/pay', '/requests/' + sequence[0]!.body.requestId, '/requests/' + sequence[0]!.body.requestId, '/payments/3/pay',
  ]);
  expect(sequence[0]).toEqual(sequence[3]);
});

it('does not invent a payment command after reload when the original key is missing', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.pending.payments', JSON.stringify({userId: '1', requestId, kind: 'payment'}));
  const calls = start('/payments/3', (): Response => Response.json({code: 'not_found'}, {status: 404}));
  await screen.findByText('Результат пока неизвестен');
  await click('Проверить статус');
  await waitFor((): void => expect(calls.filter((c: Call): boolean => c.path === '/requests/' + requestId)).toHaveLength(2));
  expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  expect(screen.queryByRole('button', {name: 'Оплатить'})).toBeNull();
});

it.each([false, true])('returns from a receipt to the invoice and keeps history separate, Telegram %s',
  async (telegram: boolean): Promise<void> => {
    let press: (() => void) | undefined;
    const back = {
      show: vi.fn(), hide: vi.fn(),
      onClick: (handler: () => void): void => {press = handler;},
      offClick: (): void => {press = undefined;},
    };
    const calls = start({url: '/#/balance', initData: 'signed', back: telegram ? back : undefined}, ({path}: Call): Response => {
      if (path === '/payments/3') return Response.json(paid);
      if (path === '/operations/7') return Response.json({operationId: paid.operationId, createdAt, amountMinor: '-5025',
        afterMinor: quote.afterMinor, kind: 'payment', transfer: quote});
      if (path === '/wallet/history') return Response.json({items: []});
      throw Error(path);
    });
    await click('Открыть счёт');
    await enter(/Номер или ссылка/, invoice.id);
    await click('Проверить счёт');
    await click('Открыть чек');
    await screen.findByRole('heading', {name: 'Чек №7'});
    if (telegram) act((): void => press!());
    else await click('Назад');
    await waitFor((): void => expect(window.location.hash).toBe('#/payments/3'));
    expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
    expect(calls.some(({path}: Call): boolean => path === '/wallet/history')).toBe(false);
    await click('Открыть чек');
    await click('История операций');
    expect(await screen.findByRole('heading', {name: 'История операций'})).toBeVisible();
    expect(window.location.hash).toBe('#/wallet/history');
    expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
  });

it('discards another account’s marker and opens the provider receipt in its own wallet', async (): Promise<void> => {
  sessionStorage.setItem('botx.pending.payments', JSON.stringify({userId: '1', requestId: crypto.randomUUID(), kind: 'payment'}));
  const calls = start('/payments/3', ({path}: Call): Response => {
    if (path === '/payments/3') return Response.json({...paid, balanceAfterMinor: undefined});
    if (path === '/operations/7?botId=31') return Response.json({operationId: '7', createdAt, amountMinor: '5000',
      afterMinor: '5050', kind: 'payment', transfer: quote});
    throw Error(path);
  }, false, '2');
  await screen.findByRole('heading', {name: 'Услуга оплачена'});
  expect(sessionStorage.getItem('botx.pending.payments')).toBeNull();
  expect(screen.queryByText('Остаток после операции')).toBeNull();
  await click('Открыть чек');
  expect(await screen.findByRole('heading', {name: 'Чек №7'})).toBeVisible();
  expect(calls.some((c: Call): boolean => c.path.includes('/requests/'))).toBe(false);
});

it('shows a refunded invoice and links the full player credit to the original payment without another debit', async (): Promise<void> => {
  const calls = start('/payments/3', ({path}: Call): Response => {
    if (path === '/payments/3') return Response.json({...paid, status: 'refunded', refundOperationId: refund.operationId});
    if (path === '/operations/8') return Response.json({...refund, transfer: {...refund.transfer, paymentId: invoice.id}});
    if (path === '/operations/7') return Response.json({operationId: paid.operationId, refundOperationId: refund.operationId,
      createdAt, amountMinor: '-5025', afterMinor: quote.afterMinor, kind: 'payment', transfer: quote});
    throw Error(path);
  });
  expect(await screen.findByRole('heading', {name: 'Платёж возвращён'})).toBeVisible();
  expect(screen.getByText('50,25 BC')).toBeVisible();
  expect(screen.queryByText('Остаток после операции')).toBeNull();
  expect(screen.queryByRole('button', {name: /Оплатить|Отменить счёт/})).toBeNull();
  await click('Открыть чек возврата');
  expect(await screen.findByText('Чек №8')).toBeVisible();
  expect(screen.getByText('Возвращено игроку').parentElement).toHaveTextContent('50,25 BC');
  expect(screen.getByText(/Возврат комиссии/).parentElement).toHaveTextContent('0,25 BC');
  expect(screen.getByText('Изменение баланса').parentElement).toHaveTextContent('50,25 BC');
  await click('Исходный чек №7');
  expect(await screen.findByText('Чек №7')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Чек возврата №8'})).toBeVisible();
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Платёж возвращён'})).toBeVisible();
  expect(calls.every((call: Call): boolean => call.method === 'GET')).toBe(true);
});

it('shows only the price debited from the bot for a refund without an invoice', async (): Promise<void> => {
  const entry = {...refund, amountMinor: '-5000', afterMinor: '1250000'};
  start('/wallet/history?botId=31', ({path}: Call): Response => {
    if (path === '/wallet/history?botId=31') return Response.json({items: [entry]});
    if (path === '/wallet/history?botId=31&kind=refund') return Response.json({items: [entry]});
    if (path === '/operations/8?botId=31') return Response.json(entry);
    throw Error(path);
  });
  expect(await screen.findByRole('button', {name: /Возврат · №8/})).toHaveTextContent('−50,00 BC');
  await click('Возвраты');
  await click(/Возврат · №8/);
  expect(await screen.findByText('Чек №8')).toBeVisible();
  expect(screen.getByText('Изменение баланса').parentElement).toHaveTextContent('−50,00 BC');
  expect(screen.getByText('Возвращено игроку').parentElement).toHaveTextContent('50,25 BC');
  expect(screen.queryByText('Счёт')).toBeNull();
});

it('rejects a refund that excludes the original fee from the player credit', async (): Promise<void> => {
  start('/operations/8', (): Response => Response.json({...refund, amountMinor: invoice.amountMinor}));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось получить данные/);
  expect(screen.queryByText('Чек №8')).toBeNull();
});

it('recovers creation through the nonfinancial request endpoint without creating a duplicate invoice', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.pending.payments', JSON.stringify({userId: '1', requestId, kind: 'payment_create'}));
  const calls = start(ownerPath + '/payment-requests/new', (): Response => Response.json({
    requestId, kind: 'payment_create', status: 'confirmed', createdAt, payment: invoice,
  }));
  expect(await screen.findByRole('heading', {name: 'Счёт выставлен'})).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.path !== '/wallet')).toEqual([
    {path: '/payments/requests/' + requestId, method: 'GET', body: {}},
  ]);
});

it('uses the exact configured decimal rate for payment previews and consent', async (): Promise<void> => {
  const value = {...quote, rate: '00.50'};
  const calls = start('/payments/3', ({method, body}: Call): Response => method === 'POST'
    ? Response.json({requestId: body.requestId, kind: 'payment', status: 'confirmed', createdAt, quote: value, operationId: '9'})
    : Response.json({...invoice, quote: value}));
  expect(await screen.findByText('50,25 BC')).toBeVisible();
  await pay();
  expect(await screen.findByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method === 'POST')).toHaveLength(1);
});

it('reprices a reward without losing the form and requires fresh consent', async (): Promise<void> => {
  let writes = 0;
  const reward = {
    sender: bot, recipient: {kind: 'user', id: customer.id}, amountMinor: '5000', message: 'Успехи',
    initiator: 'owner', initiatorId: '1', ...price, rate: '00.50', availableMinor: '1250000', afterMinor: '1244975',
    confirmation: 'validated',
  };
  const calls = start(ownerPath + '/rewards/new', ({path, method, body}: Call): Response => {
    if (path === '/recipients?q=%40student') return Response.json({items: [customer]});
    if (method === 'GET') return Response.json({...account, rewardRate: writes ? reward.rate : '0',
      enabled: true, todayMinor: '0', items: []});
    const result = {requestId: body.requestId, kind: 'reward', createdAt};
    if (++writes === 1) return Response.json({...result, status: 'rejected', code: 'quote_changed',
      quote: {...reward, code: 'quote_changed'}}, {status: 409});
    return Response.json({...result, status: 'confirmed', quote: reward, operationId: '7'});
  });
  await selectCustomer();
  await enter(/Сумма награды/, '50');
  await enter(/За что/, reward.message);
  await click('Продолжить');
  await click('Подтвердить награду');
  expect(await screen.findByText('50,25 BC')).toBeVisible();
  expect(screen.queryByRole('button', {name: 'Подтвердить награду'})).toBeNull();
  expect(writes).toBe(1);
  await click('Продолжить');
  await click('Подтвердить награду');
  expect(await screen.findByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  const commands = calls.filter((c: Call): boolean => c.method === 'POST');
  expect(commands.map((c: Call) => c.body.expectedRate)).toEqual(['0', '00.50']);
  expect(commands[0]?.body.requestId).not.toBe(commands[1]?.body.requestId);
});

it('does not offer issuance for a disabled reward policy', async (): Promise<void> => {
  start(ownerPath + '/rewards/new', (): Response => Response.json({...account, todayMinor: '0', rewardRate: '0',
    enabled: false, items: []}));
  expect(await screen.findByText('Выдача наград временно отключена.')).toBeVisible();
  expect(screen.queryByRole('button', {name: /Найти|Выдать|Продолжить/})).toBeNull();
});

it('opens an invoice from the balance by number and rejects foreign links without navigating', async (): Promise<void> => {
  const calls = start('/balance', ({path}: Call): Response => path === '/payments/3' ? Response.json({...invoice, quote}) :
    Response.json({code: 'not_found'}, {status: 404}));
  await click('Открыть счёт');
  for (const value of ['https://other.invalid/#/payments/3', 'javascript:alert(1)', '0',
    '9223372036854775808', window.location.origin + '/#/payments/3?pay=true']) {
    await enter(/Номер или ссылка/, value);
    expect(screen.getByRole('button', {name: 'Проверить счёт'})).toBeDisabled();
  }
  expect(calls.every((c: Call): boolean => c.path === '/wallet')).toBe(true);
  await enter(/Номер или ссылка/, '123');
  await click('Проверить счёт');
  expect(await screen.findByRole('alert')).toHaveTextContent('Данные недоступны');
  await click('Назад');
  await click('Открыть счёт');
  await enter(/Номер или ссылка/, '3');
  await click('Проверить счёт');
  expect(await screen.findByText(invoice.purpose)).toBeVisible();
  expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
});

it('reads another invoice through its own link while an unrelated reward remains unknown', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  const marker = JSON.stringify({userId: '1', requestId, kind: 'reward'});
  sessionStorage.setItem('botx.pending.payments', marker);
  const calls = start('/balance', ({path}: Call): Response => path === '/payments/3' ? Response.json({...invoice, quote}) :
    Response.json({code: 'not_found'}, {status: 404}));
  await screen.findByText('Результат пока неизвестен');
  expect(screen.queryByRole('button', {name: 'История операций'})).toBeNull();
  expect(screen.queryByText(/Сверить операции/)).toBeNull();
  await click('К балансу');
  await click('Открыть счёт');
  await enter(/Номер или ссылка/, window.location.origin + window.location.pathname + '#/payments/3');
  await click('Проверить счёт');
  expect(await screen.findByText(invoice.purpose)).toBeVisible();
  expect(screen.queryByRole('button', {name: 'Оплатить'})).toBeNull();
  expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  expect(sessionStorage.getItem('botx.pending.payments')).toBe(marker);
});

it('keeps an incoming invoice readable on reload with an unrelated pending reward', async (): Promise<void> => {
  const marker = JSON.stringify({userId: '1', requestId: crypto.randomUUID(), kind: 'reward'});
  sessionStorage.setItem('botx.pending.payments', marker);
  const calls = start('/payments/3', ({path}: Call): Response => path === '/payments/3' ? Response.json({...invoice, quote}) :
    Response.json({code: 'not_found'}, {status: 404}));
  expect(await screen.findByText(invoice.purpose)).toBeVisible();
  expect(screen.queryByRole('button', {name: 'Оплатить'})).toBeNull();
  await click('Проверить статус');
  await screen.findByText('Результат пока неизвестен');
  expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  expect(sessionStorage.getItem('botx.pending.payments')).toBe(marker);
});

it('normalizes the invoice purpose before issue and accepts the corresponding stored result', async (): Promise<void> => {
  const purpose = 'Урок\u0085английского';
  const calls = start(ownerPath + '/payment-requests/new', ({path, body}: Call): Response => {
    if (path === ownerPath + '/wallet') return Response.json(account);
    if (path === '/recipients?q=%40student') return Response.json({items: [customer]});
    if (path === ownerPath + '/payment-requests') return Response.json({
      kind: 'payment_create', status: 'confirmed', requestId: body.requestId, createdAt,
      payment: {...invoice, purpose, payer: {kind: 'user', id: customer.id}, expiresAt: body.expiresAt},
    });
    throw Error(path);
  });
  await selectCustomer();
  await enter(/Сумма/, '50');
  await enter(/Назначение/, '\u0085 ' + purpose + ' \u0085');
  await click('Создать счёт');
  expect(await screen.findByRole('heading', {name: 'Счёт выставлен'})).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method === 'POST')).toMatchObject([{body: {purpose}}]);
  expect(sessionStorage.getItem('botx.pending.payments')).toBeNull();
});

it.each([true, false])('disables whitespace-only text using the server character set, reward=%s', async (reward): Promise<void> => {
  start(ownerPath + (reward ? '/rewards/new' : '/payment-requests/new'), ({path}: Call): Response =>
    path === '/recipients?q=%40student' ? Response.json({items: [customer]}) :
      Response.json({...account, rewardRate: '0', enabled: true, todayMinor: '0', items: []}));
  await selectCustomer();
  await enter(/Сумма/, '50');
  const label = reward ? /За что/ : /Назначение/;
  await enter(label, '\u0085\u00a0\u3000\u0085');
  const action = screen.getByRole('button', {name: reward ? 'Продолжить' : 'Создать счёт'});
  expect(action).toBeDisabled();
  await enter(label, '\ufeff');
  expect(action).toBeEnabled();
});
