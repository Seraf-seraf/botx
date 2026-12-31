import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {Browser, Page, Request, Response} from '@playwright/test';
import type {Delisting, MarketResult, Payout} from '../../src/shared/data/admin-contracts';
import type {ExecutionQuote, PersonalReceipt, Portfolio, TradeResult, TradeSide} from '../../src/shared/data/contracts';
import type {Session} from '../../src/shared/data/economy-client';

const checkpoint = process.env.BOTX_E2E_TRADING!;
const dayMs = 24 * 60 * 60 * 1_000;
const workerTimeoutMs = 12_000;
const marketRefreshTimeoutMs = 20_000;
const quoteLifetimeMs = 3_000;
const quoteTimingMarginMs = 100;
const minWarningGapPx = 12;
const minLinkHeightPx = 44;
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

const capture = mobileScreens('trading-');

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
  await expect(page.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeDisabled();
  await capture(page, 'sell-insufficient-shares');
  const bottomPx = await input.evaluate((field: HTMLElement): number => field.parentElement!.getBoundingClientRect().bottom);
  const topPx = await warning.evaluate((alert: HTMLElement): number => alert.getBoundingClientRect().top);
  expect(topPx - bottomPx).toBeGreaterThanOrEqual(minWarningGapPx);
  await click(page, 'Указать 3 шт.');
  await expect(page.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
  await click(page, 'Назад');
  await expect(page.getByRole('button', {name: 'Купить'})).toBeVisible();
}

interface ExecuteOptions {
  beforeConfirm?: (quote: ExecutionQuote) => Promise<void>;
  afterExpiry?: (quote: ExecutionQuote) => Promise<void>;
  captureConfirmed?: string;
}

async function expectExpiredQuote(page: Page): Promise<void> {
  await expect(page.getByText('Срок фиксации истёк. Зафиксируйте цену заново.', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Вернуться к расчёту', exact: true})).toBeEnabled();
  await expect(page.getByRole('button', {name: /Исполнить по текущей цене|Подтвердить покупку|Подтвердить продажу|Отменить фиксацию|В портфель/})).toHaveCount(0);
}

async function expectExpiredRejection(account: Account, quote: ExecutionQuote, allowSlippage: boolean): Promise<void> {
  const reply = await account.page.request.post('/api/v1/trades', {
    headers: {authorization: 'Bearer ' + account.session.accessToken},
    data: {requestId: randomUUID(), quoteId: quote.quoteId, allowSlippage},
  });
  expect(reply.status()).toBe(409);
  const refused: TradeResult = await reply.json();
  expect(refused).toMatchObject({status: 'rejected', code: 'quote_expired'});
  expect(refused).not.toHaveProperty('receipt');
}

async function returnToPreview(page: Page, expired: ExecutionQuote): Promise<ExecutionQuote> {
  const recalculated = response(page, '/trade/preview', 'POST');
  await click(page, 'Вернуться к расчёту');
  const preview: ExecutionQuote = await (await recalculated).json();
  expect(preview).toMatchObject({marketId: expired.marketId, side: expired.side, quantity: expired.quantity});
  expect(preview).not.toHaveProperty('quoteId');
  await expect(page.getByText(amount(preview.netMinor), {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
  return preview;
}

async function fixPrice(page: Page, side: TradeSide, quantity: string): Promise<ExecutionQuote> {
  const issued = response(page, '/trade/quotes', 'POST');
  await click(page, 'Зафиксировать цену на 3 секунды');
  const q: ExecutionQuote = await (await issued).json();
  expect(q).toMatchObject({ticker: 'NAVI', side, quantity, rate: '5', priceBasis: 'average', spreadPercent: '10'});
  expect(q).toMatchObject({state: 'active', quoteId: expect.any(String), serverTime: expect.any(String)});
  expect(Date.parse(q.expiresAt!) - Date.parse(q.issuedAt)).toBe(quoteLifetimeMs);
  return q;
}

async function execute(
  page: Page,
  side: TradeSide,
  quantity: string,
  expireAccess = false,
  options: ExecuteOptions = {},
): Promise<Execution> {
  const buy = side === 'buy';
  let issueCount = 0;
  let tradeCount = 0;
  const countRequests = (request: Request): void => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/v1/trade/quotes') && request.method() === 'POST') issueCount++;
    if (url.pathname.endsWith('/api/v1/trades') && request.method() === 'POST') tradeCount++;
  };
  page.on('request', countRequests);
  const previewed = page.waitForResponse(
    (reply: Response): boolean =>
      reply.url().endsWith('/api/v1/trade/preview') && reply.request().postDataJSON().quantity === quantity,
  );
  await click(page, buy ? 'Купить' : 'Продать');
  await page.getByLabel('Количество акций').fill(quantity);
  const preview: ExecutionQuote = await (await previewed).json();
  expect(preview).not.toHaveProperty('quoteId');
  expect(preview).toMatchObject({ticker: 'NAVI', side, quantity, rate: '5', priceBasis: 'average', spreadPercent: '10'});
  await expect(page.getByText(amount(preview.netMinor), {exact: true})).toBeVisible();
  expect(issueCount).toBe(0);
  await expect(page.getByText('Цена пока не зафиксирована.', {exact: false})).toBeVisible();
  await capture(page, side + '-preview-' + quantity);
  let q = await fixPrice(page, side, quantity);
  expect(issueCount).toBe(1);
  const confirm = buy ? 'Подтвердить покупку' : 'Подтвердить продажу';
  if (options.afterExpiry) {
    const expired = q;
    await expect(page.getByRole('button', {name: confirm})).toBeEnabled();
    await expectExpiredQuote(page);
    await capture(page, 'expired-' + side + '-' + quantity);
    await options.afterExpiry(expired);
    const updated = await returnToPreview(page, expired);
    expect(updated.grossMinor).not.toBe(expired.grossMinor);
    expect(issueCount).toBe(1);
    expect(tradeCount).toBe(0);
    q = await fixPrice(page, side, quantity);
    expect(q.quoteId).not.toBe(expired.quoteId);
    expect(q.grossMinor).toBe(updated.grossMinor);
    expect(issueCount).toBe(2);
  }
  const gross = BigInt(q.grossMinor);
  const unit = BigInt(q.priceMinor);
  const shares = BigInt(quantity);
  expect((unit * 2n - 1n) * shares).toBeLessThanOrEqual(gross * 2n);
  expect(gross * 2n).toBeLessThan((unit * 2n + 1n) * shares);
  const fee = (gross * BigInt(q.rate) + 50n) / 100n;
  const net = buy ? gross + fee : gross - fee;
  expect([q.grossMinor, q.feeMinor, q.netMinor]).toEqual([String(gross), String(fee), String(net)]);
  await expect(page.locator('dl div').filter({hasText: buy ? 'К списанию' : 'К зачислению'}).getByText(amount(q.netMinor), {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: confirm})).toBeEnabled();
  expect(tradeCount).toBe(0);
  if (expireAccess) {
    // Let the server expire this player's access between quote and execution.
    await page.route('**/api/v1/trades', async (route): Promise<void> => {
      expect(query(`UPDATE auth_sessions SET access_expires_at = now() - interval '1 second'
        WHERE token_hash = (SELECT s.token_hash FROM auth_sessions s JOIN users u ON u.id=s.user_id
          WHERE u.telegram_id=${playerId} ORDER BY s.created_at DESC LIMIT 1)`)).toBe('UPDATE 1');
      await route.continue();
    }, {times: 1});
  }
  if (options.beforeConfirm) await options.beforeConfirm(q);
  const sent = response(page, '/trades', 'POST');
  const renewed = expireAccess && response(page, '/auth/refresh', 'POST');
  const retried = expireAccess && page.waitForResponse(
    (reply: Response): boolean => reply.url().endsWith('/api/v1/trades') && reply.status() !== 401,
  );
  await click(page, confirm);
  const first = await sent;
  const reply = retried ? await retried : first;
  if (renewed) {
    expect(first.status()).toBe(401);
    expect((await renewed).status()).toBe(200);
    expect(reply.request().postDataJSON()).toEqual(first.request().postDataJSON());
  }
  const result: TradeResult = await reply.json();
  expect(result.status, result.code).toBe('confirmed');
  if (!result.receipt) throw Error('Trade was not confirmed');
  expect(tradeCount).toBe(expireAccess ? 2 : 1);
  expect(issueCount).toBe(options.afterExpiry ? 2 : 1);
  const execution: Execution = {...result, receipt: result.receipt};
  const r = execution.receipt;
  expect(execution).toMatchObject({
    kind: 'trade', status: 'confirmed',
    receipt: {side, quantity, priceBasis: 'average', quoteId: q.quoteId,
      quotedGrossMinor: q.grossMinor, quotedFeeMinor: q.feeMinor, quotedNetMinor: q.netMinor},
  });
  expect(r.executionMode).toBe('fixed');
  expect([r.priceMinor, r.grossMinor, r.feeMinor, r.netMinor]).toEqual([q.priceMinor, q.grossMinor, q.feeMinor, q.netMinor]);
  expect(r.balanceMinor).toBe(String(BigInt(q.availableMinor) + (buy ? -BigInt(r.netMinor) : BigInt(r.netMinor))));
  expect(reply.request().postDataJSON()).toEqual({requestId: execution.requestId, quoteId: q.quoteId, allowSlippage: false});
  await expect(page.getByText('Чек №' + r.id)).toContainText('Операция №' + r.operationId);
  await expect(page.getByText(amount(r.balanceMinor), {exact: true})).toBeVisible();
  if (options.captureConfirmed) await capture(page, options.captureConfirmed);
  page.off('request', countRequests);
  checkSupply();
  return execution;
}

async function directTrade(account: Account, marketId: string, side: TradeSide, quantity: string): Promise<TradeResult> {
  const headers = {authorization: 'Bearer ' + account.session.accessToken};
  const issued = await account.page.request.post('/api/v1/trade/quotes', {
    headers, data: {requestId: randomUUID(), marketId, side, quantity},
  });
  expect(issued.status()).toBe(200);
  const quote: ExecutionQuote = await issued.json();
  expect(quote).toMatchObject({state: 'active', side, quantity, quoteId: expect.any(String)});
  expect(Date.parse(quote.expiresAt!) - Date.parse(quote.issuedAt)).toBe(quoteLifetimeMs);
  const executed = await account.page.request.post('/api/v1/trades', {
    headers, data: {requestId: randomUUID(), quoteId: quote.quoteId, allowSlippage: false},
  });
  expect(executed.status()).toBe(200);
  const result: TradeResult = await executed.json();
  expect(result).toMatchObject({status: 'confirmed', receipt: {quoteId: quote.quoteId, executionMode: 'fixed'}});
  return result;
}

async function checkQuoteCancellation(account: Account): Promise<void> {
  const {page, session} = account;
  const finances = financialState();
  let issueCount = 0;
  let tradeCount = 0;
  const countRequests = (request: Request): void => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/v1/trade/quotes') && request.method() === 'POST') issueCount++;
    if (url.pathname.endsWith('/api/v1/trades') && request.method() === 'POST') tradeCount++;
  };
  page.on('request', countRequests);
  const firstPreview = page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1/trade/preview') && reply.request().postDataJSON().quantity === '1');
  await click(page, 'Купить');
  await page.getByLabel('Количество акций').fill('1');
  expect((await firstPreview).status()).toBe(200);
  const firstIssue = response(page, '/trade/quotes', 'POST');
  await click(page, 'Зафиксировать цену на 3 секунды');
  const first: ExecutionQuote = await (await firstIssue).json();
  const canceledByChange = response(page, '/trade/quotes/cancel', 'POST');
  const nextPreview = page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1/trade/preview') && reply.request().postDataJSON().quantity === '2');
  await page.getByLabel('Количество акций').fill('2');
  const canceled: ExecutionQuote = await (await canceledByChange).json();
  expect(canceled).toMatchObject({quoteId: first.quoteId, state: 'canceled'});
  expect((await nextPreview).status()).toBe(200);
  const canceledTrade = await page.request.post('/api/v1/trades', {
    headers: {authorization: 'Bearer ' + session.accessToken},
    data: {requestId: randomUUID(), quoteId: first.quoteId, allowSlippage: true},
  });
  expect(canceledTrade.status()).toBe(409);
  expect(await canceledTrade.json()).toMatchObject({status: 'rejected', code: 'quote_canceled'});
  expect(issueCount).toBe(1);
  await expect(page.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();

  const secondIssue = response(page, '/trade/quotes', 'POST');
  await click(page, 'Зафиксировать цену на 3 секунды');
  const second: ExecutionQuote = await (await secondIssue).json();
  expect(second.quoteId).not.toBe(first.quoteId);
  const issuedAt = performance.now();
  const restored = response(page, '/trade/quotes?marketId=' + second.marketId, 'GET');
  await page.reload();
  const restoredReply = await restored;
  expect(restoredReply.status()).toBe(200);
  const activeQuote: ExecutionQuote | null = await restoredReply.json();
  if (activeQuote) {
    expect(activeQuote).toMatchObject({quoteId: second.quoteId, state: 'active'});
    await expect(page.getByRole('button', {name: 'Отменить фиксацию'})).toBeVisible();
    const canceledByPlayer = response(page, '/trade/quotes/cancel', 'POST');
    await click(page, 'Отменить фиксацию');
    expect(await (await canceledByPlayer).json()).toMatchObject({quoteId: second.quoteId, state: 'canceled'});
  } else {
    expect(performance.now() - issuedAt).toBeGreaterThanOrEqual(quoteLifetimeMs - quoteTimingMarginMs);
    await expect(page.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
  }
  expect(issueCount).toBe(2);
  expect(tradeCount).toBe(0);

  const active = await page.request.get('/api/v1/trade/quotes?marketId=' + second.marketId, {headers: {authorization: 'Bearer ' + session.accessToken}});
  expect(active.status()).toBe(200);
  expect(await active.json()).toBeNull();
  expect(financialState()).toBe(finances);
  page.off('request', countRequests);
  await click(page, 'В портфель');
}

async function checkExpiryAfterResume(account: Account): Promise<void> {
  const {page} = account;
  let issueCount = 0;
  let tradeCount = 0;
  const countRequests = (request: Request): void => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/v1/trade/quotes') && request.method() === 'POST') issueCount++;
    if (url.pathname.endsWith('/api/v1/trades') && request.method() === 'POST') tradeCount++;
  };
  page.on('request', countRequests);
  const finances = financialState();
  const firstPreview = page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1/trade/preview') && reply.request().postDataJSON().quantity === '3');
  await click(page, 'Купить');
  const preview: ExecutionQuote = await (await firstPreview).json();
  expect(preview).toMatchObject({side: 'buy', quantity: '3', rate: '5', priceBasis: 'average'});
  expect(preview).not.toHaveProperty('quoteId');
  expect(issueCount).toBe(0);
  await capture(page, 'preview-before-reserve');

  const issued = response(page, '/trade/quotes', 'POST');
  await click(page, 'Зафиксировать цену на 3 секунды');
  const first: ExecutionQuote = await (await issued).json();
  await expect(page.getByRole('button', {name: 'Подтвердить покупку'})).toBeInViewport({ratio: 1});
  await expect(page.getByRole('button', {name: 'Отменить фиксацию'})).toBeInViewport({ratio: 1});
  expect(first).toMatchObject({side: 'buy', quantity: '3', rate: '5', priceBasis: 'average', state: 'active'});
  expect(Date.parse(first.expiresAt!) - Date.parse(first.issuedAt)).toBe(quoteLifetimeMs);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(quoteLifetimeMs + quoteTimingMarginMs);
  const active = response(page, '/trade/quotes?marketId=' + first.marketId, 'GET');
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden');
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const activeResponse = await active;
  expect(activeResponse.status()).toBe(200);
  expect(await activeResponse.json()).toBeNull();
  await expectExpiredQuote(page);
  await expectExpiredRejection(account, first, false);
  await capture(page, 'expired-after-resume');
  await returnToPreview(page, first);
  expect(issueCount).toBe(1);
  expect(tradeCount).toBe(0);
  expect(financialState()).toBe(finances);
  await click(page, 'В портфель');
  page.off('request', countRequests);
}

async function checkInsufficientFunds(page: Page): Promise<void> {
  const quoted = page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1/trade/preview') && reply.request().postDataJSON().quantity === '1000');
  await click(page, 'Купить');
  await page.getByLabel('Количество акций').fill('1000');
  const q: ExecutionQuote = await (await quoted).json();
  expect(q).toMatchObject({side: 'buy', quantity: '1000', rate: '5', code: 'insufficient_funds'});
  expect(BigInt(q.netMinor)).toBeGreaterThan(BigInt(q.availableMinor));
  await expect(page.getByRole('alert')).toContainText('Уменьшите количество акций.');
  await expect(page.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeDisabled();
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

test('trading initial', async ({browser}): Promise<void> => {
  const [adminAccount, playerAccount, ownerAccount] = await Promise.all([
    open(browser, adminId),
    open(browser, playerId),
    open(browser, ownerId),
  ]);
  const {page: admin, session: adminSession} = adminAccount;
  const {page: player} = playerAccount;
  const {page: owner} = ownerAccount;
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
  const observer = await open(browser, playerId);
  await checkQuoteCancellation({page: player, session: observer.session});
  await player.getByRole('link', {name: /NAVI/}).click();
  const sold = await execute(player, 'sell', '3', true, {captureConfirmed: 'sell-confirmed-3'});
  expect(sold.receipt).toMatchObject({priceBasis: 'average', positionQuantity: '0', costMinor: '0'});
  expect(await portfolio(player)).toMatchObject({items: [], availableMinor: sold.receipt.balanceMinor});
  await player.getByRole('link', {name: 'На биржу'}).click();
  await player.getByRole('link', {name: /NAVI/}).click();
  const previousViewport = player.viewportSize()!;
  await player.setViewportSize({width: 360, height: 640});
  await checkExpiryAfterResume({page: player, session: observer.session});
  await player.setViewportSize(previousViewport);
  await player.getByRole('link', {name: 'На биржу'}).click();
  await player.getByRole('link', {name: /NAVI/}).click();
  await execute(player, 'buy', '2', false, {
    afterExpiry: async (expired: ExecutionQuote): Promise<void> => {
      await directTrade(ownerAccount, marketId, 'buy', '7');
      await expectExpiredRejection(observer, expired, true);
    },
    captureConfirmed: 'refixed-buy-confirmed-2',
  });
  await observer.page.close();
  await player.getByRole('link', {name: 'К рынку NAVI'}).click();
  await checkInsufficientFunds(player);
  await player.getByRole('link', {name: /NAVI/}).click();
  await click(owner, 'Мои боты');
  const approved = owner.getByRole('link', {name: /Одобрен.*NAVI/});
  await expect(approved).toBeVisible();
  await expect(approved).not.toContainText('Торги ещё не открыты');
  await approved.click();
  await expect(owner.getByText('Торги открыты', {exact: true})).toBeVisible();
  await expect(owner.getByText('10 000 акций', {exact: true})).toBeVisible();
  await expect(owner.getByText('9 991 акция', {exact: true})).toBeVisible();
  await owner.getByRole('link', {name: 'Текущий статус на бирже'}).click();
  await execute(player, 'buy', '6', false, {
    captureConfirmed: 'player-buy-confirmed-6',
    beforeConfirm: async (): Promise<void> => {
      await directTrade(ownerAccount, marketId, 'buy', '7');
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
  await expect(player.getByText('Доступно к покупке: 0 шт.')).toBeVisible();
  await expect(player.getByRole('button', {name: 'Купить'})).toBeDisabled();
  await expect(player.getByRole('button', {name: 'Продать'})).toBeEnabled();
  await capture(player, 'sell-only');
  expect((await execute(player, 'sell', '1')).receipt.positionQuantity).toBe('7');
  expect(query("SELECT locked_minor FROM wallets WHERE kind='system'")).not.toBe('0');
  const drainedMinor = query("SELECT available_minor FROM wallets WHERE kind='system'");
  await adjustReserve(admin, drainedMinor, false);
  expect(query("SELECT available_minor FROM wallets WHERE kind='system'")).toBe('0');
  expect(query("SELECT locked_minor FROM wallets WHERE kind='system'")).not.toBe('0');
  expect(query('SELECT COUNT(*), SUM(quantity) FROM positions WHERE quantity>0')).toBe('2|21');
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
  const repeated = await page.request.post('/api/v1/trades', {
    headers, data: {requestId, quoteId: receipt.quoteId, allowSlippage: false},
  });
  expect(repeated.status()).toBe(200);
  expect(await repeated.json()).toEqual(previous);
}

async function ownReceipt(account: Account, paid: Delisting): Promise<void> {
  const {page, session} = account;
  const own = paid.items.find((p: Payout): boolean => p.playerId === session.user.id)!;
  await page.goto('/#/wallet/history');
  const receiptLink = page.getByRole('link', {name: 'Мой чек по операции №' + paid.operationId, exact: true});
  expect((await receiptLink.boundingBox())!.height).toBeGreaterThanOrEqual(minLinkHeightPx);
  await receiptLink.click();
  await expect(page.getByRole('heading', {name: 'Выкуп акций', exact: true})).toBeVisible();
  await expect(page.getByText('Чек №' + own.receiptId)).toContainText('Операция №' + paid.operationId);
  await expect(page.getByText('Изменение итоговой суммы')).toHaveCount(0);
  await expect(page.getByText(amount(own.netMinor), {exact: true})).toBeVisible();
  const historyLink = page.getByRole('link', {name: 'История сделок'});
  expect((await historyLink.boundingBox())!.height).toBeGreaterThanOrEqual(minLinkHeightPx);
  await historyLink.click();
  await page.getByRole('link', {name: /Выкуп NAVI/}).click();
  await expect(page).toHaveURL(new RegExp('#/trades/' + own.receiptId + '$'));
  await expect(page.getByText(amount(own.feeMinor), {exact: true})).toBeVisible();
  const pf = await portfolio(page);
  expect(pf.items).toEqual([]);
  expect(pf.valueMinor).toBe('0');
  await expect(page.getByText('Пока нет акций')).toBeVisible();
}

test('trading restart', async ({browser}): Promise<void> => {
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
    calculation: {quantity: '21', priceBasis: 'average', rate: '5'}});
  expect(BigInt(calculation.feeMinor)).toBe((BigInt(calculation.grossMinor) * 5n + 50n) / 100n);
  expect(BigInt(calculation.netMinor) + BigInt(calculation.feeMinor)).toBe(BigInt(calculation.grossMinor));
  expect(paid.items).toHaveLength(2);
  expect(paid.items.reduce((sum: bigint, item: Payout): bigint => sum + BigInt(item.quantity), 0n)).toBe(21n);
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
  expect(query(`SELECT count(*) FILTER (WHERE initiator='user'), count(*) FILTER (WHERE initiator='admin')
    FROM operations WHERE kind IN ('buy','sell') AND status='confirmed'`)).toBe('7|1');
  expect(query('SELECT count(*) FROM trade_receipts WHERE quote_id IS NOT NULL')).toBe('7');
  expect(query('SELECT count(*) FROM market_fills WHERE run_id IS NOT NULL')).toBe('2');
  expect(query("SELECT count(*) FROM listing_events WHERE kind='shares_issued'")).toBe('1');
  expect(BigInt(query("SELECT available_minor FROM wallets WHERE kind='system'"))).toBeGreaterThan(0n);
  expect(query("SELECT locked_minor FROM wallets WHERE kind='system'")).toBe('0');
  expect(query("SELECT count(*) FROM positions WHERE market_id=(SELECT id FROM markets WHERE ticker='NAVI') AND (quantity<>0 OR cost_minor<>0)")).toBe('0');
  await adjustReserve(admin, saved.drainedMinor, true);
  checkSupply();
  await Promise.all([player.page.close(), owner.page.close(), admin.close()]);
});
