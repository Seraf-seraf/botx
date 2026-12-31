import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';

const scrollTo = HTMLElement.prototype.scrollTo;
const marketId = '9007199254740993';
const votePath = '/asset/' + marketId + '/vote';
const asOf = '2026-12-27T13:16:30Z';
const publishedAt = '2026-12-27T13:15:00Z';
const voteSummary = {score: '3.38', rank: '1', n: '3', publishedAt};
const ranked = {marketId, botId: '4', ticker: 'REAL', username: 'real_bot', priceMinor: '250', T24h: '10', U24h: '3', voteSummary};
const quote = {...ranked, status: 'open', revision: '2', asOf, issuedQuantity: '100', pricingModel: 'amm',
  virtualSharesAtOpen: '200', spreadPercent: '10', capitalizationMinor: '25000',
  turnoverMinor: '12500', N: '2', Q: '5', activityTrusted: true, sourceStatus: 'fresh',
  dataStatus: 'fresh', tradingEnabled: false};
const own = {marketId, revision: '0', blocked: false};
const saved = {...own, id: '18', revision: '1', value: 5, updatedAt: asOf};
const adminVote = {id: '18', revision: '1', userId: '7', userRevision: '29', telegramId: '9876543210', username: 'player',
  marketId, ticker: 'REAL', value: 5, updatedAt: asOf, status: 'active', n: '20'};

interface Call {
  url: URL;
  method: string;
  body?: Record<string, unknown>;
}
type Reply = (call: Call) => Response | Promise<Response>;
function start(path: string, reply: Reply, admin = false, user = '1'): Call[] {
  const calls: Call[] = [];
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {initData: 'signed', platform: 'web'}});
  vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
    if (input.endsWith('/auth/telegram')) {
      return Response.json({accessToken: 'token', user: {id: user, roles: admin ? ['admin', 'player'] : ['player']}});
    }
    if (input.endsWith('/wallet')) return Response.json({availableMinor: '1000', lockedMinor: '0', granted: true, ready: true});
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer token');
    const call = {url: new URL(input, 'https://botx.test'), method: init.method ?? 'GET',
      ...(typeof init.body === 'string' ? {body: JSON.parse(init.body)} : {})};
    calls.push(call);
    if (input.endsWith('/markets/' + marketId)) return Response.json(quote);
    if (input.endsWith('/markets/' + marketId + '/history?range=1d')) return Response.json({marketId, range: '1d', asOf, points: [quote]});
    return reply(call);
  });
  window.history.replaceState(null, '', '#' + path);
  render(<App />);
  return calls;
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scrollTo;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.history.replaceState(null, '', '#/');
});

function click(name: string | RegExp): void {
  fireEvent.click(screen.getByRole('button', {name}));
}

function failure(status: number): Response {
  return Response.json({code: 'error'}, {status});
}

function confirmed(requestId: unknown, vote: typeof saved = saved): Response {
  return Response.json({requestId, kind: 'set_vote', createdAt: asOf, status: 'confirmed', vote});
}

function startRankedMarket(path: string, admin = false): Call[] {
  const second = {...ranked, marketId: '7', ticker: 'OTHER', voteSummary: {...voteSummary, rank: '2'}};
  return start(path, ({url}: Call): Response => {
    if (url.pathname.endsWith('/portfolio')) return Response.json({
      items: [], valueMinor: '0', costMinor: '0', unrealizedMinor: '0', realizedMinor: '0', availableMinor: '1000',
    });
    if (url.pathname.endsWith('/vote')) return Response.json(own);
    if (!url.searchParams.has('top')) return Response.json({items: [quote]});
    if (url.searchParams.has('cursor')) return Response.json({items: [{...second, ticker: 'NEXT'}], publishedAt});
    return Response.json({items: [ranked, second], publishedAt, nextCursor: 'opaque_cursor'});
  }, admin);
}

