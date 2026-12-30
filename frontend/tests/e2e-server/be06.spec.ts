import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {Browser, Page, Response} from '@playwright/test';
import type {Delisting, MarketResult, Payout} from '../../src/shared/data/admin-contracts';
import type {ExecutionQuote, PersonalReceipt, Portfolio, TradeResult, TradeSide} from '../../src/shared/data/contracts';
import type {Session} from '../../src/shared/data/economy-client';

const checkpoint = process.env.BOTX_E2E_TRADING!;
const dayMs = 24 * 60 * 60 * 1_000;
const workerTimeoutMs = 12_000;
const marketRefreshTimeoutMs = 20_000;
const minWarningGapPx = 12;
const adminId = 100;
const ownerId = 200;
const playerId = 300;

interface Account {
  page: Page;
  session: Session;
}

interface Execution extends TradeResult {
  receipt: PersonalReceipt;
}

interface Checkpoint {
  marketId: string;
  bought: Execution;
  sold: Execution;
  drainedMinor: string;
}

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

function financialState(): string {
  return query(`SELECT
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM wallets w),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY operation_id,wallet_id) FROM postings p),
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY market_id,player_id) FROM positions h),
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM trade_receipts r),
    (SELECT count(*) FROM operations WHERE status='confirmed'),
    (SELECT count(*) FROM market_fills)`);
}

function checkSupply(): void {
  expect(query('SELECT SUM(available_minor+locked_minor) FROM wallets')).toBe('13400100');
  const [locked, covered] = query(`SELECT
    (SELECT SUM(locked_minor) FROM wallets),
    COALESCE((
      SELECT SUM(CEIL(m.base_price_minor::numeric * 2::numeric * m.issued_quantity *
        (m.issued_quantity-t.reserve_quantity) /
        (2::numeric*m.issued_quantity-(m.issued_quantity-t.reserve_quantity))))
      FROM markets m JOIN trading_markets t ON t.market_id=m.id
      WHERE t.status IN ('listed','suspended','sell_only')
    ),0)`).split('|');
  expect(locked).toBe(covered);
  expect(
    query(`SELECT t.reserve_quantity + COALESCE(SUM(p.quantity),0)
    FROM markets m JOIN trading_markets t ON m.id=t.market_id LEFT JOIN positions p USING(market_id)
    WHERE m.ticker='NAVI' GROUP BY t.market_id`),
  ).toBe('10000');
}

function signedLaunch(id: number): string {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
    user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...fields].map(([name, value]): string => name + '=' + value).join('\n');
  fields.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return fields.toString();
}

function response(page: Page, path: string, method = 'GET'): Promise<Response> {
  return page.waitForResponse(
    (reply: Response): boolean => reply.url().endsWith('/api/v1' + path) && reply.request().method() === method,
  );
}

async function open(browser: Browser, id: number): Promise<Account> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  await page.route(
    'https://telegram.org/**',
    (route): Promise<void> =>
      route.fulfill({
        contentType: 'application/javascript',
        body: 'window.Telegram = ' + JSON.stringify({WebApp: {initData: signedLaunch(id), platform: 'web'}}),
      }),
  );
  const login = response(page, '/auth/telegram', 'POST');
  await page.goto('/#/balance');
  await expect(page.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  return {page, session: await (await login).json()};
}

const capture = mobileScreens('be06-');

async function click(page: Page, name: string): Promise<void> {
  await page.getByRole('button', {name, exact: true}).click();
}

async function saveSettings(page: Page): Promise<void> {
  await page.getByLabel('Причина').fill('Настройка торгов');
  await click(page, 'Проверить изменения');
  await click(page, 'Подтвердить');
  await expect(page.getByText('Настройки сохранены.')).toBeVisible();
  await click(page, 'Назад');
}

async function marketCommand(page: Page, action: string, confirm: string, path: string): Promise<MarketResult> {
  await click(page, action);
  await page.getByLabel('Причина').fill('Решение по NAVI');
  await click(page, 'Проверить');
  const sent = response(page, path, 'POST');
  await click(page, confirm);
  const result: MarketResult = await (await sent).json();
  expect(result).toMatchObject({status: 'confirmed', market: {ticker: 'NAVI'}});
  await expect(page.getByText(/Изменение сохранено/)).toBeVisible();
  return result;
}

