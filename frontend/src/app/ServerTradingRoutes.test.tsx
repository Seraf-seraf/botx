import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';
import type {ExecutionQuote, PersonalReceipt, TradeSide} from '../shared/data/contracts';
import {validQuote} from '../shared/data/trading-client';

const scroll = HTMLElement.prototype.scrollTo;
const issuedAt = '2026-12-27T13:16:00Z';
const expiresAt = '2026-12-27T13:16:03Z';
const deadline = '2027-01-10T13:16:00Z';
const marketId = '9007199254740993';
const adminMarket = '/admin/markets/' + marketId;
const quoteId = '00000000-0000-4000-8000-000000000001';
const published = {
  marketId,
  botId: '4',
  ticker: 'REAL',
  username: 'real_bot',
  status: 'open',
  revision: '2',
  pricingModel: 'amm',
  virtualSharesAtOpen: '200',
  spreadPercent: '10',
  asOf: issuedAt,
  issuedQuantity: '100',
  priceMinor: '24800',
  capitalizationMinor: '2480000',
  turnoverMinor: '12500',
  N: '2',
  Q: '5',
  T24h: '10',
  U24h: '3',
  activityTrusted: true,
  sourceStatus: 'stale',
  dataStatus: 'stale',
  tradingEnabled: true,
  tradingStatus: 'listed',
  marketRevision: '2',
  serverTime: issuedAt,
  buyEnabled: true,
  sellEnabled: true,
  availableToBuy: '95',
};
function quote(side: TradeSide, quantity: string = '3', price: string = '24800', id: string = quoteId): ExecutionQuote {
  const gross = BigInt(quantity) * BigInt(price);
  const fee = gross / 10n;
  return {
    marketId,
    ticker: 'REAL',
    quantity,
    side,
    quoteId: id,
    issuedAt,
    serverTime: issuedAt,
    expiresAt,
    state: 'active',
    marketRevision: '2',
    policyRevision: '3',
    version: 'PriceStrategyV3',
    priceBasis: 'average',
    spreadPercent: '10',
    beforePriceMinor: price,
    afterPriceMinor: price,
    priceMinor: price,
    grossMinor: String(gross),
    rate: '10',
    feeMinor: String(fee),
    netMinor: String(side === 'buy' ? gross + fee : gross - fee),
    availableMinor: '328000',
    positionQuantity: side === 'buy' ? '0' : '3',
    reserveQuantity: '95',
  };
}

function receipt(side: TradeSide, price: string = '24800', id: string = quoteId): PersonalReceipt {
  const terms = quote(side, '3', price, id);
  return {
    ...terms,
    id: '84',
    operationId: '155',
    executionMode: 'fixed',
    quotedGrossMinor: terms.grossMinor,
    quotedFeeMinor: terms.feeMinor,
    quotedNetMinor: terms.netMinor,
    executedAt: issuedAt,
    costMinor: side === 'buy' ? terms.netMinor : '0',
    realizedMinor: '0',
    positionQuantity: side === 'buy' ? '3' : '0',
    reserveQuantity: side === 'buy' ? '92' : '98',
    balanceMinor: String(328000n + BigInt(terms.netMinor) * (side === 'buy' ? -1n : 1n)),
  };
}

interface Call {
  path: string;
  method: string;
  body: Record<string, unknown>;
}
type Reply = (call: Call) => Response | Promise<Response>;
function start(path: string, reply: Reply, admin = false, user = '1'): Call[] {
  const calls: Call[] = [];
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {initData: 'signed', platform: 'web'}});
  vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
    if (input.endsWith('/auth/telegram'))
      return Response.json({accessToken: 'secret', user: {id: user, roles: admin ? ['admin', 'player'] : ['player']}});
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret');
    const call: Call = {
      path: input.slice('/api/v1'.length),
      method: init.method!,
      body: init.body ? JSON.parse(String(init.body)) : {},
    };
    calls.push(call);
    if (call.path === '/wallet')
      return Response.json({availableMinor: '328000', lockedMinor: '0', granted: true, ready: true});
    if (call.path === '/dividends/markets/' + marketId) return Response.json({enabled: false, latest: null});
    if (call.path.startsWith('/trade/quotes?marketId=')) return Response.json(null);
    if (call.path === '/trade/preview') {
      const response = await reply({...call, path: '/trade/quotes'});
      const body = await response.json() as Record<string, unknown>;
      return Response.json({...body, quoteId: undefined, expiresAt: undefined, state: undefined,
        serverTime: new Date().toISOString()}, {status: response.status});
    }
    if (call.path.includes('/history?range=')) {
      return Response.json({
        marketId,
        range: '1d',
        asOf: issuedAt,
        points: [{revision: '2', asOf: issuedAt, priceMinor: '24800'}],
      });
    }
    return reply(call);
  });
  window.location.hash = '#' + path;
  render(<App />);
  return calls;
}
async function click(name: string | RegExp): Promise<void> {
  fireEvent.click(await screen.findByRole('button', {name}));
}
async function fixPrice(): Promise<void> {
  await click('Зафиксировать цену на 3 секунды');
  const confirm = await screen.findByRole('button', {name: /Подтвердить (покупку|продажу)/});
  await waitFor((): void => expect(confirm).toBeEnabled());
}
afterEach((): void => {
  HTMLElement.prototype.scrollTo = scroll;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.location.hash = '';
});