it.each(['Биржа', 'Портфель → Биржа', 'Портфель → Назад', 'Профиль → Баланс → Биржа'])(
  'retains the selected market ranking when using tabs: %s', async (steps: string): Promise<void> => {
    const path = '/markets?q=real&top=votes&direction=asc';
    startRankedMarket(path);
    await screen.findByRole('link', {name: /REAL/});
    for (const step of steps.split(' → ')) {
      if (step === 'Назад') click('Назад');
      else fireEvent.click(within(screen.getByRole('navigation', {name: 'Разделы BOTX'})).getByRole('link', {name: step}));
      await screen.findByRole('heading', {name: step === 'Назад' ? 'Биржа' : step});
    }
    expect(window.location.hash).toBe('#' + path);
    expect(await screen.findByRole('button', {name: 'Голоса'})).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', {name: /По возрастанию/})).toBeVisible();
    expect(screen.getByRole('searchbox')).toHaveValue('real');
  },
);

it.each([
  ['Мой портфель', 'Портфель', 'Биржа'],
  ['Портфель', 'Портфель', 'На биржу'],
  [/^Баланс ·/, 'Баланс', 'Биржа'],
] as const)(
  'returns to the same ranking via %s and %s → %s', async (link: string | RegExp, title: string, back: string): Promise<void> => {
    const path = '/markets?q=real&top=votes&direction=asc';
    startRankedMarket(path);
    await screen.findByRole('link', {name: /REAL/});
    fireEvent.click(await screen.findByRole('link', {name: link}));
    await screen.findByRole('heading', {name: title});
    fireEvent.click(await screen.findByRole('link', {name: back}));
    await screen.findByRole('heading', {name: 'Биржа'});
    expect(window.location.hash).toBe('#' + path);
    expect(await screen.findByRole('button', {name: 'Голоса'})).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('searchbox')).toHaveValue('real');
  },
);

it('keeps admin filters separate and respects an explicit reset of the player list', async (): Promise<void> => {
  const path = '/markets?q=real&top=votes&direction=asc';
  startRankedMarket(path, true);
  await screen.findByRole('link', {name: /REAL/});
  window.location.hash = '#/admin/markets?q=other&top=trades&direction=desc';
  await screen.findByRole('heading', {name: 'Рынки'});
  expect(screen.getByRole('searchbox')).toHaveValue('other');
  window.location.hash = '#/portfolio';
  expect(await screen.findByRole('link', {name: 'На биржу'})).toHaveAttribute('href', '#' + path);
  window.location.hash = '#/markets';
  await screen.findByRole('heading', {name: 'Биржа'});
  fireEvent.click(screen.getByRole('link', {name: 'Портфель'}));
  expect(await screen.findByRole('link', {name: 'На биржу'})).toHaveAttribute('href', '#/markets');
});

it('keeps published ordering and search across all six sorts', async (): Promise<void> => {
  const calls = startRankedMarket('/markets?q=real');
  await screen.findByRole('link', {name: /REAL/});
  for (const [label, top] of [['Цена', 'price'], ['Сделки', 'trades'], ['Голоса', 'votes']] as const) {
    click(label);
    for (const direction of ['desc', 'asc']) {
      if (direction === 'asc') click(/По убыванию/);
      const list = await screen.findByRole('list', {name: 'Акции ботов'});
      const links = within(list).getAllByRole('link');
      expect(links[0]).toHaveTextContent('REAL');
      expect(links[1]).toHaveTextContent('OTHER');
      const query = calls.at(-1)?.url.searchParams;
      expect(query?.get('top')).toBe(top);
      expect(query?.get('direction')).toBe(direction);
      expect(query?.get('search')).toBe('real');
      expect(screen.getByText(/Срез/)).toHaveAttribute('dateTime', publishedAt);
    }
  }
  expect(screen.getByRole('link', {name: /REAL/})).toHaveTextContent('#1');
  const params = new URLSearchParams(window.location.hash.split('?')[1]);
  expect(Object.fromEntries(params)).toMatchObject({q: 'real', top: 'votes', direction: 'asc'});
});

