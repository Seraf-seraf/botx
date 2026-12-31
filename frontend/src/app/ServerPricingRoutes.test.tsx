import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';
import type {TelegramApp} from '../shared/telegram/bridge';

const scrollTo = HTMLElement.prototype.scrollTo;
const marketId = '9007199254740993';
const price = '9007199254740993';
const asOf = '2026-12-27T13:16:30Z';
const quote = {
  marketId, botId: '4', ticker: 'REAL', username: 'real_bot', status: 'open', revision: '2', asOf,
  pricingModel: 'amm', virtualSharesAtOpen: '200', spreadPercent: '10',
  issuedQuantity: '100', priceMinor: price, capitalizationMinor: '900719925474099300', turnoverMinor: '12500',
  N: '2', Q: '5', T24h: '10', U24h: '3', activityTrusted: true, sourceStatus: 'stale',
  dataStatus: 'stale', tradingEnabled: false,
};
function series(range: string): object {
  return {marketId, range, asOf, points: [
    {revision: '1', asOf: '2026-12-27T13:16:15Z', priceMinor: '9007199254740992'},
    {revision: '2', asOf, priceMinor: price},
  ]};
}
type Reply = (uri: URL) => Response | Promise<Response>;
function start(path: string, reply: Reply, admin = false, back?: TelegramApp['BackButton']): string[] {
  const calls: string[] = [];
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {initData: 'signed', platform: 'web', BackButton: back}});
  vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
    if (input.endsWith('/auth/telegram')) {
      return Response.json({accessToken: 'token', user: {id: '1', roles: admin ? ['admin', 'player'] : ['player']}});
    }
    if (input.endsWith('/wallet')) return Response.json({availableMinor: '1000', lockedMinor: '0', granted: true, ready: true});
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer token');
    calls.push(input);
    return reply(new URL(input, 'https://botx.test'));
  });
  window.location.hash = '#' + path;
  render(<App />);
  return calls;
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scrollTo;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.location.hash = '';
});

it('keeps the bot icon visible until Telegram has supplied a photo', async (): Promise<void> => {
  start('/markets', () => Response.json({items: [quote]}));
  const link = await screen.findByRole('link', {name: /REAL/});
  expect(link.querySelector('[data-icon="robot"]')).toBeVisible();
  const photo = link.querySelector('img')!;
  fireEvent.load(photo);
  expect(link.querySelector('[data-icon="robot"]')).toBeNull();
  expect(photo).toBeVisible();
});

it('shows the bot photo on the market and keeps the quote usable if the photo fails', async (): Promise<void> => {
  start('/markets', () => Response.json({items: [quote]}));
  const link = await screen.findByRole('link', {name: /REAL/});
  const photo = link.querySelector('img');
  expect(photo).toHaveAttribute('src', 'https://t.me/i/userpic/320/real_bot.jpg');
  expect(photo).toHaveAttribute('referrerpolicy', 'no-referrer');
  fireEvent.error(photo!);
  expect(link.querySelector('img')).toBeNull();
  expect(link.querySelector('[data-icon="robot"]')).toBeInTheDocument();
  expect(link).toHaveAttribute('href', '#/asset/' + marketId);
});

it('links the balance and compares only full weeks, including the selected leaderboard', async (): Promise<void> => {
  const weekPricesMinor = ['90071992547409930', '9007199254740993', '10000', '12000', '12500', '12200', '12800'];
  start('/markets', (uri: URL): Response => {
    if (uri.searchParams.has('top')) {
      const voteSummary = {score: '3.50', rank: '1', n: '6', publishedAt: asOf};
      return Response.json({publishedAt: asOf, items: [{...quote, priceMinor: '11000', weekPricesMinor: Array(7).fill('10000'), voteSummary}]});
    }
    return Response.json({items: [{...quote, weekPricesMinor}, {...quote, marketId: '5', ticker: 'NEW', weekPricesMinor: ['8000']}]});
  });
  expect(await screen.findByRole('link', {name: /Баланс.*10,00 BC/})).toHaveAttribute('href', '#/balance');
  expect(await screen.findByRole('link', {name: /REAL/})).toHaveTextContent('−90,00% за 7 дней');
  expect(screen.getByRole('link', {name: /NEW/})).not.toHaveTextContent('%');
  fireEvent.click(screen.getByRole('button', {name: 'По убыванию'}));
  expect(await screen.findByText('+10,00% за 7 дней')).toBeInTheDocument();
});