async function openMarket(page: Page, id: string, session: Session): Promise<void> {
  await click(page, 'Администрирование');
  await page.getByRole('link', {name: 'Комиссии'}).click();
  await page.getByLabel('Покупка, %').fill('5');
  await page.getByLabel('Продажа, %', {exact: true}).fill('5');
  await saveSettings(page);
  await page.getByRole('link', {name: 'Лимиты и бюджеты'}).click();
  await page.getByRole('combobox', {name: 'Торговля', exact: true}).selectOption('true');
  await page.getByLabel('Максимум одной сделки, BC', {exact: true}).fill('1000000');
  await saveSettings(page);
  await page.getByRole('link', {name: 'Листинг'}).click();
  await page.getByRole('link', {name: /Навигатор.*NAVI/}).click();
  await page.getByRole('link', {name: 'Управление торгами · NAVI'}).click();
  await expect(page.getByText('Ожидает открытия', {exact: true})).toBeVisible();
  const before = financialState();
  const opened = await marketCommand(page, 'Открыть торги', 'Подтвердить открытие', '/admin/markets/' + id + '/open');
  expect(opened.market).toMatchObject({
    marketId: id,
    status: 'listed',
    issuedQuantity: '10000',
    reserveQuantity: '10000',
    openingPriceMinor: '10005',
  });
  const published = await page.request.get('/api/v1/markets/' + id, {
    headers: {authorization: 'Bearer ' + session.accessToken},
  });
  expect(published.status()).toBe(200);
  expect(await published.json()).toMatchObject({
    marketId: id,
    pricingModel: 'amm',
    virtualSharesAtOpen: '20000',
    spreadPercent: '10',
  });
  expect(financialState()).toBe(before);
  await expect(page.getByText('Торги открыты', {exact: true})).toBeVisible();
}

function amount(minor: string): string {
  return (BigInt(minor) / 100n).toLocaleString('ru-RU') + ',' + minor.padStart(2, '0').slice(-2) + ' BC';
}

async function adjustReserve(page: Page, minor: string, replenish: boolean): Promise<void> {
  await page.goto('/#/admin/adjustments');
  await page.getByLabel('Направление').selectOption(replenish ? 'debit' : 'credit');
  await page.getByLabel('ID в BOTX').fill(query('SELECT id FROM users WHERE telegram_id=400'));
  await page.getByLabel('Сумма, BC').fill(amount(minor).replace(/\s|BC/g, ''));
  await page.getByLabel('Причина').fill(replenish ? 'Возврат в резерв' : 'Начисление из резерва');
  await click(page, 'Проверить операцию');
  await click(page, 'Подтвердить');
  await expect(page.getByRole('heading', {name: /Операция №.*выполнена/})).toBeVisible();
  checkSupply();
}

async function checkOversell(page: Page): Promise<void> {
  await click(page, 'Продать');
  const input = page.getByLabel('Количество акций');
  await input.fill('4');
  const warning = page.getByRole('alert');
  await expect(warning).toContainText('Доступно для продажи: 3 шт.');
  await expect(page.getByRole('button', {name: 'Подтвердить продажу'})).toHaveCount(0);
  await capture(page, 'sell-insufficient-shares');
  const bottomPx = await input.evaluate((field: HTMLElement): number => field.parentElement!.getBoundingClientRect().bottom);
  const topPx = await warning.evaluate((alert: HTMLElement): number => alert.getBoundingClientRect().top);
  expect(topPx - bottomPx).toBeGreaterThanOrEqual(minWarningGapPx);
  await click(page, 'Указать 3 шт.');
  await expect(page.getByRole('button', {name: 'Подтвердить продажу'})).toBeEnabled();
  await click(page, 'Назад');
}

interface ExecuteOptions {
  beforeConfirm?: () => Promise<void>;
  captureConfirmed?: string;
}