it.each([
  ['buy', 'Купить', '26000', '858,00 BC', '2 422,00 BC'],
  ['sell', 'Продать', '24000', '648,00 BC', '3 928,00 BC'],
] as const)(
  'executes the fixed %s quote and opens the personal receipt',
  async (side, action, price, net, balance): Promise<void> => {
    const requests: Record<string, unknown>[] = [];
    const completed = receipt(side, price);
    const calls = start('/asset/' + marketId, ({path, body}: Call): Response => {
      if (path === '/trade/quotes') {
        expect(body).toMatchObject({marketId, side, quantity: '3'});
        return Response.json(quote(side, '3', price));
      }
      if (path === '/trades') {
        requests.push(body);
        return Response.json({
          requestId: body.requestId,
          kind: 'trade',
          status: 'confirmed',
          createdAt: issuedAt,
          receipt: completed,
        });
      }
      if (path === '/trades/84') return Response.json(completed);
      if (path === '/portfolio')
        return Response.json({
          availableMinor: completed.balanceMinor,
          valueMinor: '0',
          costMinor: '0',
          unrealizedMinor: '0',
          realizedMinor: '0',
          items: [],
        });
      return Response.json(published);
    });
    await click(action);
    await fixPrice();
    await click(/Подтвердить (покупку|продажу)/);
    expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
    expect((await screen.findAllByText(net)).length).toBeGreaterThan(0);
    expect(requests).toHaveLength(1);
    expect(screen.getByText('REAL')).toBeInTheDocument();
    expect((await screen.findAllByText((_, element): boolean => element?.textContent?.trim() === '3 шт.')).length).toBeGreaterThan(0);
    expect(screen.getByText(balance)).toBeInTheDocument();
    expect(requests[0]).toMatchObject({quoteId, allowSlippage: false});
    expect(calls.filter((call: Call): boolean => call.path === '/wallet').length).toBeGreaterThan(1);
    fireEvent.click(screen.getByRole('link', {name: 'В портфель'}));
    expect(await screen.findByRole('heading', {name: 'Портфель'})).toBeInTheDocument();
    expect(screen.getByText('Оценка по текущим котировкам')).toBeInTheDocument();
    expect(screen.getByText(balance)).toBeInTheDocument();
  },
);

it('renders the complete 422 calculation, validates whole quantity and ignores stale previews', async (): Promise<void> => {
  let finish!: (response: Response) => void;
  const late = new Promise<Response>((resolve): void => {
    finish = resolve;
  });
  const calls = start('/asset/' + marketId + '/buy', ({body}: Call): Response | Promise<Response> => {
    if (body.quantity === '3') return late;
    return Response.json(
      {...quote('buy', '14'), quoteId: undefined, expiresAt: undefined, code: 'insufficient_funds'},
      {status: 422},
    );
  });
  const input = await screen.findByLabelText('Количество акций');
  await waitFor((): void => {
    expect(calls.some(({body}: Call): boolean => body.quantity === '3')).toBe(true);
  });
  fireEvent.change(input, {target: {value: '1.5'}});
  expect(await screen.findByText(/целое число/)).toBeInTheDocument();
  fireEvent.change(input, {target: {value: '14'}});
  expect(await screen.findByText(/Не хватает 539,20 BC/)).toBeInTheDocument();
  expect(screen.getByText('3 819,20 BC')).toBeInTheDocument();
  await act(async (): Promise<void> => {
    finish(Response.json(quote('buy')));
  });
  expect(screen.getByText('Средняя цена акции')).toBeInTheDocument();
  expect(screen.getByText('Цена после сделки')).toBeInTheDocument();
  expect(screen.getByText('Цена после сделки')).toBeInTheDocument();
  expect(screen.getByText(/Не хватает 539,20 BC/)).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'Подтвердить покупку'})).toBeNull();
  expect(calls.filter((call: Call): boolean => call.path === '/trades')).toHaveLength(0);
});

it('validates rounded average package prices without floating point arithmetic', (): void => {
  const valid = {...quote('buy'), grossMinor: '74401', feeMinor: '7440', netMinor: '81841'};
  expect(validQuote(valid)).toBe(true);
  expect(validQuote({...valid, grossMinor: '74402', netMinor: '81842'})).toBe(false);
});

