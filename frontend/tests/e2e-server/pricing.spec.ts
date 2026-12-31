import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {Browser, Page, Response} from '@playwright/test';
import type {MarketDiagnostics, QuoteSourceInfo} from '../../src/shared/data/admin-contracts';
import type {MarketPoint, MarketSeries, PublishedMarket} from '../../src/shared/data/contracts';

const playerId = 300;
const adminId = 100;
const ticker = 'ORBIT';
const checkpoint = process.env.BOTX_E2E_PRICING!;

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

function financialState(): string {
  return query(`SELECT
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM wallets w),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY operation_id, wallet_id) FROM postings p),
    (SELECT count(*) FROM operations WHERE status='confirmed')`);
}

function signedLaunch(id: number): string {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: randomUUID(), user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...fields].map(([name, value]): string => name + '=' + value).join('\n');
  fields.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return fields.toString();
}

async function open(browser: Browser, id: number): Promise<Page> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  // Only Telegram is local to the browser. All BOTX responses come from serve.
  await page.route('https://telegram.org/**', (route): Promise<void> => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram = ' + JSON.stringify({WebApp: {initData: signedLaunch(id), platform: 'web'}}),
  }));
  const walletResponse = page.waitForResponse((response: Response): boolean =>
    response.url().endsWith('/api/v1/wallet') && response.request().method() === 'GET');
  await page.goto('/#/balance');
  const wallet = await walletResponse;
  expect(wallet.status(), await wallet.text()).toBe(200);
  await expect(page.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  return page;
}

const capture = mobileScreens();

async function response<T>(page: Page, path: string): Promise<T> {
  const reply = await page.waitForResponse((result: Response): boolean => result.url().endsWith('/api/v1' + path), {timeout: 8_000});
  expect(reply.status()).toBe(200);
  return reply.json();
}

interface Cards {
  quote: PublishedMarket;
  series: MarketSeries;
  metrics: MarketDiagnostics;
}

async function cards(player: Page, admin: Page, id: string): Promise<Cards> {
  const path = '/markets/' + id;
  // A tick can land between the two independent clients. In that case
  // open the same cards again to compare a single publication.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [quote, series, metrics] = await Promise.all([
      response<PublishedMarket>(player, path),
      response<MarketSeries>(player, path + '/history?range=1d'),
      response<MarketDiagnostics>(admin, '/admin' + path + '/metrics'),
      player.getByRole('link', {name: /ORBIT/}).click(),
      admin.getByRole('link', {name: /ORBIT/}).click(),
    ]);
    if (metrics.status === 'open' && quote.revision === metrics.revision && quote.revision === series.points.at(-1)?.revision) {
      return {quote, series, metrics};
    }
    await Promise.all([player, admin].map((page: Page): Promise<void> => page.getByRole('button', {name: 'Назад'}).click()));
  }
  throw Error('Could not compare the two clients at one market revision');
}

function bc(minor: string): string {
  return (BigInt(minor) / 100n).toLocaleString('ru-RU') + ',' + minor.slice(-2) + ' BC';
}

async function checkChart(player: Page, series: MarketSeries): Promise<void> {
  const latest = series.points.at(-1)!;
  await expect(player.locator('time')).toHaveAttribute('datetime', latest.asOf);
  await expect(player.getByText(bc(latest.priceMinor), {exact: true})).toBeVisible();
  const line = player.getByRole('img', {name: /Изменение цены/}).locator('polyline');
  await expect(line).toBeVisible();
  expect((await line.getAttribute('points'))?.split(' ')).toHaveLength(series.points.length);
}

interface Checkpoint {
  points: readonly MarketPoint[];
  source: string;
  openedAt: string;
  lastGrowthAt: string;
  finances: string;
}