async function execute(
  page: Page,
  side: TradeSide,
  quantity: string,
  expireAccess = false,
  options: ExecuteOptions = {},
): Promise<Execution> {
  const buy = side === 'buy';
  const quoted = page.waitForResponse(
    (reply: Response): boolean =>
      reply.url().endsWith('/api/v1/trade/quotes') && reply.request().postDataJSON().quantity === quantity,
  );
  await click(page, buy ? 'Купить' : 'Продать');
  await page.getByLabel('Количество акций').fill(quantity);
  let q: ExecutionQuote = await (await quoted).json();
  expect(q).toMatchObject({ticker: 'NAVI', side, quantity, rate: '5', priceBasis: 'average', spreadPercent: '10'});
  expect(Date.parse(q.expiresAt!) - Date.parse(q.issuedAt)).toBe(30_000);
  const gross = BigInt(q.grossMinor);
  const unit = BigInt(q.priceMinor);
  const shares = BigInt(quantity);
  expect((unit * 2n - 1n) * shares).toBeLessThanOrEqual(gross * 2n);
  expect(gross * 2n).toBeLessThan((unit * 2n + 1n) * shares);
  const fee = (gross * BigInt(q.rate) + 50n) / 100n;
  const net = buy ? gross + fee : gross - fee;
  expect([q.grossMinor, q.feeMinor, q.netMinor]).toEqual([String(gross), String(fee), String(net)]);
  await expect(page.getByText(amount(q.netMinor), {exact: true})).toBeVisible();
  await capture(page, side + '-quote-' + quantity);
  if (expireAccess) {
    // Let the server expire this player's access between quote and execution.
    await page.route('**/api/v1/trades', async (route): Promise<void> => {
      expect(query(`UPDATE auth_sessions SET access_expires_at = now() - interval '1 second'
        WHERE token_hash = (SELECT s.token_hash FROM auth_sessions s JOIN users u ON u.id=s.user_id
          WHERE u.telegram_id=${playerId} ORDER BY s.created_at DESC LIMIT 1)`)).toBe('UPDATE 1');
      await route.continue();
    }, {times: 1});
  }
  if (options.beforeConfirm) await options.beforeConfirm();
  const sent = response(page, '/trades', 'POST');
  const renewed = expireAccess && response(page, '/auth/refresh', 'POST');
  const retried = expireAccess && page.waitForResponse(
    (reply: Response): boolean => reply.url().endsWith('/api/v1/trades') && reply.status() !== 401,
  );
  await click(page, buy ? 'Подтвердить покупку' : 'Подтвердить продажу');
  const first = await sent;
  let reply = retried ? await retried : first;
  if (renewed) {
    expect(first.status()).toBe(401);
    expect((await renewed).status()).toBe(200);
    expect(reply.request().postDataJSON()).toEqual(first.request().postDataJSON());
  }
  let result: TradeResult = await reply.json();
  if (result.status === 'rejected') {
    expect(result.code).toBe('quote_changed');
    if (!result.quote?.quoteId) throw Error('Changed quote was not returned');
    expect(result.quote.quoteId).not.toBe(q.quoteId);
    q = result.quote;
    await expect(page.getByRole('alert')).toContainText('Условия изменились. Проверьте новую сумму.');
    await expect(page.getByText(amount(q.netMinor), {exact: true})).toBeVisible();
    await capture(page, 'changed-calculation-before-retry');
    const retriedQuote = response(page, '/trades', 'POST');
    await click(page, buy ? 'Подтвердить покупку' : 'Подтвердить продажу');
    reply = await retriedQuote;
    result = await reply.json();
  }
  if (result.status !== 'confirmed' || !result.receipt) throw Error('Trade was not confirmed after review');
  const execution: Execution = {...result, receipt: result.receipt};
  expect(execution).toMatchObject({
    kind: 'trade',
    status: 'confirmed',
    receipt: {
      side,
      quantity,
      priceBasis: 'average',
      quoteId: q.quoteId,
      priceMinor: q.priceMinor,
      grossMinor: q.grossMinor,
      feeMinor: q.feeMinor,
      netMinor: q.netMinor,
      balanceMinor: String(BigInt(q.availableMinor) + (buy ? -BigInt(q.netMinor) : BigInt(q.netMinor))),
    },
  });
  expect(reply.request().postDataJSON()).toEqual({requestId: execution.requestId, quoteId: q.quoteId});
  const r = execution.receipt;
  await expect(page.getByText('Чек №' + r.id + ' · Операция №' + r.operationId, {exact: false})).toBeVisible();
  await expect(page.getByText(amount(r.balanceMinor), {exact: true})).toBeVisible();
  if (options.captureConfirmed) await capture(page, options.captureConfirmed);
  checkSupply();
  return execution;
}