it.each([
  ['insufficient_shares', 'У вас нет акций для продажи.'],
  ['insufficient_reserve', 'В системном резерве недостаточно BC'],
])('blocks an unsatisfied sale %s', async (code, message): Promise<void> => {
  start(
    '/asset/' + marketId + '/sell',
    (): Response => Response.json({
      ...quote('sell'), quoteId: undefined, expiresAt: undefined, code,
      ...(code === 'insufficient_shares' ? {positionQuantity: '0', priceMinor: '0', grossMinor: '0',
        feeMinor: '0', netMinor: '0', rate: '', priceBasis: undefined} : {}),
    }, {status: 422}),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(message!);
  expect(screen.queryByRole('button', {name: /Указать/})).toBeNull();
  expect(screen.queryByRole('button', {name: 'Подтвердить продажу'})).toBeNull();
});

it('shows the remaining shares on rejection and recalculates without selling automatically', async (): Promise<void> => {
  const calls = start('/asset/' + marketId + '/sell', ({body}: Call): Response => {
    const q = {...quote('sell', String(body.quantity)), positionQuantity: '2'};
    if (q.quantity === '2') return Response.json(q);
    return Response.json({
      ...q, quoteId: undefined, expiresAt: undefined, code: 'insufficient_shares',
      priceMinor: '0', grossMinor: '0', feeMinor: '0', netMinor: '0', rate: '', priceBasis: undefined,
    }, {status: 422});
  });
  await screen.findByRole('button', {name: 'Зафиксировать цену на 3 секунды'});
  expect(screen.getByLabelText('Количество акций')).toHaveValue('2');
  expect(screen.queryByRole('alert')).toBeNull();
  await click('Увеличить количество');
  expect(await screen.findByRole('alert')).toHaveTextContent('Доступно для продажи: 2 шт.');
  await click('Указать 2 шт.');
  expect(await screen.findByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
  await fixPrice();
  expect(await screen.findByRole('button', {name: 'Подтвердить продажу'})).toBeEnabled();
  expect(screen.getByLabelText('Количество акций')).toHaveValue('2');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls.some(({path}: Call): boolean => path === '/trades')).toBe(false);
});

it('retries a failed preview for the edited quantity without issuing a quote', async (): Promise<void> => {
  let available = false;
  const calls = start('/asset/' + marketId + '/buy', ({body}: Call): Response => {
    if (!available) throw TypeError('offline');
    return Response.json(quote('buy', String(body.quantity)));
  });
  fireEvent.change(await screen.findByLabelText('Количество акций'), {target: {value: '5'}});
  await screen.findByRole('alert');
  available = true;
  await click('Повторить расчёт');
  expect(await screen.findByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
  expect(screen.getByLabelText('Количество акций')).toHaveValue('5');
  expect(calls.filter(({method}) => method === 'POST').map(({path}) => path)).toEqual(['/trade/preview', '/trade/preview']);
});
it.each([['24000', '−24,00 BC', '−21,60 BC'], ['25000', '+6,00 BC', '+5,40 BC']])(
  'shows actual sale proceeds less the quote at %s', async (price, gross, net): Promise<void> => {
    const sale = {...receipt('sell', price), executionMode: 'market', quotedGrossMinor: '74400',
      quotedFeeMinor: '7440', quotedNetMinor: '66960'};
    start('/trades/84', (): Response => Response.json(sale));
    expect((await screen.findByText('Отклонение стоимости')).parentElement).toHaveTextContent(gross!);
    expect(screen.getByText('Изменение итоговой суммы').parentElement).toHaveTextContent(net!);
  });
it('requires a new quote and a separate confirmation after expiry', async (): Promise<void> => {
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'Date', 'performance']});
  vi.setSystemTime(new Date('2029-01-03T00:00:00Z'));
  const nextId = '00000000-0000-4000-8000-000000000002';
  const completed = receipt('buy', '25000', nextId);
  let refreshed = false;
  const calls = start('/asset/' + marketId + '/buy', ({path, body}: Call): Response => {
    if (path === '/trade/quotes') return Response.json(refreshed ? quote('buy', '3', '25000', nextId) : quote('buy'));
    if (path === '/trades') return Response.json({requestId: body.requestId, kind: 'trade', status: 'confirmed',
      createdAt: issuedAt, receipt: completed});
    return Response.json(completed);
  });
  await fixPrice();
  expect(await screen.findByRole('button', {name: 'Подтвердить покупку'})).toBeEnabled();
  await act(async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(3_100);
  });
  expect(screen.queryByRole('button', {name: 'Подтвердить покупку'})).toBeNull();
  expect(screen.queryByRole('button', {name: 'Исполнить по текущей цене'})).toBeNull();
  expect(calls.filter((call: Call): boolean => call.path === '/trade/quotes')).toHaveLength(1);
  expect(calls.some((call: Call): boolean => call.path === '/trades')).toBe(false);
  refreshed = true;
  await click('Вернуться к расчёту');
  await screen.findByRole('button', {name: 'Зафиксировать цену на 3 секунды'});
  expect(calls.filter((call: Call): boolean => call.path === '/trade/quotes')).toHaveLength(1);
  await fixPrice();
  expect(screen.getByText('К списанию').parentElement).toHaveTextContent('825,00 BC');
  const issued = calls.filter((call: Call): boolean => call.path === '/trade/quotes');
  expect(issued).toHaveLength(2);
  expect(issued[1]!.body.requestId).not.toEqual(issued[0]!.body.requestId);
  expect(calls.some((call: Call): boolean => call.path === '/trades')).toBe(false);
  await click('Подтвердить покупку');
  expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
  const executions = calls.filter((call: Call): boolean => call.path === '/trades');
  expect(executions).toHaveLength(1);
  expect(executions[0]!.body).toMatchObject({quoteId: nextId, allowSlippage: false});
});

it('returns a server-expired sale to calculation only on request', async (): Promise<void> => {
  const calls = start('/asset/' + marketId + '/sell', ({path, body}: Call): Response => {
    if (path === '/trade/quotes') return Response.json(quote('sell'));
    return Response.json({requestId: body.requestId, kind: 'trade', status: 'rejected',
      createdAt: expiresAt, code: 'quote_expired'}, {status: 409});
  });
  await fixPrice();
  await click('Подтвердить продажу');
  await screen.findByText('Срок фиксации истёк. Зафиксируйте цену заново.');
  expect(calls.filter(({path}: Call): boolean => path === '/trade/preview')).toHaveLength(1);
  expect(screen.queryByRole('button', {name: 'Подтвердить продажу'})).toBeNull();
  await click('Вернуться к расчёту');
  await screen.findByRole('button', {name: 'Зафиксировать цену на 3 секунды'});
  expect(calls.filter(({path}: Call): boolean => path === '/trade/preview')).toHaveLength(2);
  expect(calls.filter(({path}: Call): boolean => path === '/trades')).toHaveLength(1);
  expect(sessionStorage.getItem('botx.pending.trading')).toBeNull();
});

it('recovers the committed result by key without submitting a second order', async (): Promise<void> => {
  let requestId = '';
  const done = receipt('buy');
  const calls = start('/asset/' + marketId + '/buy', ({path, body}: Call): Response => {
    if (path === '/trade/quotes') return Response.json(quote('buy'));
    if (path === '/trades') {
      requestId = String(body.requestId);
      expect(JSON.stringify(sessionStorage)).not.toContain(quoteId);
      throw new Error('dropped response');
    }
    if (path === '/requests/' + requestId)
      return Response.json({requestId, kind: 'trade', status: 'confirmed', createdAt: issuedAt, receipt: done});
    return Response.json(done);
  });
  await fixPrice();
  await click('Подтвердить покупку');
  expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
  expect(calls.filter(({path}: Call): boolean => path === '/trades')).toHaveLength(1);
  expect(sessionStorage.length).toBe(0);
});