it('keeps the ranking, search and direction across paging and a round trip through the asset', async (): Promise<void> => {
  const calls = startRankedMarket('/markets?q=real&top=votes&direction=asc');
  expect(await screen.findByRole('link', {name: /REAL/})).toHaveTextContent('#1');
  fireEvent.click(screen.getByRole('button', {name: 'Следующая страница'}));
  await screen.findByRole('link', {name: /NEXT/});
  expect(calls.at(-1)?.url.searchParams.get('cursor')).toBe('opaque_cursor');
  fireEvent.click(screen.getByRole('button', {name: 'Предыдущая страница'}));
  fireEvent.click(await screen.findByRole('link', {name: /REAL/}));
  fireEvent.click(await screen.findByRole('link', {name: /Оценить бота/}));
  await screen.findByRole('button', {name: 'Оценить'});
  click('Назад');
  await screen.findByRole('link', {name: /Показатели рынка/});
  click('Назад');
  expect(await screen.findByRole('button', {name: 'Голоса'})).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', {name: /По возрастанию/})).toBeInTheDocument();
  expect(screen.getByRole('searchbox')).toHaveValue('real');
  click('К текущим ценам');
  await screen.findByRole('link', {name: /REAL/});
  expect(calls.at(-1)?.url.search).toBe('?search=real');
});

it('opens a delisted market from the buyback receipt without trading or a pending rating', async (): Promise<void> => {
  const closed = {...quote, marketId: '1', ticker: 'QST', pricingModel: undefined, virtualSharesAtOpen: undefined,
    spreadPercent: undefined, tradingStatus: 'delisted', marketRevision: '11', serverTime: asOf,
    buyEnabled: false, sellEnabled: false, availableToBuy: '0', N: '0', Q: '0', voteSummary: undefined};
  const calls = start('/trades/5', ({url}: Call): Response => {
    if (url.pathname.endsWith('/trades/5')) return Response.json({marketId: '1', ticker: 'QST', id: '5', operationId: '8',
      quantity: '3', runId: '2', side: 'sell', priceMinor: '250', grossMinor: '750', rate: '10', feeMinor: '75',
      netMinor: '675', executedAt: asOf, costMinor: '0', realizedMinor: '-25', balanceMinor: '1000',
      positionQuantity: '0', reserveQuantity: '100'});
    if (url.pathname.endsWith('/markets/1/history')) return Response.json({marketId: '1', range: '1d', asOf, points: [closed]});
    if (url.pathname.endsWith('/markets/1')) return Response.json(closed);
    if (url.pathname.endsWith('/markets/1/metrics')) return Response.json({...closed, basePriceMinor: '250',
      baseCapitalizationMinor: '25000', reserveQuantity: '100', version: 'PriceStrategyV2', precisionVersion: 'rat-decay-v2',
      snapshotId: '11', K: '1'});
    return failure(404);
  }, true);
  fireEvent.click(await screen.findByRole('link', {name: 'К рынку QST'}));
  await screen.findByText('Рынок исключён из торгов.');
  expect(screen.getByRole('button', {name: 'Купить'})).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Продать'})).toBeDisabled();
  expect(screen.queryByRole('link', {name: /Оценить бота/})).toBeNull();
  fireEvent.click(screen.getByRole('link', {name: /Показатели рынка/}));
  await screen.findByRole('heading', {name: 'Показатели QST'});
  expect(screen.getByText('Оценки закрыты.')).toBeInTheDocument();
  expect(screen.getByText('Доступно к покупке').parentElement).toHaveTextContent('0');
  expect(screen.queryByText('Разница цен покупки и продажи')).toBeNull();
  expect(screen.queryByText('Топ ещё не опубликован')).toBeNull();
  click('Назад');
  fireEvent.click(await screen.findByRole('link', {name: /Диагностика рынка/}));
  await screen.findByText('PriceStrategyV2');
  expect(screen.queryByText('Автоматический маркетмейкер')).toBeNull();
  expect(screen.queryByText('Разница цен покупки и продажи')).toBeNull();
  expect(screen.queryByText('Покупок не было')).toBeNull();
  expect(screen.queryByText('Топ ещё не опубликован')).toBeNull();
  expect(calls.some(({url}: Call): boolean => url.pathname.endsWith('/vote'))).toBe(false);
});