it('navigates from balance to a real quote, scales adjacent large prices, and returns with the range and search intact', async (): Promise<void> => {
  const calls = start('/balance', (uri: URL): Response => {
    if (uri.pathname.endsWith('/markets')) return Response.json({items: [quote]});
    if (uri.pathname.endsWith('/history')) return Response.json(series(uri.searchParams.get('range') ?? ''));
    return Response.json({...quote, tradingStatus: 'suspended', marketRevision: '2', serverTime: asOf,
      tradingEnabled: false, buyEnabled: false, sellEnabled: false, availableToBuy: '0'});
  });
  fireEvent.click(await screen.findByRole('link', {name: 'Биржа'}));
  const field = await screen.findByRole('searchbox');
  fireEvent.change(field, {target: {value: 'real'}});
  fireEvent.click(await screen.findByRole('link', {name: /REAL/}));
  expect(await screen.findByText('90 071 992 547 409,93 BC')).toBeInTheDocument();
  expect(screen.getByRole('article').querySelector('img')).toHaveAttribute('src', 'https://t.me/i/userpic/320/real_bot.jpg');
  expect(screen.getByText(/Данные устарели/)).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Купить'})).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Продать'})).toBeDisabled();
  const line = document.querySelector('polyline');
  expect(line?.getAttribute('points')).toBe('4.00,146.00 336.00,4.00');
  for (const [label, range] of [['1Ч', '1h'], ['7Д', '7d'], ['30Д', '30d']] as const) {
    fireEvent.click(screen.getByRole('button', {name: label}));
    await waitFor((): void => {expect(screen.getByRole('button', {name: label})).toHaveAttribute('aria-pressed', 'true');});
    expect(calls).toContain('/api/v1/markets/' + marketId + '/history?range=' + range);
  }
  expect(calls).toContain('/api/v1/markets?search=real');
  expect(calls).toContain('/api/v1/markets/' + marketId + '/history?range=1d');
  fireEvent.click(screen.getByRole('link', {name: /Показатели рынка/}));
  expect(await screen.findByText('9 007 199 254 740 993,00 BC')).toBeInTheDocument();
  expect(screen.getByText('Доступно к покупке')).toBeInTheDocument();
  expect(screen.getByText('Разница цен покупки и продажи')).toBeInTheDocument();
  expect(screen.getByText('10%')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('button', {name: '30Д'})).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('searchbox')).toHaveValue('real');
});

it.each(['/markets?q=Real&top=votes&direction=asc', '/portfolio'])(
  'returns through the chart from bot news to the original %s', async (origin: string): Promise<void> => {
    let press: (() => void) | undefined;
    const telegram = origin === '/portfolio';
    const button = {
      show: vi.fn(), hide: vi.fn(),
      onClick: (handler: () => void): void => {press = handler;},
      offClick: (): void => {press = undefined;},
    };
    const back = (): void => {
      if (telegram) act((): void => press!());
      else fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
    };
    start(origin, (uri: URL): Response => {
      const {pathname, searchParams} = uri;
      if (pathname.endsWith('/portfolio')) {
        const valuation = {valueMinor: price, costMinor: price, unrealizedMinor: '0', realizedMinor: '0'};
        return Response.json({...valuation, availableMinor: '1000', items: [{...valuation, marketId,
          ticker: 'REAL', username: 'real_bot', status: 'listed', quantity: '1', sharePercent: '100',
          issuePercent: '1', priceMinor: price}]});
      }
      if (pathname.endsWith('/markets')) {
        const voteSummary = {score: '3.50', rank: '1', n: '6', publishedAt: asOf};
        return Response.json({publishedAt: asOf, items: [{...quote, voteSummary}]});
      }
      if (pathname.endsWith('/news')) return Response.json({items: []});
      if (pathname.endsWith('/news/bots/4')) {
        return Response.json({botId: '4', name: 'RealBot', username: quote.username, marketId, subscribed: false});
      }
      if (pathname.endsWith('/history')) return Response.json(series(searchParams.get('range') ?? ''));
      return Response.json(quote);
    }, false, telegram ? button : undefined);
    fireEvent.click(await screen.findByRole('link', {name: /REAL/}));
    fireEvent.click(await screen.findByRole('button', {name: '7Д'}));
    await waitFor((): void => {expect(screen.getByRole('button', {name: '7Д'})).toHaveAttribute('aria-pressed', 'true');});
    fireEvent.click(await screen.findByRole('link', {name: /Новости @real_bot/}));
    await screen.findByRole('heading', {name: 'Новости RealBot'});
    back();
    expect(await screen.findByRole('button', {name: '7Д'})).toHaveAttribute('aria-pressed', 'true');
    back();
    await screen.findByRole('link', {name: /REAL.*@real_bot/});
    expect(window.location.hash).toBe('#' + origin);
  });