it.each(['buy', 'sell'] as const)('checks a missing %s without execution and cancels before recalculation',
  async (side: TradeSide): Promise<void> => {
    const calls = start('/asset/' + marketId + '/' + side, ({path, body}: Call): Response => {
      if (path === '/trade/quotes') return Response.json(quote(side, String(body.quantity)));
      if (path === '/trade/quotes/cancel') return Response.json({...quote(side, '1'), state: 'canceled'});
      if (path === '/trades') throw Error('connection lost');
      return Response.json({code: 'not_found'}, {status: 404});
    });
    fireEvent.change(await screen.findByLabelText('Количество акций'), {target: {value: '1'}});
    await fixPrice();
    await click(/Подтвердить (покупку|продажу)/);
    await click('Проверить результат');
    await screen.findByRole('button', {name: 'Отменить фиксацию и пересчитать'});
    expect(screen.getByText(/1 шт. · По расчёту с комиссией/)).toBeVisible();
    const writes = (): Call[] => calls.filter(({method, path}): boolean => method === 'POST' && path !== '/trade/preview');
    expect(writes().map(({path}) => path)).toEqual(['/trade/quotes', '/trades']);
    expect(sessionStorage.getItem('botx.pending.trading')).toContain(writes()[1]!.body.requestId);
    await click('Отменить фиксацию и пересчитать');
    await screen.findByRole('button', {name: 'Зафиксировать цену на 3 секунды'});
    expect(writes().map(({path}) => path)).toEqual(['/trade/quotes', '/trades', '/trade/quotes/cancel']);
    expect(writes()[2]!.body).toEqual({quoteId});
    expect(screen.getByLabelText('Количество акций')).toHaveValue('1');
    expect(sessionStorage.getItem('botx.pending.trading')).toBeNull();
  });
it('opens the receipt when the original trade wins the cancellation race', async (): Promise<void> => {
  let executed = false;
  const calls = start('/asset/' + marketId + '/buy', ({path}: Call): Response => {
    if (path === '/trade/quotes') return Response.json(quote('buy'));
    if (path === '/trades') throw Error('lost');
    if (path === '/trade/quotes/cancel') {
      executed = true;
      return Response.json({...quote('buy'), state: 'executed'});
    }
    if (path.startsWith('/requests/')) return executed
      ? Response.json({requestId: path.slice('/requests/'.length), kind: 'trade', status: 'confirmed',
          createdAt: issuedAt, receipt: receipt('buy')})
      : Response.json({code: 'not_found'}, {status: 404});
    return Response.json(receipt('buy'));
  });
  await fixPrice();
  await click('Подтвердить покупку');
  await click('Отменить фиксацию и пересчитать');
  expect(await screen.findByText(/Чек №84/)).toBeVisible();
  expect(calls.filter(({path}) => path === '/trades')).toHaveLength(1);
});
it('marks the old balance after returning from an order with no receipt', async (): Promise<void> => {
  const calls = start('/asset/' + marketId + '/buy', ({path}: Call): Response => {
    if (path === '/trade/quotes') return Response.json(quote('buy'));
    return Response.json({code: 'unavailable'}, {status: 503});
  });
  await fixPrice();
  await click('Подтвердить покупку');
  await screen.findByRole('button', {name: 'Проверить результат'});
  await click('Назад');
  await screen.findByRole('heading', {name: 'Баланс'});
  expect(screen.queryByText('Доступно')).toBeNull();
  expect(screen.getByText('Последний подтверждённый баланс')).toBeVisible();
  expect(calls.filter(({path}: Call): boolean => path === '/trades')).toHaveLength(1);
});

it('checks a persisted key on reopen without reconstructing a lost order', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.pending.trading', JSON.stringify({userId: '1', requestId}));
  let known = false;
  const calls = start('/balance', ({path}: Call): Response => {
    if (path === '/requests/' + requestId)
      return known
        ? Response.json({requestId, kind: 'trade', status: 'confirmed', createdAt: issuedAt, receipt: receipt('buy')})
        : Response.json({code: 'not_found'}, {status: 404});
    return Response.json(receipt('buy'));
  });
  expect(await screen.findByText(/Результат пока неизвестен/)).toBeInTheDocument();
  expect(calls.some(({path}: Call): boolean => path === '/requests/' + requestId)).toBe(true);
  known = true;
  await click('Проверить результат');
  expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
  expect(sessionStorage.length).toBe(0);
});

it('reads a recovered V2 rejection by its persisted key without enabling V2 execution', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.pending.trading', JSON.stringify({userId: '1', requestId}));
  const oldQuote = {...quote('buy'), version: 'PriceStrategyV2', priceBasis: 'unit', spreadPercent: undefined};
  expect(validQuote(oldQuote)).toBe(false);
  let known = false;
  const calls = start('/balance', ({path}: Call): Response => {
    if (path === '/requests/' + requestId) return known
      ? Response.json({requestId, kind: 'trade', status: 'rejected', createdAt: issuedAt, code: 'quote_changed', quote: oldQuote})
      : Response.json({code: 'not_found'}, {status: 404});
    return Response.json(receipt('buy'));
  });
  expect(await screen.findByText(/Результат пока неизвестен/)).toBeInTheDocument();
  known = true;
  await click('Проверить результат');
  expect(await screen.findByText(/Команда отклонена/)).toBeInTheDocument();
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
  expect(sessionStorage.length).toBe(0);
});

it('drops another account’s pending key and does not request admin data for a player', async (): Promise<void> => {
  sessionStorage.setItem('botx.pending.trading', JSON.stringify({userId: '11', requestId: crypto.randomUUID()}));
  const calls = start(adminMarket, (): Response => Response.json({}));
  expect(await screen.findByRole('link', {name: 'Биржа'})).toBeInTheDocument();
  expect(calls.every(({path}: Call): boolean => path === '/wallet')).toBe(true);
  expect(sessionStorage.length).toBe(0);
});