it('distinguishes no snapshot, a failed request and fewer than three votes', async (): Promise<void> => {
  let phase = 0;
  start('/markets?top=votes&direction=desc', (): Response => {
    if (phase === 0) return Response.json({items: [], publishedAt: null});
    if (phase === 1) return failure(503);
    return Response.json({publishedAt, items: [{...ranked, voteSummary: {...voteSummary, n: '2', rank: null}}]});
  });
  await screen.findByText('Топ ещё не опубликован');
  phase++;
  click(/По убыванию/);
  expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось/);
  phase++;
  click('Повторить');
  expect(await screen.findByRole('link', {name: /REAL/})).toHaveTextContent('Без места');
});

it('prevents a duplicate submit, checks a lost response and retries the original key and value only on 404', async (): Promise<void> => {
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve: (response: Response) => void): void => {finish = resolve;});
  let attempts = 0;
  const calls = start(votePath, ({url, method, body}: Call): Response | Promise<Response> => {
    if (url.pathname.includes('/rating/requests/')) return failure(404);
    if (method === 'GET') return Response.json(attempts ? saved : own);
    if (attempts === 2) return confirmed(body?.requestId, {...saved, revision: '2', value: 4});
    return ++attempts === 1 ? delayed : confirmed(body?.requestId);
  });
  await screen.findByRole('button', {name: '5'});
  click('5');
  click('Оценить');
  expect(await screen.findByRole('status')).toHaveTextContent('Сохраняем');
  expect(screen.getByRole('button', {name: 'Назад'})).toBeDisabled();
  const marker = JSON.parse(sessionStorage.getItem('botx.pending.rating') ?? '{}');
  expect(marker).toEqual({userId: '1', requestId: expect.any(String)});
  await act(async (): Promise<void> => {finish(failure(503));});
  await screen.findByText('Оценка сохранена');
  expect(screen.queryByText('Было')).toBeNull();
  expect(screen.getByText('Ваша оценка').parentElement).toHaveTextContent('5 из 5');
  expect(screen.getByText(/каждые 15 минут/)).toBeInTheDocument();
  const puts = calls.filter((item: Call): boolean => item.method === 'PUT');
  expect(puts).toHaveLength(2);
  expect(puts[0]?.url.pathname).toBe('/api/v1/markets/' + marketId + '/vote');
  expect(puts[0]?.body).toEqual({requestId: marker.requestId, expectedRevision: '0', value: 5});
  expect(puts[1]?.body).toEqual(puts[0]?.body);
  expect(calls.at(-2)?.url.pathname).toBe('/api/v1/rating/requests/' + marker.requestId);
  expect(sessionStorage.getItem('botx.pending.rating')).toBeNull();
  click('Изменить оценку');
  expect(await screen.findByRole('button', {name: '5'})).toHaveAttribute('aria-pressed', 'true');
  click('4');
  expect(screen.getByRole('button', {name: '4'})).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('Сохранённая оценка · 5 из 5')).toBeInTheDocument();
  click('Сохранить');
  await screen.findByRole('heading', {name: 'Оценка изменена'});
  expect(screen.getByText('Было').parentElement).toHaveTextContent('5 из 5');
  expect(screen.getByText('Стало').parentElement).toHaveTextContent('4 из 5');
  expect(calls.at(-1)?.body).toEqual({requestId: expect.any(String), expectedRevision: '1', value: 4});
  expect(calls.at(-1)?.body?.requestId).not.toBe(marker.requestId);
});

