import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {Browser, Page, Response, Route} from '@playwright/test';
import type {ExecutionQuote, RankedMarket} from '../../src/shared/data/contracts';
import type {Session} from '../../src/shared/data/economy-client';
import type {RatingResult} from '../../src/shared/data/rating-client';

const checkpoint = process.env.BOTX_E2E_RATING!;
const adminId = 100;
const ownerId = 200;
const playerId = 300;
const thirdId = 400;
const explanation = 'Подтверждённое нарушение';

interface Account {
  page: Page;
  session: Session;
}

interface Checkpoint {
  alto: string;
  zen: string;
  first: RatingResult;
  last: RatingResult;
  votes: string;
  finances: string;
  quote: ExecutionQuote;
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
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY market_id) FROM trading_markets t),
    (SELECT count(*) FROM operations WHERE status='confirmed'),
    (SELECT count(*) FROM market_fills)`);
}

function voteState(): string {
  return query(`SELECT jsonb_agg(to_jsonb(s) ORDER BY market_id), (SELECT count(*) FROM vote_events),
    (SELECT count(*) FROM rating_requests) FROM rating_state s`);
}

function response(page: Page, path: string, method: string): Promise<Response> {
  return page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1' + path) && reply.request().method() === method);
}

async function open(browser: Browser, id: number): Promise<Account> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: randomUUID(), user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...fields].map(([name, value]: [string, string]): string => name + '=' + value).join('\n');
  fields.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  await page.route('https://telegram.org/**', (route: Route): Promise<void> => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram = ' + JSON.stringify({WebApp: {initData: fields.toString(), platform: 'web'}}),
  }));
  const login = response(page, '/auth/telegram', 'POST');
  await page.goto('/#/balance');
  await expect(page.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  return {page, session: await (await login).json()};
}

const capture = mobileScreens('rating-');

async function click(page: Page, name: string): Promise<void> {
  await page.getByRole('button', {name, exact: true}).click();
}

async function openMarket(admin: Account, marketId: string): Promise<void> {
  const reply = await admin.page.request.post('/api/v1/admin/markets/' + marketId + '/open', {
    headers: {authorization: 'Bearer ' + admin.session.accessToken},
    data: {requestId: randomUUID(), expectedRevision: '1', reason: 'Открытие торгов'},
  });
  expect(await reply.json()).toMatchObject({status: 'confirmed', market: {marketId, status: 'listed'}});
}

async function preview({page, session}: Account, marketId: string): Promise<ExecutionQuote> {
  const reply = await page.request.post('/api/v1/trade/preview', {
    headers: {authorization: 'Bearer ' + session.accessToken}, data: {marketId, side: 'buy', quantity: '1'},
  });
  expect(reply.status()).toBe(200);
  const quote: ExecutionQuote = await reply.json();
  expect(quote).toMatchObject({marketId, version: expect.any(String), positionQuantity: '0'});
  expect(quote).not.toHaveProperty('quoteId');
  return quote;
}

async function checkTrading(player: Account, before: ExecutionQuote, finances: string): Promise<void> {
  const headers = {authorization: 'Bearer ' + player.session.accessToken};
  const existing = await player.page.request.get('/api/v1/trade/quotes?marketId=' + before.marketId, {headers});
  expect(existing.status()).toBe(200);
  expect(await existing.json()).toBeNull();
  const after = await preview(player, before.marketId);
  expect(after).toMatchObject({
    marketId: before.marketId,
    ticker: before.ticker,
    side: before.side,
    quantity: before.quantity,
    priceMinor: before.priceMinor,
    grossMinor: before.grossMinor,
    rate: before.rate,
    feeMinor: before.feeMinor,
    netMinor: before.netMinor,
    marketRevision: before.marketRevision,
    policyRevision: before.policyRevision,
    beforePriceMinor: before.beforePriceMinor,
    afterPriceMinor: before.afterPriceMinor,
  });
  const stillEmpty = await player.page.request.get('/api/v1/trade/quotes?marketId=' + before.marketId, {headers});
  expect(stillEmpty.status()).toBe(200);
  expect(await stillEmpty.json()).toBeNull();
  expect(financialState()).toBe(finances);
}

async function vote(page: Page, id: string, value: number, revision = '0', previous?: number): Promise<RatingResult> {
  if (!previous) await page.goto('/#/asset/' + id + '/vote');
  const button = page.getByRole('button', {name: String(previous ?? value), exact: true});
  await expect(button).toHaveAttribute('aria-pressed', previous ? 'true' : 'false');
  await click(page, String(value));
  const pending = response(page, '/markets/' + id + '/vote', 'PUT');
  await click(page, previous ? 'Сохранить' : 'Оценить');
  const reply = await pending;
  const result: RatingResult = await reply.json();
  expect(result).toMatchObject({status: 'confirmed', kind: 'set_vote', vote: {marketId: id, value, blocked: false}});
  expect(reply.request().postDataJSON()).toEqual({requestId: result.requestId, expectedRevision: revision, value});
  if (previous !== undefined) {
    await expect(page.getByRole('heading', {name: 'Оценка изменена'})).toBeVisible();
    await expect(page.getByText('Было', {exact: true})).toBeVisible();
    await expect(page.getByText(previous + ' из 5', {exact: true})).toBeVisible();
    await expect(page.getByText('Стало', {exact: true})).toBeVisible();
  } else {
    await expect(page.getByRole('heading', {name: 'Оценка сохранена'})).toBeVisible();
    await expect(page.getByText('Было', {exact: true})).toHaveCount(0);
    await expect(page.getByText('Стало', {exact: true})).toHaveCount(0);
  }
  await expect(page.getByText(value + ' из 5', {exact: true})).toBeVisible();
  await expect(page.getByText('Топ обновляется каждые 15 минут.')).toBeVisible();
  return result;
}

async function details(admin: Page, actor: Account, marketId: string): Promise<void> {
  await click(admin, 'Администрирование');
  await admin.getByRole('link', {name: 'Голоса'}).click();
  await admin.getByLabel('ID рынка').fill(marketId);
  await admin.getByLabel('ID игрока').fill(actor.session.user.id);
  await expect(admin.getByRole('link')).toHaveCount(1);
  await admin.getByRole('link', {name: /ALTO/}).click();
  await expect(admin.getByRole('heading', {name: /Голос №/})).toBeVisible();
}

async function moderate(page: Page, action: string, reason: string, path: string, title: string): Promise<RatingResult> {
  await click(page, action);
  await expect(page.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await page.getByLabel('Причина').fill(reason);
  await click(page, 'Продолжить');
  await expect(page.getByText('Подтвердите действие')).toBeVisible();
  const pending = response(page, path, 'POST');
  await click(page, 'Подтвердить');
  const reply = await pending;
  expect(reply.request().postDataJSON()).toMatchObject({reason, confirmed: true});
  const result: RatingResult = await reply.json();
  expect(result.status).toBe('confirmed');
  await expect(page.getByRole('heading', {name: title})).toBeVisible();
  return result;
}

test('rating initial', async ({browser}: {browser: Browser}): Promise<void> => {
  const [admin, owner, player, third] = await Promise.all([
    open(browser, adminId), open(browser, ownerId), open(browser, playerId), open(browser, thirdId),
  ]);
  const alto = query("SELECT id FROM markets WHERE ticker='ALTO'");
  const zen = query("SELECT id FROM markets WHERE ticker='ZEN'");
  const orbit = query("SELECT id FROM markets WHERE ticker='ORBIT'");
  expect(BigInt(alto)).toBeLessThan(BigInt(zen));
  await openMarket(admin, alto);
  await openMarket(admin, zen);
  const finances = financialState();
  const quote = await preview(player, alto);
  await player.page.getByRole('link', {name: 'Биржа', exact: true}).click();
  await player.page.getByRole('link', {name: /ALTO/}).click();
  await player.page.getByRole('link', {name: /Оценить бота/}).click();
  const first = await vote(player.page, alto, 1);
  await click(player.page, 'Изменить оценку');
  const changed = await vote(player.page, alto, 5, '1', 1);
  expect(changed.vote).toMatchObject({id: first.vote?.id, revision: '2'});
  await capture(player.page, 'changed');
  await vote(owner.page, alto, 4);
  await vote(third.page, alto, 3);
  await vote(owner.page, zen, 4);
  await vote(third.page, zen, 3);
  await vote(player.page, zen, 5);

  await details(admin.page, player, alto);
  await expect(admin.page.getByText('3', {exact: true})).toBeVisible();
  const excluded = await moderate(admin.page, 'Исключить голос', explanation,
    '/admin/votes/' + first.vote?.id + '/exclude', 'Голос исключён');
  expect(excluded.moderation).toMatchObject({n: '2', excluded: '1', revision: '3'});
  await expect(admin.page.getByText('2', {exact: true})).toBeVisible();
  await capture(admin.page, 'excluded');
  await player.page.close();
  const fresh = await open(browser, playerId);
  await fresh.page.goto('/#/asset/' + alto + '/vote');
  await expect(fresh.page.getByRole('alert')).toHaveText(explanation);
  await expect(fresh.page.getByRole('button', {name: 'Оценить'})).toHaveCount(0);
  await capture(fresh.page, 'blocked');
  await vote(fresh.page, orbit, 5);
  await vote(owner.page, orbit, 5);
  await click(admin.page, 'Проверить голос');
  const revoked = await moderate(admin.page, 'Снять запрет', 'Запрет отозван',
    '/admin/vote-restrictions/' + excluded.moderation?.restrictionId + '/revoke', 'Запрет снят');
  expect(revoked.moderation).toMatchObject({n: '2', excluded: '0', revision: '4'});
  await fresh.page.goto('/#/asset/' + alto + '/vote');
  await expect(fresh.page.getByRole('button', {name: 'Оценить'})).toBeDisabled();
  await capture(fresh.page, 'revoked');
  const last = await vote(fresh.page, alto, 5, '4');
  expect(last.vote).toMatchObject({id: first.vote?.id, revision: '5'});
  await capture(fresh.page, 'saved');
  expect(query(`SELECT ticker,numerator,denominator FROM rating_state s JOIN markets m ON m.id=s.market_id
    WHERE n>=3 ORDER BY achieved_at,market_id`)).toBe('ZEN|27|8\nALTO|27|8');
  await checkTrading(fresh, quote, finances);
  const record: Checkpoint = {alto, zen, first, last, votes: voteState(), finances, quote};
  writeFileSync(checkpoint, JSON.stringify(record), {flag: 'wx'});
  await Promise.all([admin.page.close(), owner.page.close(), fresh.page.close(), third.page.close()]);
});

async function top(page: Page, field: string, label: string, ascending = false): Promise<RankedMarket[]> {
  const pending = response(page, '/markets?top=' + field + '&direction=' + (ascending ? 'asc' : 'desc'), 'GET');
  await click(page, ascending ? 'По убыванию' : label);
  const data: {items: RankedMarket[]; publishedAt: string} = await (await pending).json();
  await expect(page.getByText(/Срез/)).toHaveAttribute('datetime', data.publishedAt);
  const rows = page.getByRole('list', {name: 'Акции ботов'}).getByRole('link');
  await expect(rows).toHaveCount(3);
  for (const [index, item] of data.items.entries()) {
    await expect(rows.nth(index)).toContainText(item.ticker);
    expect(item.voteSummary.publishedAt).toBe(data.publishedAt);
  }
  return data.items;
}

function tickers(rows: RankedMarket[]): string[] {
  return rows.map((row: RankedMarket): string => row.ticker);
}

test('rating restart', async ({browser}: {browser: Browser}): Promise<void> => {
  const saved: Checkpoint = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const [admin, player, third] = await Promise.all([open(browser, adminId), open(browser, playerId), open(browser, thirdId)]);
  const {page, session} = player;
  const headers = {authorization: 'Bearer ' + session.accessToken};
  const replay = await page.request.put('/api/v1/markets/' + saved.alto + '/vote', {
    headers, data: {requestId: saved.first.requestId, expectedRevision: '0', value: 1},
  });
  expect(await replay.json()).toEqual(saved.first);
  const own = await page.request.get('/api/v1/markets/' + saved.alto + '/vote', {headers});
  expect(await own.json()).toEqual(saved.last.vote);
  expect(voteState()).toBe(saved.votes);

  await page.getByRole('link', {name: 'Биржа', exact: true}).click();
  await expect(page.getByRole('link', {name: /ALTO/})).toBeVisible();
  await expect(page.getByRole('link', {name: /NAVI/})).toHaveCount(0);
  for (const asc of [false, true]) {
    const prices = await top(page, 'price', 'Цена', asc);
    expect(tickers(prices)).toEqual(asc ? ['ZEN', 'ORBIT', 'ALTO'] : ['ALTO', 'ORBIT', 'ZEN']);
  }
  const trades = await top(page, 'trades', 'Сделки');
  expect(tickers(trades)).toEqual(['ORBIT', 'ALTO', 'ZEN']);
  expect(trades[0]).toMatchObject({T24h: '1', U24h: '1'});
  expect(tickers(await top(page, 'trades', 'Сделки', true))).toEqual(['ALTO', 'ZEN', 'ORBIT']);
  for (const asc of [false, true]) {
    const votes = await top(page, 'votes', 'Голоса', asc);
    expect(tickers(votes)).toEqual(['ZEN', 'ALTO', 'ORBIT']);
    expect(votes[0]).toMatchObject({marketId: saved.zen, voteSummary: {rank: '1', n: '3', score: '3.38'}});
    expect(votes[1]).toMatchObject({marketId: saved.alto, voteSummary: {rank: '2', n: '3', score: '3.38'}});
    expect(votes[2]).toMatchObject({voteSummary: {rank: null, n: '2', score: '3.57'}});
    const leader = page.getByRole('link', {name: /ZEN/});
    await expect(leader.getByText('3,38 из 5', {exact: true})).toBeVisible();
    await expect(leader.getByText('3 оценки', {exact: true})).toBeVisible();
    await expect(leader.getByText('Место #1', {exact: true})).toBeVisible();
    await expect(page.getByRole('link', {name: /ORBIT/})).toContainText('Без места');
  }
  await capture(page, 'top');
  const ranking = page.url();
  await page.getByRole('link', {name: 'Портфель', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Портфель', exact: true})).toBeVisible();
  await page.getByRole('link', {name: 'Биржа', exact: true}).click();
  await expect(page).toHaveURL(ranking);
  await page.getByRole('link', {name: 'Мой портфель', exact: true}).click();
  await page.getByRole('link', {name: 'На биржу', exact: true}).click();
  await expect(page).toHaveURL(ranking);
  await expect(page.getByRole('button', {name: 'Голоса', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', {name: /По возрастанию/})).toBeVisible();
  await page.getByRole('link', {name: /ALTO/}).click();
  await page.getByRole('link', {name: /Показатели рынка/}).click();
  await expect(page.getByText('#2')).toBeVisible();
  await capture(page, 'metrics');
  await click(page, 'Назад');
  await expect(page.getByRole('link', {name: /Показатели рынка/})).toBeVisible();
  await click(page, 'Назад');
  await expect(page.getByRole('button', {name: 'Голоса'})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', {name: 'По возрастанию'})).toBeVisible();
  await checkTrading(player, saved.quote, saved.finances);

  await details(admin.page, third, saved.alto);
  const removed = await moderate(admin.page, 'Удалённый аккаунт', 'Удаление подтверждено',
    '/admin/users/' + third.session.user.id + '/exclude-deleted-votes', 'Голоса аккаунта исключены');
  expect(removed.moderation).toEqual({userId: third.session.user.id, excluded: '2'});
  for (const marketId of [saved.alto, saved.zen]) {
    await third.page.goto('/#/asset/' + marketId + '/vote');
    await expect(third.page.getByText('Аккаунт удалён')).toBeVisible();
    await expect(third.page.getByRole('alert')).toHaveText('Удаление подтверждено');
  }
  const board = await page.request.get('/api/v1/markets?top=votes&direction=desc', {headers});
  expect((await board.json()).items[0].voteSummary).toMatchObject({rank: '1', n: '3'});
  await checkTrading(player, saved.quote, saved.finances);
  await Promise.all([admin.page.close(), page.close(), third.page.close()]);
});