it('distinguishes an empty position from the available shares and links to this bot’s news', async (): Promise<void> => {
  start('/asset/' + marketId, (): Response => Response.json({...published, ownQuantity: '0'}));
  expect(await screen.findByText('Ваши акции')).toBeInTheDocument();
  expect(screen.getByText('0 шт.')).toBeInTheDocument();
  expect(screen.getByText('Доступно к покупке: 95 шт.')).toBeInTheDocument();
  expect(screen.getByRole('link', {name: /Новости @real_bot/})).toHaveAttribute('href', '#/news?botId=4&origin=%2Fasset%2F' + marketId);
});

it('shows one continuation action for an active personal quote', async (): Promise<void> => {
  start('/asset/' + marketId, (): Response => Response.json({...published, ownQuantity: '0',
    availableToSell: '0', hasActiveQuote: true}));
  expect(await screen.findByRole('button', {name: 'Продолжить сделку'})).toBeEnabled();
  expect(screen.queryByRole('button', {name: 'Купить'})).toBeNull();
  expect(screen.queryByRole('button', {name: 'Продать'})).toBeNull();
  expect(screen.getByText('У вас есть незавершённая котировка.')).toBeInTheDocument();
});

it('allows a sale but never a buy during sell-only and supports an aggregate operation with two players', async (): Promise<void> => {
  let closed = false;
  start(
    '/asset/' + marketId,
    (): Response =>
      Response.json({
        ...published,
        deadline,
        buyEnabled: false,
        availableToBuy: '0',
        tradingStatus: closed ? 'settled' : 'sell_only',
        ownQuantity: closed ? '0' : '3',
        sellRate: closed ? undefined : '7.5',
        buyoutReceiptId: closed ? '37' : undefined,
        sellEnabled: !closed,
        tradingEnabled: !closed,
        T24h: '1',
        U24h: '2',
        serverTime: closed ? deadline : issuedAt,
      }),
  );
  expect(await screen.findByRole('button', {name: 'Купить'})).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Продать'})).toBeEnabled();
  expect(screen.getByText(/Доступно к покупке: 0/)).toBeInTheDocument();
  expect(screen.getByText(/комиссия продажи 7,5%/)).toBeInTheDocument();
  expect(screen.getByText('3 шт.')).toBeInTheDocument();
  expect(screen.getByText('744,00 BC')).toBeInTheDocument();
  closed = true;
  fireEvent.focus(window);
  await waitFor((): void => {
    expect(screen.getByRole('button', {name: 'Продать'})).toBeDisabled();
  });
  expect(screen.getByRole('link', {name: 'Чек выкупа'})).toHaveAttribute('href', '#/trades/37');
});

it('does not extend the sale deadline when the last refresh fails', async (): Promise<void> => {
  vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
  let online = true;
  start('/asset/' + marketId, (): Response => {
    if (!online) return Response.json({code: 'unavailable'}, {status: 503});
    return Response.json({
      ...published,
      deadline,
      buyEnabled: false,
      availableToBuy: '0',
      tradingStatus: 'sell_only',
      serverTime: new Date(Date.parse(deadline) - 10_000).toISOString(),
    });
  });
  await act(async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  });
  const sell = screen.getByRole('button', {name: 'Продать'});
  expect(sell).toBeEnabled();
  await act(async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(8_000);
    online = false;
    fireEvent.focus(window);
  });
  expect(screen.getByRole('alert')).toHaveTextContent('Показаны последние полученные значения');
  await act(async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(sell).toBeDisabled();
});