it('shows a block, then accepts a fresh vote after revocation without preselecting the old one', async (): Promise<void> => {
  let blocked = true;
  const calls = start(votePath, ({method, body}: Call): Response => method === 'GET' ?
    Response.json({...own, id: '18', blocked, ...(blocked ? {reason: 'Повторное нарушение'} : {}), revision: blocked ? '2' : '3'}) :
    Response.json({requestId: body?.requestId, kind: 'set_vote', status: 'rejected', createdAt: asOf, code: 'stale'}, {status: 409}));
  await screen.findByText(/Повторное нарушение/);
  expect(screen.queryByRole('button', {name: '5'})).toBeNull();
  blocked = false;
  fireEvent.focus(window);
  expect(await screen.findByRole('button', {name: '5'})).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', {name: 'Оценить'})).toBeDisabled();
  click('4');
  click('Оценить');
  expect(await screen.findByRole('alert')).toHaveTextContent(/изменились/);
  expect(calls.at(-1)?.body?.expectedRevision).toBe('3');
  expect(sessionStorage.getItem('botx.pending.rating')).toBeNull();
});

it('denies the admin route before requesting votes for an ordinary player', async (): Promise<void> => {
  const calls = start('/admin/votes', (): Response => failure(403));
  await screen.findByRole('link', {name: 'Биржа'});
  expect(calls).toHaveLength(0);
});

it.each([
  ['active', 'Исключить голос', '/admin/votes/18/exclude', 'exclude_vote', 'Голос исключён'],
  ['blocked', 'Снять запрет', '/admin/vote-restrictions/77/revoke', 'revoke_restriction', 'Запрет снят'],
  ['active', 'Удалённый аккаунт', '/admin/users/7/exclude-deleted-votes', 'exclude_deleted', 'Голоса аккаунта исключены'],
] as const)('confirms %s → %s with the right revision and uses the returned count', async (
  status: string, action: string, path: string, kind: string, title: string,
): Promise<void> => {
  const deleted = kind === 'exclude_deleted';
  const calls = start('/admin/votes?marketId=' + marketId, ({method, body}: Call): Response => method === 'GET' ?
    Response.json({items: [{...adminVote, status, ...(status === 'blocked' ? {restrictionId: '77', reason: 'Нарушение'} : {})}]}) :
    Response.json({requestId: body?.requestId, kind, status: 'confirmed', createdAt: asOf,
      moderation: deleted ? {userId: '7', excluded: '2'} : {userId: '7', marketId, voteId: '18', revision: '2', restrictionId: '77',
        n: '19', excluded: status === 'blocked' ? '0' : '1'}}), true);
  fireEvent.click(await screen.findByRole('link', {name: /REAL/}));
  expect(calls[0]?.url.searchParams.get('marketId')).toBe(marketId);
  fireEvent.click(await screen.findByRole('button', {name: action}));
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  fireEvent.change(screen.getByRole('textbox', {name: 'Причина'}), {target: {value: '  Проверено  '}});
  click('Продолжить');
  expect(calls.some((call: Call): boolean => call.method === 'POST')).toBe(false);
  if (deleted) expect(screen.getByText(/всех рынках/)).toBeInTheDocument();
  click('Подтвердить');
  await screen.findByText(title);
  expect(screen.getByText(deleted ? '2' : '19')).toBeInTheDocument();
  expect(calls.at(-1)?.url.pathname).toBe('/api/v1' + path);
  expect(calls.at(-1)?.body).toEqual({requestId: expect.any(String), expectedRevision: deleted ? '29' : '1',
    reason: 'Проверено', confirmed: true});
});