it('does not present malformed values as zero and replaces the chart on retry', async (): Promise<void> => {
  let incomplete = true;
  start('/asset/' + marketId, (uri: URL): Response => {
    if (uri.pathname.endsWith('/history')) return Response.json(series('1d'));
    return Response.json(incomplete ? {...quote, priceMinor: undefined} : quote);
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось/);
  expect(screen.queryByText('0,00 BC')).toBeNull();
  incomplete = false;
  fireEvent.click(screen.getByRole('button', {name: 'Повторить'}));
  expect(await screen.findByRole('link', {name: /Показатели рынка/})).toBeInTheDocument();
  fireEvent.focus(window);
  await waitFor((): void => {expect(document.querySelector('polyline')?.getAttribute('points')?.split(' ')).toHaveLength(2);});
});

it.each([false, true])('shows one pending market retry and restores the list (cached: %s)', async (cached: boolean): Promise<void> => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve): void => {finish = resolve;});
  let fail = !cached;
  const calls = start('/markets', (): Promise<Response> | Response => {
    if (!fail) return Response.json({items: [{...quote, ticker: 'FIRST'}]});
    if (calls.length === (cached ? 2 : 1)) throw new TypeError('Failed to fetch');
    return pending;
  });
  if (cached) {
    await screen.findByText('FIRST');
    fail = true;
    fireEvent.focus(window);
  }
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось обновить данные.');
  const beforeRetry = calls.length;
  const retry = screen.getByRole('button', {name: 'Повторить'});
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(calls).toHaveLength(beforeRetry + 1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', {name: 'Повторить'})).toBeNull();
  if (cached) {
    expect(screen.getByText('FIRST')).toBeVisible();
    expect(screen.getByText('Обновляем данные…')).toBeVisible();
  } else {
    expect(screen.getByRole('status', {name: 'Загрузка котировок'})).toBeVisible();
  }
  await act(async (): Promise<void> => {finish(Response.json({items: [quote]}));});
  expect(await screen.findByRole('link', {name: /REAL/})).toBeVisible();
  expect(screen.queryByText('FIRST')).toBeNull();
  expect(screen.queryByText('Обновляем данные…')).toBeNull();
  expect(screen.queryByRole('status', {name: 'Загрузка котировок'})).toBeNull();
});

it('pauses market requests for long searches until the query fits the limit', async (): Promise<void> => {
  const calls = start('/markets', () => Response.json({items: [quote]}));
  await screen.findByRole('link', {name: /REAL/});
  const search = screen.getByRole('searchbox');
  const limit = 'а'.repeat(65);
  fireEvent.change(search, {target: {value: limit + 'б'}});
  expect(await screen.findByRole('alert')).toHaveTextContent('Введите не больше 65 символов');
  fireEvent.focus(window);
  expect(screen.queryByRole('link', {name: /REAL/})).toBeNull();
  expect(calls).toEqual(['/api/v1/markets']);
  fireEvent.change(search, {target: {value: ' ' + limit + ' '}});
  await screen.findByRole('link', {name: /REAL/});
  expect(calls.at(-1)).toBe('/api/v1/markets?search=' + encodeURIComponent(limit));
});

it('paginates, ignores late search responses, and stops polling after leaving the screen', async (): Promise<void> => {
  let resolveOld!: (result: Response) => void;
  const old = new Promise<Response>((resolve): void => {resolveOld = resolve;});
  const calls = start('/markets', (uri: URL): Promise<Response> | Response => {
    const term = uri.searchParams.get('search');
    if (term === 'old') return old;
    if (term === 'missing') return Response.json({items: []});
    if (uri.searchParams.get('cursor')) return Response.json({items: [{...quote, ticker: 'NEXT', marketId: '88'}]});
    return Response.json({items: [quote], nextCursor: price + ':' + marketId});
  });
  fireEvent.click(await screen.findByRole('button', {name: 'Следующая страница'}));
  expect(await screen.findByRole('link', {name: /NEXT/})).toBeInTheDocument();
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, {target: {value: 'old'}});
  await waitFor((): void => {expect(calls).toContain('/api/v1/markets?search=old');});
  fireEvent.change(search, {target: {value: 'missing'}});
  expect(await screen.findByText('Бот не найден')).toBeInTheDocument();
  await act(async (): Promise<void> => {resolveOld(Response.json({items: [quote]}));});
  expect(screen.queryByRole('link', {name: /REAL/})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('link', {name: 'Биржа'})).toBeInTheDocument();
  const last = calls.length;
  fireEvent.focus(window);
  expect(calls).toHaveLength(last);
});

it('blocks administrative diagnostics for a player without querying the admin API', async (): Promise<void> => {
  const calls = start('/admin/settings/quotes', (): Response => Response.json({}));
  expect(await screen.findByRole('link', {name: 'Биржа'})).toBeInTheDocument();
  expect(calls).toHaveLength(0);
});