it('rejects a malformed boolean and never offers to confirm an inconsistent calculation', async (): Promise<void> => {
  start('/asset/' + marketId, (): Response => Response.json({...published, tradingEnabled: 'true'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось');
  expect(screen.queryByRole('button', {name: 'Купить'})).toBeNull();
});

const market = {
  marketId,
  ticker: 'REAL',
  revision: '1',
  status: 'awaiting_open',
  issuedQuantity: '100',
  reserveQuantity: '100',
};
const initial = {market, status: 'none', deficitMinor: '0', items: []};
it('keeps approval separate and sends an explicitly confirmed opening with a reason and revision', async (): Promise<void> => {
  let opened = false;
  const openedMarket = {
    ...market,
    revision: '2',
    status: 'listed',
    openingPriceMinor: '24800',
    openingCapitalizationMinor: '2480000',
    openedAt: issuedAt,
  };
  const calls = start(
    adminMarket,
    ({path, body}: Call): Response => {
      if (path === adminMarket + '/open') {
        opened = true;
        return Response.json({
          kind: 'market_open',
          requestId: body.requestId,
          status: 'confirmed',
          market: openedMarket,
          createdAt: issuedAt,
        });
      }
      return Response.json({...initial, market: opened ? openedMarket : market});
    },
    true,
  );
  await click('Открыть торги');
  fireEvent.change(await screen.findByLabelText('Причина'), {target: {value: 'Проверено'}});
  await click('Проверить');
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
  await click('Подтвердить открытие');
  expect(await screen.findByRole('button', {name: 'Приостановить торги'})).toBeEnabled();
  expect(calls.find(({method}: Call): boolean => method === 'POST')?.body).toMatchObject({
    reason: 'Проверено',
    expectedRevision: '1',
    requestId: expect.any(String),
  });
});

it('shows missing reserve and enables manual exclusion only after settlement', async (): Promise<void> => {
  let paid = false;
  const calls = start(
    adminMarket + '/delisting',
    (): Response =>
      Response.json({
        market: {
          ...market,
          status: paid ? 'settled' : 'sell_only',
          revision: paid ? '6' : '5',
          deadline,
          runId: '4',
          reserveQuantity: paid ? '100' : '97',
        },
        status: paid ? 'settled' : 'pending_reserve',
        actorId: '8',
        reason: 'Проверка',
        startedAt: issuedAt,
        deficitMinor: paid ? '0' : '9200',
        calculation: {
          ...quote('sell', '3', '24000'),
          rate: '05',
          feeMinor: '3600',
          netMinor: '68400',
          calculatedAt: deadline,
        },
        operationId: paid ? '155' : undefined,
        settledAt: paid ? deadline : undefined,
        items: paid
          ? [{playerId: '5', receiptId: '84', quantity: '3', grossMinor: '72000', feeMinor: '3600', netMinor: '68400'}]
          : [],
      }),
    true,
  );
  expect(await screen.findByText(/Не хватает 92,00 BC/)).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Завершить исключение'})).toBeDisabled();
  paid = true;
  fireEvent.focus(window);
  await waitFor((): void => {
    expect(screen.getByRole('button', {name: 'Завершить исключение'})).toBeEnabled();
  });
  expect(screen.getByText(/Игрок №5/)).toBeInTheDocument();
  expect(screen.getByText(/Выплачено · 684,00 BC/)).toBeInTheDocument();
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
});

it('keeps the personal buyout receipt and history available after delisting', async (): Promise<void> => {
  const payout = {
    ...receipt('sell', '24000'),
    quoteId: undefined,
    runId: '3',
    executionMode: undefined,
    quotedGrossMinor: undefined,
    quotedFeeMinor: undefined,
    quotedNetMinor: undefined,
    rate: '05',
    feeMinor: '3600',
    netMinor: '68400',
    balanceMinor: '396400',
  };
  start('/trades', ({path}: Call): Response => Response.json(path === '/trades' ? {items: [payout]} : payout));
  fireEvent.click(await screen.findByRole('link', {name: /Выкуп/}));
  expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
  expect(screen.getByText('684,00 BC')).toBeInTheDocument();
  expect(screen.getByText(/Операция №155/)).toBeInTheDocument();
});

it.each(['submit', 'lookup'] as const)(
  'handles expired session during %s without losing an ambiguous key',
  async (step): Promise<void> => {
    start('/asset/' + marketId + '/buy', ({path}: Call): Response => {
      if (path === '/trade/quotes') return Response.json(quote('buy'));
      if (path === '/trades' && step === 'lookup') throw Error('lost');
      return Response.json({code: 'unauthorized'}, {status: 401});
    });
    await fixPrice();
    await click('Подтвердить покупку');
    expect(await screen.findByText(/Откройте приложение заново/)).toBeInTheDocument();
    await waitFor((): void => {
      expect(sessionStorage.length).toBe(step === 'submit' ? 0 : 1);
    });
  },
);

it('matches a wallet operation to the personal payout on a later receipt page', async (): Promise<void> => {
  const payout = {...receipt('sell', '24000'), quoteId: undefined, runId: '3', executionMode: undefined,
    quotedGrossMinor: undefined, quotedFeeMinor: undefined, quotedNetMinor: undefined};
  const calls = start('/wallet/history', ({path}: Call): Response => {
    if (path === '/wallet/history')
      return Response.json({
        items: [
          {
            kind: 'sell',
            operationId: '155',
            amountMinor: '64800',
            afterMinor: payout.balanceMinor,
            createdAt: issuedAt,
          },
        ],
      });
    if (path === '/trades')
      return Response.json({items: [{...receipt('buy'), id: '91', operationId: '160'}], nextCursor: '91'});
    if (path === '/trades?cursor=91') return Response.json({items: [payout]});
    return Response.json({code: 'not_found'}, {status: 404});
  });
  fireEvent.click(await screen.findByRole('link', {name: /Мой чек по операции №155/}));
  expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
  expect((await screen.findAllByText('648,00 BC')).length).toBeGreaterThan(0);
  expect(calls.some(({path}: Call): boolean => path === '/trades/155')).toBe(false);
});

it('does not silently approve a new revision and shows the previous and current market limits', async (): Promise<void> => {
  let revision = '2';
  const calls = start(
    adminMarket + '/limits',
    ({path, body}: Call): Response => {
      if (path.endsWith('/limits'))
        return Response.json(
          {
            requestId: body.requestId,
            kind: 'market_limits',
            status: 'rejected',
            code: 'stale',
            market: {...market, status: 'listed', revision},
            createdAt: issuedAt,
          },
          {status: 409},
        );
      return Response.json({...initial, market: {...market, status: 'listed', revision, maxOrderGrossMinor: '91234'}});
    },
    true,
  );
  fireEvent.change(await screen.findByLabelText('Максимум одной сделки, BC'), {target: {value: '128,12'}});
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Проверка лимита'}});
  await click('Проверить');
  revision = '3';
  await click('Подтвердить лимит');
  expect(calls.filter(({method}: Call): boolean => method === 'POST')).toHaveLength(1);
  expect(calls.find(({method}: Call): boolean => method === 'POST')?.body).toMatchObject({
    expectedRevision: '2',
    maxOrderGrossMinor: '12812',
  });
  expect(await screen.findByText(/Данные рынка изменились/)).toBeInTheDocument();
});

it('does not present malformed gross or net as agreed terms', async (): Promise<void> => {
  start('/asset/' + marketId + '/buy', (): Response => Response.json({...quote('buy'), grossMinor: '1'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось получить расчёт');
  expect(screen.queryByRole('button', {name: 'Подтвердить покупку'})).toBeNull();
});

it('accepts a leading zero in the fixed quote fee and recovers its execution', async (): Promise<void> => {
  const fixed = {...quote('buy'), rate: '05', feeMinor: '3720', netMinor: '78120'};
  const completed = {
    ...receipt('buy'),
    ...fixed,
    executionMode: 'fixed',
    quotedGrossMinor: fixed.grossMinor,
    quotedFeeMinor: fixed.feeMinor,
    quotedNetMinor: fixed.netMinor,
    costMinor: '78120',
    balanceMinor: '249880',
    positionQuantity: '3',
    reserveQuantity: '92',
  };
  let requestId = '';
  const calls = start('/asset/' + marketId + '/buy', ({path, body}: Call): Response => {
    if (path === '/trade/quotes') {
      return Response.json(fixed);
    }
    if (path === '/trades') {
      requestId = String(body.requestId);
      throw Error('dropped response');
    }
    if (path === '/requests/' + requestId)
      return Response.json({
        requestId,
        kind: 'trade',
        status: 'confirmed',
        createdAt: issuedAt,
        receipt: completed,
      });
    return Response.json(completed);
  });
  await fixPrice();
  await click('Подтвердить покупку');
  expect(await screen.findByText(/Чек №84/)).toBeInTheDocument();
  expect((await screen.findAllByText('781,20 BC')).length).toBeGreaterThan(0);
  expect(screen.getByText('37,20 BC')).toBeInTheDocument();
  expect(calls.filter(({path}: Call): boolean => path === '/trades')).toHaveLength(1);
  expect(calls.some(({path}: Call): boolean => path === '/requests/' + requestId)).toBe(true);
  expect(sessionStorage.length).toBe(0);
});

it.each(['', '5.', '-1', '+05'])('rejects invalid trading rate "%s"', async (rate): Promise<void> => {
  start('/asset/' + marketId + '/buy', (): Response => Response.json({...quote('buy'), rate}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось получить расчёт');
  expect(screen.queryByRole('button', {name: 'Подтвердить покупку'})).toBeNull();
});

it('keeps both paging buttons disabled until the next trade page arrives', async (): Promise<void> => {
  let complete!: (response: Response) => void;
  const pending = new Promise<Response>((resolve): void => {complete = resolve;});
  start('/trades', ({path}: Call): Response | Promise<Response> => path === '/trades'
    ? Response.json({items: [receipt('buy')], nextCursor: '84'}) : pending);
  const next = await screen.findByRole('button', {name: 'Следующая страница'});
  fireEvent.click(next);
  await waitFor((): void => expect(next).toBeDisabled());
  expect(screen.getByRole('button', {name: 'Предыдущая страница'})).toBeDisabled();
  expect(screen.queryByText('Операция №155')).toBeNull();
  complete(Response.json({items: [{...receipt('sell'), id: '83', operationId: '154'}]}));
  expect(await screen.findByText('Операция №154')).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Предыдущая страница'})).toBeEnabled();
});
it('pages through filtered trades in both directions using only the requested cursor', async (): Promise<void> => {
  const calls = start('/trades?marketId=' + marketId, ({path}: Call): Response => {
    const params = new URL(path, 'https://botx.test').searchParams;
    expect(params.get('marketId')).toBe(marketId);
    const cursor = params.get('cursor');
    const id = cursor === '90' ? '89' : cursor === '91' ? '90' : '91';
    return Response.json({items: [{...receipt('buy'), id, operationId: id}], nextCursor: id === '89' ? undefined : id});
  });
  expect(await screen.findByText('Операция №91')).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Предыдущая страница'})).toBeDisabled();
  await click('Следующая страница');
  expect(await screen.findByText('Операция №90')).toBeInTheDocument();
  expect(screen.queryByText('Операция №91')).toBeNull();
  await click('Следующая страница');
  expect(await screen.findByText('Операция №89')).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Следующая страница'})).toBeDisabled();
  await click('Предыдущая страница');
  expect(await screen.findByText('Операция №90')).toBeInTheDocument();
  await click('Предыдущая страница');
  expect(await screen.findByText('Операция №91')).toBeInTheDocument();
  expect(calls.filter(({path}: Call): boolean => path.startsWith('/trades?'))).toHaveLength(5);
});
it('renders market trades with a leading zero in the saved rate', async (): Promise<void> => {
  const sale = {
    ...receipt('sell', '24000'),
    rate: '05.0',
    feeMinor: '3600',
    netMinor: '68400',
    initiator: 'user',
    playerId: '5',
    players: '1',
  };
  start(
    adminMarket + '/trades',
    (): Response =>
      Response.json({
        count: '1',
        players: '1',
        grossMinor: '72000',
        feeMinor: '3600',
        buyMinor: '0',
        sellMinor: '68400',
        items: [sale],
      }),
    true,
  );
  expect(await screen.findByText('REAL')).toBeInTheDocument();
  const saleTitle = screen.getByText('Продажа №155');
  expect(saleTitle.closest('details')).not.toHaveAttribute('open');
  expect(screen.queryByRole('button', {name: 'Следующая страница'})).toBeNull();
  fireEvent.click(saleTitle);
  expect(saleTitle.closest('details')).toHaveAttribute('open');
  expect(screen.getByText('Комиссия 05,0%')).toBeInTheDocument();
  expect(screen.getAllByText('36,00 BC')).toHaveLength(2);
  const totals = screen.getByText('Итоги по рынку');
  fireEvent.click(totals);
  expect(totals.closest('details')).toHaveAttribute('open');
  expect(screen.getAllByText('684,00 BC')).toHaveLength(2);
});

it('keeps sale disabled on first display when the reply arrives after the deadline', async (): Promise<void> => {
  vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
  let deliver!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve): void => {
    deliver = resolve;
  });
  const calls = start('/asset/' + marketId, (): Promise<Response> => delayed);
  await act(async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(calls.some(({path}: Call): boolean => path === '/markets/' + marketId)).toBe(true);
  await act(async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(3_000);
    deliver(
      Response.json({
        ...published,
        deadline,
        buyEnabled: false,
        availableToBuy: '0',
        tradingStatus: 'sell_only',
        serverTime: new Date(Date.parse(deadline) - 2_000).toISOString(),
      }),
    );
  });
  expect(screen.getByRole('button', {name: 'Продать'})).toBeDisabled();
  expect(screen.queryByText(/Только продажа до/)).toBeNull();
});

it('distinguishes the weekly price change from the fee-inclusive return on a recent purchase', async (): Promise<void> => {
  const valuation = {valueMinor: '11000', costMinor: '12100', unrealizedMinor: '-1100', realizedMinor: '0', returnPercent: '-9.09'};
  start('/portfolio', (): Response => Response.json({
    ...valuation, availableMinor: '10000',
    items: [{...valuation, marketId, ticker: 'REAL', username: 'real_bot', status: 'listed', quantity: '1',
      sharePercent: '100', issuePercent: '1', priceMinor: '11000', weekPricesMinor: Array(7).fill('10000')}],
  }));
  const position = await screen.findByRole('link', {name: /REAL/});
  expect(position).toHaveTextContent('Цена акции за 7 дней · +10,00%');
  expect(within(position).getByText('Себестоимость').nextElementSibling).toHaveTextContent('121,00 BC');
  expect(within(position).getByText('Изменение стоимости').nextElementSibling).toHaveTextContent('−11,00 BC · -9,09%');
});

it('keeps the holding linked to the market while a due buyout awaits funds', async (): Promise<void> => {
  let paid = false;
  const valuation = {valueMinor: '74400', costMinor: '81840', unrealizedMinor: '-7440', realizedMinor: '0'};
  start('/portfolio', ({path}: Call): Response => {
    if (path === '/portfolio')
      return Response.json({
        ...valuation,
        availableMinor: '246160',
        items: [
          {
            ...valuation,
            marketId,
            ticker: 'REAL',
            username: 'real_bot',
            status: 'sell_only',
            buyoutPending: true,
            quantity: '3',
            sharePercent: '100',
            issuePercent: '3',
            priceMinor: '24800',
          },
        ],
      });
    return Response.json({
      ...published,
      deadline,
      serverTime: deadline,
      availableToBuy: '0',
      tradingStatus: paid ? 'settled' : 'sell_only',
      ownQuantity: paid ? '0' : '3',
      buyoutPending: !paid,
      buyoutReceiptId: paid ? '42' : undefined,
      tradingEnabled: false,
      buyEnabled: false,
      sellEnabled: false,
    });
  });
  const position = await screen.findByRole('link', {name: /REAL/});
  expect(position).not.toHaveTextContent('Только продажа');
  expect(position).toHaveTextContent('Идёт исключение');
  expect(position).toHaveTextContent('Выкуп отложен');
  fireEvent.click(position);
  expect(await screen.findByRole('button', {name: 'Продать'})).toBeDisabled();
  expect(screen.getByText(/В резерве BOTX не хватило средств/)).toBeInTheDocument();
  expect(screen.getByText(/Выкуплено 0 REAL · Зачислено 0 BC/)).toBeInTheDocument();
  expect(screen.getByText(/автоматически/)).toBeInTheDocument();
  paid = true;
  await click('Проверить статус');
  expect(await screen.findByRole('link', {name: 'Чек выкупа'})).toHaveAttribute('href', '#/trades/42');
  expect(screen.queryByText('Выкуп отложен')).toBeNull();
});

it.each([
  ['/admin/fees', 'Комиссии', 'Комиссии покупки и продажи применяются к новым сделкам'],
  ['/admin/settings/limits', 'Лимиты и бюджеты', 'Лимит сделки действует на стоимость акций до комиссии'],
] as const)('explains active trading rules on %s', async (path, title, notice): Promise<void> => {
  start(
    path,
    (): Response => Response.json({revision: '1', values: {buyRate: '05', sellRate: '10', tradeEnabled: 'true'}}),
    true,
  );
  expect(await screen.findByRole('heading', {name: title})).toBeInTheDocument();
  expect(screen.queryByText(/Торговля, переводы/)).toBeNull();
  expect(screen.getByText(notice, {exact: false})).toBeInTheDocument();
});

it('shows approval in My bots and opens the live market from the historical listing', async (): Promise<void> => {
  const record = {
    id: '36',
    ownerId: '1',
    status: 'approved',
    botId: '4',
    trading: {status: 'listed', reserveQuantity: '95', openingPriceMinor: '25000'},
    revision: '2',
    updatedAt: issuedAt,
    draft: {username: 'real_bot', name: 'Реальный бот', description: 'Поиск', category: 'Сервисы', links: ''},
    verification: {status: 'verified'},
    moderation: {},
    market: {
      id: marketId,
      ticker: 'REAL',
      status: 'awaiting_open',
      basePriceMinor: '24800',
      issuedQuantity: '100',
      reserveQuantity: '100',
      baseCapitalizationMinor: '2480000',
    },
  };
  start('/owner/bots', ({path}: Call): Response => {
    if (path === '/owner/listings') return Response.json({items: [record]});
    if (path === '/owner/bots') return Response.json({items: [{botId: '4', username: record.draft.username,
      name: record.draft.name, revision: '1', profile: record.draft, application: {id: '36', status: 'approved', verification: 'verified'},
      issue: {...record.market, marketId, symbol: 'REAL', status: 'listed', createdAt: issuedAt}}]});
    if (path === '/owner/listings/36') return Response.json(record);
    return Response.json(published);
  });
  const status = await screen.findByRole('link', {name: /Одобрен.*REAL/});
  expect(status).not.toHaveTextContent('Торги ещё не открыты');
  fireEvent.click(status);
  expect(await screen.findByText('Торги открыты')).toBeInTheDocument();
  expect(screen.queryByText(/Торги ещё не открыты/)).toBeNull();
  expect(screen.getByText('95 акций')).toBeInTheDocument();
  expect(screen.getByText('250,00 BC')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', {name: 'Текущий статус на бирже'}));
  expect(await screen.findByRole('button', {name: 'Купить'})).toBeEnabled();
  expect(screen.getByText(/Доступно к покупке: 95/)).toBeInTheDocument();
});