it('keeps the selected market readable when a lost moderation receipt becomes forbidden', async (): Promise<void> => {
  let status = 503;
  const calls = start('/admin/votes/18', ({method, url}: Call): Response => {
    if (method === 'POST') throw Error('lost');
    if (url.pathname.endsWith('/markets')) return Response.json({items: [quote]});
    if (url.pathname.endsWith('/admin/votes')) return Response.json({items: [{...adminVote, marketId: '8'}]});
    if (url.pathname.endsWith('/markets/' + marketId + '/vote')) {
      return Response.json({...own, blocked: true, revision: '2', reason: 'Личный запрет'});
    }
    if (url.pathname.includes('/rating/requests/')) {
      if (status !== 200) return failure(status);
      return Response.json({requestId: url.pathname.split('/').at(-1), kind: 'exclude_vote', status: 'confirmed',
        createdAt: asOf, moderation: {userId: '7', marketId: '8', voteId: '18', n: '19', excluded: '1'}});
    }
    return failure(404);
  }, true);
  fireEvent.click(await screen.findByRole('button', {name: 'Исключить голос'}));
  fireEvent.change(screen.getByRole('textbox', {name: 'Причина'}), {target: {value: 'Проверено'}});
  click('Продолжить');
  // Let the router release its pending-request blocker before each navigation.
  await act(async (): Promise<void> => {click('Подтвердить');});
  expect(await screen.findByRole('alert')).toHaveTextContent(/неизвестен/);
  const marker = sessionStorage.getItem('botx.pending.rating');
  const {requestId} = JSON.parse(marker ?? '{}');
  expect(requestId).toBeTruthy();
  status = 403;
  await act(async (): Promise<void> => {click('К голосам');});
  await screen.findByText(/Недостаточно прав/);
  click('Вернуться');
  await screen.findByRole('link', {name: 'Голоса'});
  click('Назад');
  fireEvent.click(await screen.findByRole('link', {name: 'Биржа'}));
  fireEvent.click(await screen.findByRole('link', {name: /REAL/}));
  fireEvent.click(await screen.findByRole('link', {name: /Оценить бота/}));
  await screen.findByText(/Недостаточно прав/);
  await screen.findByText('Личный запрет');
  expect(screen.queryByText(adminVote.telegramId)).toBeNull();
  expect(sessionStorage.getItem('botx.pending.rating')).toBe(marker);
  status = 200;
  click('Проверить результат');
  await screen.findByText('Голос исключён');
  expect(sessionStorage.getItem('botx.pending.rating')).toBeNull();
  expect(calls.filter(({method}: Call): boolean => method !== 'GET')).toHaveLength(1);
  expect(calls.at(-1)?.url.pathname).toBe('/api/v1/rating/requests/' + requestId);
});