async function checkExpiryAfterResume(page: Page): Promise<void> {
  await page.clock.install({time: new Date()});
  const firstQuote = response(page, '/trade/quotes', 'POST');
  await click(page, 'Купить');
  const first: ExecutionQuote = await (await firstQuote).json();
  expect(first).toMatchObject({side: 'buy', quantity: '3', rate: '5', priceBasis: 'average'});

  const visibility = async (hidden: boolean): Promise<void> => {
    await page.evaluate((value: boolean): void => {
      Object.defineProperty(document, 'hidden', {configurable: true, value});
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  };
  await visibility(true);
  await expect.poll(() => page.evaluate(() => document.hidden)).toBe(true);
  await page.setViewportSize({width: 390, height: 320});
  await page.clock.setSystemTime(new Date(Date.now() + 30_001));
  await visibility(false);
  await page.setViewportSize({width: 390, height: 844});
  await expect.poll(() => page.evaluate(() => document.hidden)).toBe(false);
  await expect(page.getByText('Срок расчёта истёк.', {exact: true})).toBeVisible();
  await capture(page, 'quote-expired');
  await capture(page, 'return-after-minimize');

  const refreshedQuote = response(page, '/trade/quotes', 'POST');
  await click(page, 'Обновить расчёт');
  const refreshed: ExecutionQuote = await (await refreshedQuote).json();
  expect(refreshed.quoteId).toBeTruthy();
  expect(refreshed.quoteId).not.toBe(first.quoteId);
  await expect(page.getByRole('button', {name: 'Подтвердить покупку'})).toBeEnabled();
  await capture(page, 'refreshed-calculation-before-retry');
  await click(page, 'В портфель');
}

async function checkInsufficientFunds(page: Page): Promise<void> {
  const quoted = page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1/trade/quotes') && reply.request().postDataJSON().quantity === '1000');
  await click(page, 'Купить');
  await page.getByLabel('Количество акций').fill('1000');
  const q: ExecutionQuote = await (await quoted).json();
  expect(q).toMatchObject({side: 'buy', quantity: '1000', rate: '5', code: 'insufficient_funds'});
  expect(BigInt(q.netMinor)).toBeGreaterThan(BigInt(q.availableMinor));
  await expect(page.getByRole('alert')).toContainText('Уменьшите количество акций.');
  await expect(page.getByRole('button', {name: 'Подтвердить покупку'})).toHaveCount(0);
  await capture(page, 'buy-insufficient-bc');
  await click(page, 'В портфель');
}

async function portfolio(page: Page): Promise<Portfolio> {
  const snapshot = response(page, '/portfolio');
  await page.getByRole('link', {name: 'В портфель'}).click();
  const result: Portfolio = await (await snapshot).json();
  await expect(page.getByText(amount(result.availableMinor), {exact: true})).toBeVisible();
  return result;
}

test('be06 initial', async ({browser}): Promise<void> => {
  const [{page: admin, session: adminSession}, {page: player}, {page: owner}] = await Promise.all([
    open(browser, adminId),
    open(browser, playerId),
    open(browser, ownerId),
  ]);
  const marketId = query(`SELECT m.id FROM markets m JOIN listing_applications a ON m.application_id=a.id
    WHERE m.ticker='NAVI' AND a.status='approved' AND m.status='awaiting_open'`);
  expect(marketId).toMatch(/^[1-9]\d*$/);
  await openMarket(admin, marketId, adminSession);
  await player.getByRole('link', {name: 'Биржа', exact: true}).click();
  await player.getByRole('link', {name: /NAVI/}).click();
  const bought = await execute(player, 'buy', '3', true, {captureConfirmed: 'buy-confirmed-3'});
  await capture(player, 'receipt');
  expect(await portfolio(player)).toMatchObject({
    availableMinor: bought.receipt.balanceMinor,
    items: [{marketId, quantity: '3', costMinor: bought.receipt.netMinor}],
  });
  await capture(player, 'holding');
  await player.getByRole('link', {name: /NAVI/}).click();
  await checkOversell(player);
  const sold = await execute(player, 'sell', '3', true, {captureConfirmed: 'sell-confirmed-3'});
  expect(sold.receipt).toMatchObject({priceBasis: 'average', positionQuantity: '0', costMinor: '0'});
  expect(await portfolio(player)).toMatchObject({items: [], availableMinor: sold.receipt.balanceMinor});
  await player.getByRole('link', {name: 'На биржу'}).click();
  await player.getByRole('link', {name: /NAVI/}).click();
  await checkExpiryAfterResume(player);
  await player.getByRole('link', {name: 'На биржу'}).click();
  await player.getByRole('link', {name: /NAVI/}).click();
  await checkInsufficientFunds(player);
  await player.getByRole('link', {name: 'На биржу'}).click();
  await player.getByRole('link', {name: /NAVI/}).click();
  await click(owner, 'Мои боты');
  const approved = owner.getByRole('link', {name: /Одобрен.*NAVI/});
  await expect(approved).toBeVisible();
  await expect(approved).not.toContainText('Торги ещё не открыты');
  await approved.click();
  await expect(owner.getByText('Торги открыты', {exact: true})).toBeVisible();
  await expect(owner.getByText('10 000 акций', {exact: true})).toHaveCount(2);
  await owner.getByRole('link', {name: 'Текущий статус на бирже'}).click();
  await execute(player, 'buy', '6', false, {
    captureConfirmed: 'player-buy-confirmed-6',
    beforeConfirm: async (): Promise<void> => {
      await execute(owner, 'buy', '7', false, {captureConfirmed: 'owner-buy-confirmed-7'});
    },
  });
  await admin.getByRole('link', {name: 'Исключение и выкуп'}).click();
  const scheduled = await marketCommand(
    admin,
    'Начать исключение',
    'Подтвердить исключение',
    '/admin/markets/' + marketId + '/delisting/start',
  );
  expect(scheduled.market.status).toBe('sell_only');
  expect(Date.parse(scheduled.market.deadline!) - Date.parse(scheduled.createdAt)).toBe(14 * dayMs);
  await player.getByRole('link', {name: 'К рынку NAVI'}).click();
  await expect(player.getByText('Доступно для покупки · 0 шт.')).toBeVisible();
  await expect(player.getByRole('button', {name: 'Купить'})).toBeDisabled();
  await expect(player.getByRole('button', {name: 'Продать'})).toBeEnabled();
  await capture(player, 'sell-only');
  expect((await execute(player, 'sell', '1')).receipt.positionQuantity).toBe('5');
  expect(query("SELECT locked_minor FROM wallets WHERE kind='system'")).not.toBe('0');
  const drainedMinor = query("SELECT available_minor FROM wallets WHERE kind='system'");
  await adjustReserve(admin, drainedMinor, false);
  expect(query("SELECT available_minor FROM wallets WHERE kind='system'")).toBe('0');
  expect(query("SELECT locked_minor FROM wallets WHERE kind='system'")).not.toBe('0');
  expect(query('SELECT COUNT(*), SUM(quantity) FROM positions WHERE quantity>0')).toBe('2|12');
  const record: Checkpoint = {marketId, bought, sold, drainedMinor};
  writeFileSync(checkpoint, JSON.stringify(record), {flag: 'wx'});
  await Promise.all([player.close(), owner.close(), admin.close()]);
});

async function replay({page, session}: Account, previous: Execution): Promise<void> {
  const {requestId, receipt} = previous;
  const headers = {authorization: 'Bearer ' + session.accessToken};
  const status = await page.request.get('/api/v1/requests/' + requestId, {headers});
  expect(status.status()).toBe(200);
  expect(await status.json()).toEqual(previous);
  const repeated = await page.request.post('/api/v1/trades', {headers, data: {requestId, quoteId: receipt.quoteId}});
  expect(repeated.status()).toBe(200);
  expect(await repeated.json()).toEqual(previous);
}

async function ownReceipt(account: Account, paid: Delisting): Promise<void> {
  const {page, session} = account;
  const own = paid.items.find((p: Payout): boolean => p.playerId === session.user.id)!;
  await page.goto('/#/wallet/history');
  await page.getByRole('link', {name: 'Мой чек по операции №' + paid.operationId, exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Выкуп акций', exact: true})).toBeVisible();
  await expect(page.getByText('Чек №' + own.receiptId + ' · Операция №' + paid.operationId)).toBeVisible();
  await expect(page.getByText(amount(own.netMinor), {exact: true})).toBeVisible();
  await page.getByRole('link', {name: 'История сделок'}).click();
  await page.getByRole('link', {name: /Выкуп · NAVI/}).click();
  await expect(page).toHaveURL(new RegExp('#/trades/' + own.receiptId + '$'));
  await expect(page.getByText(amount(own.feeMinor), {exact: true})).toBeVisible();
  const pf = await portfolio(page);
  expect(pf.items).toEqual([]);
  expect(pf.valueMinor).toBe('0');
  await expect(page.getByText('Пока нет акций')).toBeVisible();
}

test('be06 restart', async ({browser}): Promise<void> => {
  const saved: Checkpoint = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const [{page: admin}, player, owner] = await Promise.all([
    open(browser, adminId),
    open(browser, playerId),
    open(browser, ownerId),
  ]);
  await replay(player, saved.bought);
  await replay(player, saved.sold);
  await player.page.goto('/#/asset/' + saved.marketId);
  await expect(player.page.getByRole('heading', {name: 'NAVI', exact: true})).toBeVisible();
  const path = '/admin/markets/' + saved.marketId + '/delisting';
  const runStatus = (): string => query('SELECT status FROM delisting_runs');
  await expect.poll(runStatus, {timeout: workerTimeoutMs}).toBe('settled');
  const read = response(admin, path);
  await admin.goto('/#' + path);
  const paid: Delisting = await (await read).json();
  await expect(admin.getByText('Выкуп завершён', {exact: true})).toBeVisible();
  const calculation = paid.calculation;
  if (!calculation) throw Error('Missing completed buyout calculation');
  expect(paid).toMatchObject({status: 'settled', deficitMinor: '0', market: {reserveQuantity: '10000'},
    calculation: {quantity: '12', priceBasis: 'average', rate: '5'}});
  expect(BigInt(calculation.feeMinor)).toBe((BigInt(calculation.grossMinor) * 5n + 50n) / 100n);
  expect(BigInt(calculation.netMinor) + BigInt(calculation.feeMinor)).toBe(BigInt(calculation.grossMinor));
  expect(paid.items).toHaveLength(2);
  expect(paid.items.reduce((sum: bigint, item: Payout): bigint => sum + BigInt(item.quantity), 0n)).toBe(12n);
  expect(paid.items.reduce((sum: bigint, item: Payout): bigint => sum + BigInt(item.grossMinor), 0n)).toBe(BigInt(calculation.grossMinor));
  expect(paid.items.reduce((sum: bigint, item: Payout): bigint => sum + BigInt(item.feeMinor), 0n)).toBe(BigInt(calculation.feeMinor));
  expect(paid.items.reduce((sum: bigint, item: Payout): bigint => sum + BigInt(item.netMinor), 0n)).toBe(BigInt(calculation.netMinor));
  for (const payout of paid.items) {
    expect(payout.priceBasis).toBe('average');
    if (!payout.priceMinor) throw Error('Missing average price in buyout receipt');
    expect(BigInt(payout.netMinor) + BigInt(payout.feeMinor)).toBe(BigInt(payout.grossMinor));
    const price = BigInt(payout.priceMinor);
    const quantity = BigInt(payout.quantity);
    const gross = BigInt(payout.grossMinor);
    expect((price * 2n - 1n) * quantity).toBeLessThanOrEqual(gross * 2n);
    expect(gross * 2n).toBeLessThan((price * 2n + 1n) * quantity);
  }
  await expect(admin.getByText(/Выплачено ·/)).toHaveCount(2);
  const payout = paid.items.find((item: Payout): boolean => item.playerId === player.session.user.id)!;
  await player.page.bringToFront();
  // The market refreshes every 15 seconds while the app is visible.
  await expect(player.page.getByRole('link', {name: 'Чек выкупа'})).toHaveAttribute(
    'href', '#/trades/' + payout.receiptId, {timeout: marketRefreshTimeoutMs});
  await player.page.getByRole('link', {name: 'Чек выкупа'}).click();
  await expect(player.page.getByText(amount(payout.netMinor), {exact: true})).toBeVisible();
  await capture(admin, 'payouts');
  await marketCommand(admin, 'Завершить исключение', 'Подтвердить завершение', path + '/finish');
  await expect(admin.getByText('Рынок исключён', {exact: true})).toBeVisible();
  await Promise.all([ownReceipt(player, paid), ownReceipt(owner, paid)]);
  expect(
    query(`SELECT count(DISTINCT operation_id),count(*),sum(fee_minor),sum(net_minor) FROM trade_receipts
    WHERE quote_id IS NULL`),
  ).toBe(`1|2|${calculation.feeMinor}|${calculation.netMinor}`);
  expect(query("SELECT count(*) FROM operations WHERE kind IN ('buy','sell')")).toBe('6');
  expect(query('SELECT count(*) FROM market_fills WHERE run_id IS NOT NULL')).toBe('2');
  expect(query("SELECT count(*) FROM listing_events WHERE kind='shares_issued'")).toBe('1');
  expect(BigInt(query("SELECT available_minor FROM wallets WHERE kind='system'"))).toBeGreaterThan(0n);
  expect(query("SELECT locked_minor FROM wallets WHERE kind='system'")).toBe('0');
  expect(query("SELECT count(*) FROM positions WHERE market_id=(SELECT id FROM markets WHERE ticker='NAVI') AND (quantity<>0 OR cost_minor<>0)")).toBe('0');
  await adjustReserve(admin, saved.drainedMinor, true);
  checkSupply();
  await Promise.all([player.page.close(), owner.page.close(), admin.close()]);
});