async function inspect(browser: Browser, previous?: Checkpoint): Promise<Checkpoint> {
  const finances = financialState();
  const id = query("SELECT id FROM markets WHERE ticker='ORBIT'");
  expect(id).toMatch(/^[1-9]\d*$/);
  expect(query(`SELECT count(*) FROM markets m LEFT JOIN market_price_state s ON s.market_id=m.id
    WHERE ticker='NAVI' AND status='awaiting_open' AND s.revision IS NULL`)).toBe('1');
  const [player, admin] = await Promise.all([open(browser, playerId), open(browser, adminId)]);
  if (!previous) await capture(player, 'pricing-balance');
  const marketsResponse = player.waitForResponse((response: Response): boolean =>
    new URL(response.url()).pathname.endsWith('/api/v1/markets') && response.request().method() === 'GET');
  await player.getByRole('link', {name: 'Биржа', exact: true}).click();
  const markets = await marketsResponse;
  expect(markets.status(), await markets.text()).toBe(200);
  await expect(player.getByRole('link', {name: /ORBIT/})).toBeVisible();
  if (!previous) await capture(player, 'pricing-markets');
  await expect(player.getByText('NAVI')).toHaveCount(0);
  await admin.getByRole('button', {name: 'Администрирование'}).click();
  await admin.getByRole('link', {name: 'Рынки'}).click();
  await expect(admin.getByRole('link', {name: /ORBIT/})).toBeVisible();
  const {quote, series, metrics} = await cards(player, admin, id);
  expect(quote).toMatchObject({
    marketId: id, ticker, dataStatus: 'stale', tradingEnabled: false,
    N: '1', Q: '2', U24h: '1', T24h: '1', activityTrusted: true,
    pricingModel: 'amm', virtualSharesAtOpen: '200', spreadPercent: '10',
  });
  expect(quote).not.toHaveProperty('L');
  expect(quote).not.toHaveProperty('D');
  const {ownQuantity, availableToSell, hasActiveQuote, serverTime, ...publicQuote} = quote;
  expect(ownQuantity).toBe('0');
  expect(availableToSell).toBe('0');
  expect(hasActiveQuote).toBe(false);
  expect(quote.heldForBuy).toBe('0');
  if (quote.tradingStatus === undefined) {
    expect(serverTime).toBeUndefined();
  } else {
    if (!serverTime) throw Error('Missing player market server time');
    expect(Date.parse(serverTime)).toBeGreaterThan(0);
  }
  expect(metrics).not.toHaveProperty('ownQuantity');
  expect(metrics).not.toHaveProperty('availableToSell');
  expect(metrics).not.toHaveProperty('hasActiveQuote');
  expect(metrics).not.toHaveProperty('buyoutReceiptId');
  expect(metrics).toMatchObject({...publicQuote, K: '1.0005', reserveQuantity: '98',
    version: 'PriceStrategyV3', precisionVersion: 'rat-amm-v1', virtualSharesAtOpen: '200', spreadPercent: '10'});
  for (const legacy of ['H', 'D', 'S', 'A', 'L', 'Lwindow', 'windowStart']) expect(metrics).not.toHaveProperty(legacy);
  if (metrics.status !== 'open' || !metrics.lastGrowthAt) throw Error('Missing fixture execution');
  expect(series.points.at(-1)).toEqual({revision: quote.revision, asOf: quote.asOf, priceMinor: quote.priceMinor});
  expect(series.points.length).toBeGreaterThanOrEqual(3);
  expect(series.points[1]?.asOf).toBe(metrics.lastGrowthAt);
  await checkChart(player, series);
  await expect(player.getByText('Данные устарели')).toBeVisible();
  await expect(player.getByRole('button', {name: 'Купить'})).toBeDisabled();
  await expect(player.getByRole('button', {name: 'Продать'})).toBeDisabled();
  await expect(admin.getByText(bc(quote.priceMinor), {exact: true})).toBeVisible();
  await expect(admin.locator('time[datetime="' + quote.asOf + '"]')).toBeVisible();
  await expect(admin.getByText('1,0005')).toBeVisible();
  await expect(admin.getByText('PriceStrategyV3')).toBeVisible();
  await expect(admin.getByText('Разница цен покупки и продажи')).toBeVisible();
  if (!previous) await Promise.all([capture(player, 'pricing-asset'), capture(admin, 'pricing-metrics')]);
  const [provider] = await Promise.all([
    response<QuoteSourceInfo>(admin, '/admin/quote-source'),
    admin.getByRole('link', {name: /Криптокотировки/}).click(),
  ]);
  expect(provider).toMatchObject({
    status: 'stale', K: '1.0005', snapshotId: metrics.snapshotId, btcChangePercent: '5', gramChangePercent: '-2',
  });
  await expect.poll((): string => query('SELECT last_error FROM crypto_source_state')).toBe('invalid');
  await expect(admin.getByText(/Данные устарели/)).toBeVisible();
  for (const text of ['+5%', '−2%', '1,0005']) await expect(admin.getByText(text, {exact: true})).toBeVisible();

  let points = series.points;
  if (!previous) {
    await capture(admin, 'pricing-bybit');
    const newer = await player.waitForResponse(async (result: Response): Promise<boolean> => {
      if (!result.url().endsWith('/markets/' + id + '/history?range=1d') || !result.ok()) return false;
      const next: MarketSeries = await result.json();
      return next.asOf !== series.asOf;
    }, {timeout: 35_000});
    const refreshed: MarketSeries = await newer.json();
    points = refreshed.points;
    expect(points.slice(0, series.points.length)).toEqual(series.points);
    expect(points.length).toBeGreaterThan(series.points.length);
    expect(points.at(-1)?.priceMinor).toBe(quote.priceMinor);
    await checkChart(player, refreshed);
    await player.getByRole('link', {name: 'Показатели рынка'}).click();
    await expect(player.getByText('Разница цен покупки и продажи')).toBeVisible();
    await expect(player.getByText('10%', {exact: true})).toBeVisible();
    await capture(player, 'pricing-player-metrics');
  }
  const openedAt = query('SELECT opened_at FROM market_price_state');
  expect(Date.parse(openedAt)).toBe(Date.parse(points[0]!.asOf));
  expect(query('SELECT count(*) FROM market_fills')).toBe('1');
  expect(query('SELECT count(*) FROM crypto_snapshots')).toBe('1');
  if (provider.status === 'unavailable') throw Error('Missing source snapshot');
  const source = [provider.snapshotId, provider.slot, provider.btcAt, provider.gramAt, provider.lastSuccessAt].join('|');
  expect(financialState()).toBe(finances);
  await Promise.all([player.close(), admin.close()]);
  return {points, openedAt, lastGrowthAt: metrics.lastGrowthAt, source, finances};
}

test('pricing initial', async ({browser}): Promise<void> => {
  writeFileSync(checkpoint, JSON.stringify(await inspect(browser)), {flag: 'wx'});
});

test('pricing restart', async ({browser}): Promise<void> => {
  const previous: Checkpoint = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const current = await inspect(browser, previous);
  expect({...current, points: current.points.slice(0, previous.points.length)}).toEqual(previous);
});