it('restores a saved reference by GET only, even when the draft was lost on reload', async (): Promise<void> => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.pending.rating', JSON.stringify({userId: '1', requestId}));
  let ready = false;
  const calls = start(votePath, ({url}: Call): Response => {
    if (url.pathname.endsWith('/vote')) return Response.json(saved);
    return ready ? confirmed(requestId, {...saved, revision: '2'}) : failure(404);
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(/неизвестен/);
  await screen.findByText('Ваша оценка · 5 из 5');
  expect(screen.queryByRole('button', {name: 'Сохранить'})).toBeNull();
  ready = true;
  click('Проверить результат');
  await screen.findByText('Оценка сохранена');
  expect(screen.queryByText('Было')).toBeNull();
  expect(calls.map(({method, url}: Call): string => method + ' ' + url.pathname)).toEqual([
    'GET /api/v1/rating/requests/' + requestId,
    'GET /api/v1/markets/' + marketId,
    'GET /api/v1/markets/' + marketId + '/vote',
    'GET /api/v1/rating/requests/' + requestId,
  ]);
  expect(sessionStorage.getItem('botx.pending.rating')).toBeNull();
});

it('discards the previous account marker and expires the session on 401', async (): Promise<void> => {
  sessionStorage.setItem('botx.pending.rating', JSON.stringify({userId: '1', requestId: crypto.randomUUID()}));
  const calls = start(votePath, (): Response => failure(401), false, '2');
  await screen.findByText(/Откройте приложение заново/);
  expect(calls.some(({url}: Call): boolean => url.pathname.includes('/rating/requests/'))).toBe(false);
  expect(sessionStorage.getItem('botx.pending.rating')).toBeNull();
});

it('explains throttling and lets a player try again', async (): Promise<void> => {
  let first = true;
  start(votePath, ({method, url, body}: Call): Response => {
    if (url.pathname.includes('/rating/requests/')) return failure(404);
    if (method === 'GET') return Response.json(own);
    if (first) {
      first = false;
      return Response.json({code: 'too_many_requests'}, {status: 429, headers: {'Retry-After': '1'}});
    }
    return confirmed(body?.requestId);
  });
  await screen.findByRole('button', {name: '5'});
  click('5');
  click('Оценить');
  expect(await screen.findByRole('alert')).toHaveTextContent(/через секунду/);
  click('Повторить');
  await screen.findByText('Оценка сохранена');
});

it.each(['submit', 'lookup', 'replay'] as const)('handles expiry during %s without losing an ambiguous key', async (step: string): Promise<void> => {
  let writes = 0;
  start(votePath, ({method, url}: Call): Response => {
    if (method === 'PUT') {
      if (++writes === 1 && step !== 'submit') throw Error('lost');
    } else if (url.pathname.includes('/rating/requests/')) {
      if (step === 'replay') return failure(404);
    } else return Response.json(own);
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  await screen.findByRole('button', {name: '4'});
  click('4');
  click('Оценить');
  await screen.findByText(/Откройте приложение заново/);
  await waitFor((): void => {expect(sessionStorage.length).toBe(step === 'submit' ? 0 : 1);});
});

it('removes private details on role loss and returns to a filtered empty list when permitted again', async (): Promise<void> => {
  let denied = false;
  const calls = start('/admin/votes', ({url}: Call): Response => {
    if (denied) return failure(403);
    return Response.json({items: url.searchParams.has('status') ? [] : [adminVote]});
  }, true);
  fireEvent.click(await screen.findByRole('link', {name: /REAL/}));
  await screen.findByText('9876543210');
  denied = true;
  fireEvent.focus(window);
  expect(await screen.findByRole('alert')).toHaveTextContent('Недостаточно прав');
  expect(screen.queryByText('9876543210')).toBeNull();
  denied = false;
  click('Назад');
  fireEvent.change(await screen.findByRole('combobox', {name: 'Статус'}), {target: {value: 'blocked'}});
  await screen.findByText('Нет оценок для модерации.');
  expect(calls.at(-1)?.url.searchParams.get('status')).toBe('blocked');
});

it('opens an administrative market rating, returns from its votes and keeps trading metrics independent', async (): Promise<void> => {
  const calls = start('/admin/markets/' + marketId + '/metrics', ({url}: Call): Response => {
    if (url.pathname.endsWith('/votes')) return Response.json({items: [adminVote]});
    return Response.json({...quote, basePriceMinor: '10000', baseCapitalizationMinor: '1000000', reserveQuantity: '95',
      version: 'PriceStrategyV3', precisionVersion: 'rat-amm-v1', snapshotId: '11', K: '1.0005',
      pricingModel: 'amm', virtualSharesAtOpen: '200', spreadPercent: '10'});
  }, true);
  await screen.findByText('Рейтинг игроков');
  expect(screen.getByText('3,38 из 5')).toBeInTheDocument();
  expect(screen.getByText('1,0005')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', {name: /Голоса за REAL/}));
  await screen.findByRole('link', {name: /REAL/});
  expect(calls.at(-1)?.url.searchParams.get('marketId')).toBe(marketId);
  click('Назад');
  await screen.findByText('Автоматический маркетмейкер');
});

it('ignores a late response from the previous sort and rejects mixed generations', async (): Promise<void> => {
  let release!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve: (response: Response) => void): void => {release = resolve;});
  const calls = start('/markets', ({url}: Call): Response | Promise<Response> => {
    if (!url.searchParams.has('top')) return Response.json({items: [quote]});
    if (url.searchParams.get('top') === 'votes') return delayed;
    return Response.json({items: [ranked], publishedAt: asOf});
  });
  await screen.findByRole('link', {name: /REAL/});
  click('Голоса');
  await waitFor((): void => {expect(calls.at(-1)?.url.searchParams.get('top')).toBe('votes');});
  click('Сделки');
  await screen.findByRole('alert');
  await act(async (): Promise<void> => {release(Response.json({items: [ranked], publishedAt}));});
  expect(screen.queryByRole('link', {name: /REAL/})).toBeNull();
  expect(screen.getByRole('button', {name: 'Сделки'})).toHaveAttribute('aria-pressed', 'true');
});

it.each([false, true])('recovers a vote from the balance after a lost response, replacement %s', async (replace: boolean): Promise<void> => {
  let available = false;
  let current = replace ? {...saved, value: 4} : own;
  const recorded = {...saved, revision: replace ? '2' : '1'};
  const calls = start(votePath, ({url, method}: Call): Response => {
    if (method === 'PUT') {
      if (replace) current = recorded;
      throw Error('lost');
    }
    if (url.pathname.endsWith('/markets')) return Response.json({items: [quote]});
    if (url.pathname.includes('/rating/requests/')) return available ? confirmed(url.pathname.split('/').at(-1), recorded) : failure(503);
    return Response.json(current);
  });
  await screen.findByRole('button', {name: '5'});
  click('5');
  click(replace ? 'Сохранить' : 'Оценить');
  expect(await screen.findByRole('alert')).toHaveTextContent(/неизвестен/);
  const marker = sessionStorage.getItem('botx.pending.rating');
  expect(JSON.parse(marker ?? '{}')).toEqual({userId: '1', requestId: expect.any(String)});
  await screen.findByText(replace ? 'Ваша оценка · 5 из 5' : 'Ваша оценка · Пока нет');
  expect(screen.queryByRole('button', {name: 'Оценить'})).toBeNull();
  click('К акции');
  await screen.findByRole('link', {name: /Показатели рынка/});
  click('Назад');
  await screen.findByRole('list', {name: 'Акции ботов'});
  click('Назад');
  available = true;
  fireEvent.click(await screen.findByRole('button', {name: 'Проверить результат по оценке'}));
  await screen.findByRole('heading', {name: replace ? 'Оценка изменена' : 'Оценка сохранена'});
  if (replace) {
    expect(screen.getByText('Было').parentElement).toHaveTextContent('4 из 5');
    expect(screen.getByText('Стало').parentElement).toHaveTextContent('5 из 5');
  }
  expect(sessionStorage.getItem('botx.pending.rating')).toBeNull();
  expect(calls.filter(({method}: Call): boolean => method === 'PUT')).toHaveLength(1);
});

it('prevents approval if another vote by the same player changes while deletion is being reviewed', async (): Promise<void> => {
  let current = adminVote;
  const calls = start('/admin/votes/18', (): Response => Response.json({items: [current]}), true);
  fireEvent.click(await screen.findByRole('button', {name: 'Удалённый аккаунт'}));
  fireEvent.change(screen.getByRole('textbox', {name: 'Причина'}), {target: {value: 'Удаление подтверждено'}});
  click('Продолжить');
  current = {...adminVote, userRevision: '30'};
  fireEvent.focus(window);
  expect(await screen.findByRole('alert')).toHaveTextContent(/изменились/);
  expect(screen.queryByRole('button', {name: 'Подтвердить'})).toBeNull();
  click('Отмена');
  expect(screen.getByRole('button', {name: 'Исключить голос'})).toBeInTheDocument();
  expect(calls.every(({method}: Call): boolean => method === 'GET')).toBe(true);
});