it('keeps long AMM coefficients compact and exposes their original decimals on request', async (): Promise<void> => {
  start('/admin/markets/' + marketId + '/metrics', (): Response => Response.json({
    ...quote, basePriceMinor: '10000', baseCapitalizationMinor: '1000000', reserveQuantity: '95',
    version: 'PriceStrategyV3', precisionVersion: 'rat-amm-v1', snapshotId: '11', K: '0.98776',
  }), true);
  expect(await screen.findByText('Автоматический маркетмейкер')).toBeVisible();
  expect(screen.getByText('≈0,9878')).toBeVisible();
  const toggle = screen.getByText('Точные значения');
  expect(screen.getByText('0,98776')).not.toBeVisible();
  fireEvent.click(toggle);
  expect(screen.getByText('0,98776')).toBeVisible();
  fireEvent.click(toggle);
  expect(screen.getByText('0,98776')).not.toBeVisible();
});

it('shows actual calculation and provider values and clears diagnostics when permission is revoked', async (): Promise<void> => {
  let revoked = false;
  start('/admin/markets/' + marketId + '/metrics', (uri: URL): Response => {
    if (revoked) return Response.json({code: 'forbidden'}, {status: 403});
    if (uri.pathname.endsWith('/quote-source')) {
      return Response.json({provider: 'Bybit', status: 'stale', snapshotId: '11', K: '1.0005', btcChangePercent: '5',
        gramChangePercent: '-2', btcAt: asOf, gramAt: asOf, lastSuccessAt: asOf, lastAttemptAt: asOf, slot: asOf, attempts: '2'});
    }
    return Response.json({...quote, basePriceMinor: '10000', baseCapitalizationMinor: '1000000', reserveQuantity: '95',
      version: 'PriceStrategyV3', precisionVersion: 'rat-amm-v1', snapshotId: '11', K: '1.0005',
      pricingModel: 'amm', virtualSharesAtOpen: '200', spreadPercent: '10'});
  }, true);
  expect(await screen.findByText('Автоматический маркетмейкер')).toBeInTheDocument();
  expect(screen.getByText('10%')).toBeInTheDocument();
  expect(screen.queryByText('Точные значения')).toBeNull();
  fireEvent.click(screen.getByRole('link', {name: /Криптокотировки/}));
  expect(await screen.findByText('Bybit')).toBeInTheDocument();
  expect(screen.getByText(/обе котировки каждые 30 секунд/)).toBeInTheDocument();
  expect(screen.getByText('−2%')).toBeInTheDocument();
  revoked = true;
  fireEvent.focus(window);
  expect(await screen.findByRole('alert')).toHaveTextContent('Недостаточно прав');
  expect(screen.queryByText('Bybit')).toBeNull();
});

it('refreshes an open list in place every 15 seconds and releases its timer on exit', async (): Promise<void> => {
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
  let shown = 0;
  const calls = start('/markets', (): Response => {
    shown++;
    return Response.json({items: [{...quote, ticker: shown === 1 ? 'FIRST' : 'SECOND'}]});
  });
  expect(await screen.findByText('FIRST')).toBeInTheDocument();
  await act(async (): Promise<void> => {await vi.advanceTimersByTimeAsync(15_000);});
  expect(await screen.findByText('SECOND')).toBeInTheDocument();
  expect(screen.queryByText('FIRST')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('link', {name: 'Биржа'})).toBeInTheDocument();
  const total = calls.length;
  await act(async (): Promise<void> => {await vi.advanceTimersByTimeAsync(30_000);});
  expect(calls).toHaveLength(total);
});

it('refetches the snapshot across a tick and never combines unrelated revisions', async (): Promise<void> => {
  let attempts = 0;
  start('/asset/' + marketId, (uri: URL): Response => {
    if (uri.pathname.endsWith('/history')) return Response.json(series('1d'));
    attempts++;
    return Response.json({...quote, revision: attempts === 1 ? '1' : '2'});
  });
  expect(await screen.findByRole('link', {name: /Показатели рынка/})).toBeInTheDocument();
  expect(attempts).toBe(2);
});

it('keeps unpublished issuance separate and leaves absent external values unavailable', async (): Promise<void> => {
  start('/admin/markets/12/metrics', (): Response => Response.json({
    marketId: '12', botId: '4', ticker: 'PENDING', username: 'test_bot', status: 'awaiting_open',
    issuedQuantity: '100', basePriceMinor: '15000', baseCapitalizationMinor: '1500000', reserveQuantity: '100',
  }), true);
  expect(await screen.findByText(/Ожидает открытия/)).toBeInTheDocument();
  expect(screen.queryByText('Цена акции')).toBeNull();
  expect(screen.getByText('150,00 BC')).toBeInTheDocument();
});

it('does not fabricate provider percentages before the first snapshot', async (): Promise<void> => {
  start('/admin/settings/quotes', (): Response => Response.json({provider: 'Bybit', status: 'unavailable', K: '1', attempts: '0'}), true);
  expect(await screen.findByText(/Данные Bybit пока недоступны/)).toBeInTheDocument();
  expect(screen.queryByText(/0%/)).toBeNull();
});
