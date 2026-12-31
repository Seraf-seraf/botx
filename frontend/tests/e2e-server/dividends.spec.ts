import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {expect, test} from '@playwright/test';
import type {Browser, Locator, Page, Response} from '@playwright/test';
import type {BotDividendSettings} from '../../src/shared/data/dividends-client';
import type {Receipt} from '../../src/shared/data/economy-client';
import {bc} from '../../src/shared/data/economy-client';
import {mobileScreens} from './mobile-layout';

const capture = mobileScreens('dividends-');
const player = 20;
const admin = 10;
const otherPlayer = 30;
const botSettings = '/api/v1/bots/1/dividends/settings';
const ownerRoute = '/#/owner/bots/1/dividends';
const adminRoute = '/#/admin/markets/1/dividends';
const enabled = 'Начисление дивидендов';
const baseRate = 'Базовая ставка, %';
const bonusRate = 'Максимальный бонус, %';
const costShare = 'Доля издержек на бонус, %';
const pendingBot = 'Ожидает пополнения кошелька бота';

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

async function open(browser: Browser, id: number, path: string): Promise<Page> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}, timezoneId: 'Asia/Omsk'});
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: randomUUID(), user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...fields].map(([name, value]): string => name + '=' + value).join('\n');
  fields.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  await page.route('https://telegram.org/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram=' + JSON.stringify({WebApp: {initData: fields.toString(), platform: 'web'}}),
  }));
  await page.goto('/#/' + path);
  return page;
}

const days = 'SELECT base_minor,bonus_minor,status,deficit_minor FROM dividend_market_days ORDER BY day';
const postings = `SELECT w.kind,w.owner_id,p.delta_minor FROM operations o
  JOIN postings p ON p.operation_id=o.id JOIN wallets w ON w.id=p.wallet_id
  WHERE o.kind='dividend' AND o.initiator='BOTX' ORDER BY o.id,p.delta_minor`;
const firstPayout = 'bot|1|-1108\nuser|2|1108';
const bothPayouts = firstPayout + '\nbot|1|-1224\nuser|2|1224';
const balance = 'SELECT available_minor FROM wallets WHERE user_id=2';

function response(page: Page, method: 'GET' | 'PATCH', path = botSettings): Promise<Response> {
  return page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith(path) && reply.request().method() === method);
}

async function readSettings(reply: Response): Promise<BotDividendSettings> {
  expect(reply.status()).toBe(200);
  const settings: BotDividendSettings = await reply.json();
  expect(settings).toMatchObject({botId: '1', username: 'example_bot'});
  return settings;
}

async function openSettings(page: Page, role: 'button' | 'link'): Promise<BotDividendSettings> {
  const [reply] = await Promise.all([
    response(page, 'GET'),
    page.getByRole(role, {name: 'Дивиденды', exact: true}).click(),
  ]);
  await expect(page).toHaveURL(role === 'button' ? ownerRoute : adminRoute);
  const settings = await readSettings(reply);
  await expect(page.getByRole('heading', {name: 'Дивиденды @example_bot', exact: true})).toBeVisible();
  await expect(page.getByText(/из кошелька бота.*только его выплаты/)).toBeVisible();
  const start = page.getByRole('time');
  await expect(start).toHaveAttribute('datetime', settings.effectiveDay + 'T00:00:00Z');
  await expect(start).toHaveText(/, 06:00$/);
  await expect(page.getByText(/В плане/)).toHaveCount(0);
  return settings;
}

async function save(page: Page, reason: string, path: string): Promise<string> {
  await page.getByLabel('Причина').fill(reason);
  await expect(page.getByText(/В плане/)).toHaveCount(0);
  await page.getByRole('button', {name: 'Проверить изменения'}).click();
  const [reply] = await Promise.all([
    response(page, 'PATCH', path),
    page.getByRole('button', {name: 'Подтвердить', exact: true}).click(),
  ]);
  expect(reply.status()).toBe(200);
  const receipt: Receipt = await reply.json();
  expect(receipt).toMatchObject({kind: 'settings', status: 'confirmed'});
  await expect(page.getByText('Настройки сохранены.', {exact: true})).toBeVisible();
  return receipt.revision;
}

async function saveBot(page: Page, reason: string): Promise<BotDividendSettings> {
  const [reply, revision] = await Promise.all([response(page, 'GET'), save(page, reason, botSettings)]);
  const settings = await readSettings(reply);
  expect(settings.revision).toBe(revision);
  return settings;
}

async function expectInherited(page: Page): Promise<void> {
  await expect(page.getByLabel(enabled)).toHaveValue('');
  for (const [label, value] of [[baseRate, '1,25'], [bonusRate, '2'], [costShare, '66,67']] as const) {
    await expect(page.getByLabel(label)).toHaveValue('');
    await expect(page.getByLabel(label)).toHaveAttribute('placeholder', value);
  }
  await expect(page.getByText(/В плане/)).toHaveCount(0);
}

async function openBotHistory(page: Page, available: string): Promise<Locator> {
  await page.goto('/#/owner/bots/1/wallet');
  await expect(page.getByText('@example_bot · Бот №1')).toBeVisible();
  await expect(page.getByText(available, {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'История операций'}).click();
  await expect(page.getByText('Кошелёк бота №1')).toBeVisible();
  await page.getByRole('button', {name: 'Дивиденды', exact: true}).click();
  await page.getByRole('button', {name: 'Исходящие', exact: true}).click();
  return page.getByRole('link', {name: /EXAMPLE · за /});
}

test('dividends initial: existing holder, closed position and underfunded bot wallet', async ({browser}: {browser: Browser}): Promise<void> => {
  // 10 × 11080 minor for 24h. Next day 10 × 11080 for 6h, 5 × 10519 for 6h, then zero.
  expect(query(days)).toBe('1108|0|paid|0\n408|816|pending_reserve|1124');
  expect(query(postings)).toBe(firstPayout);
  expect(query('SELECT coalesce(sum(quantity),0) FROM positions WHERE player_id=2')).toBe('0');
  const page = await open(browser, player, 'portfolio');
  await expect(page.getByText('Пока нет акций')).toBeVisible();
  await page.getByRole('button', {name: 'Дивиденды'}).click();
  await expect(page.getByText(pendingBot)).toBeVisible();
  await expect(page.getByText('11,08 BC')).toHaveCount(2);
  await expect(page.getByText('12,24 BC')).toHaveCount(2);
  await capture(page, 'pending');
  await page.goto('/#/asset/1');
  await expect(page.getByText('База 1% · Бонус 2%')).toBeVisible();
  await expect(page.getByText(pendingBot)).toBeVisible();
  await expect(page.getByText('Начисление дивидендов отключено')).toBeVisible();
  await capture(page, 'asset');
  await page.goto('/#/balance');
  await expect(page.getByText(bc(query(balance)), {exact: true})).toBeVisible();
  const paid = await openBotHistory(page, '1,00 BC');
  await expect(paid).toHaveCount(1);
  await expect(paid).toContainText('−11,08 BC');
  await capture(page, 'bot-history');
  await page.close();
  const owner = await open(browser, admin, 'admin/economy');
  await expect(owner.getByText(pendingBot)).toBeVisible();
  await expect(owner.getByText('Не хватает 11,24 BC')).toBeVisible();
  await owner.getByRole('link', {name: 'Настроить', exact: true}).click();
  await expect(owner.getByRole('heading', {name: 'Дивиденды по умолчанию'})).toBeVisible();
  await expect(owner.getByLabel(enabled)).toHaveValue('false');
  await expect(owner.getByText(/В плане/)).toHaveCount(0);
  await capture(owner, 'settings');
  await owner.close();
  expect(query(postings)).toBe(firstPayout);
});

test('dividends initial: owner overrides rates for tomorrow, admin restores defaults', async ({browser}: {browser: Browser}): Promise<void> => {
  const settings = await open(browser, admin, 'admin/settings/dividends');
  await settings.getByLabel(baseRate).fill('1,25');
  const defaultRevision = await save(settings, 'Общая ставка на завтра', '/api/v1/admin/economy/settings');
  const owner = await open(browser, player, 'owner/bots/1');
  const initial = await openSettings(owner, 'button');
  expect(initial.revision).toBe('0');
  expect(initial.defaultRevision).toBe(defaultRevision);
  expect(initial.values).toEqual({});
  expect(initial.resetValues).toEqual({
    dividendEnabled: 'false', dividendBaseRate: '1.25', dividendMaxBonusRate: '2', dividendCostShareRate: '66.67',
  });
  expect(initial.current).toMatchObject({enabled: false, baseRate: '1'});
  expect(initial.effectiveDay).toBe(query("SELECT (now() AT TIME ZONE 'UTC')::date + 1"));
  await expectInherited(owner);
  await capture(owner, 'owner-inherited');
  await owner.getByLabel(enabled).selectOption('true');
  await owner.getByLabel(baseRate).fill('3');
  await owner.getByLabel(bonusRate).fill('5');
  await owner.getByLabel(costShare).fill('50');
  const custom = await saveBot(owner, 'Ставки для EXAMPLE');
  expect(custom.values).toEqual({
    dividendEnabled: 'true', dividendBaseRate: '3', dividendMaxBonusRate: '5', dividendCostShareRate: '50',
  });
  expect(custom.current).toEqual(initial.current);
  await owner.getByLabel(baseRate).fill('');
  const partial = await saveBot(owner, 'Вернуть общую базовую ставку');
  expect(partial.values).toEqual({dividendEnabled: 'true', dividendMaxBonusRate: '5', dividendCostShareRate: '50'});
  await owner.close();

  await settings.goto('/#/admin/markets/1');
  expect(await openSettings(settings, 'link')).toEqual(partial);
  await expect(settings.getByLabel(baseRate)).toHaveAttribute('placeholder', '1,25');
  await expect(settings.getByLabel(bonusRate)).toHaveValue('5');
  await capture(settings, 'admin-custom');
  await settings.getByRole('button', {name: 'Вернуть общие настройки'}).click();
  const reset = await saveBot(settings, 'Использовать общие настройки');
  expect(reset.values).toEqual({});
  expect(reset.resetValues).toEqual(initial.resetValues);
  expect(reset.defaultRevision).toBe(defaultRevision);
  expect(reset.current).toEqual(initial.current);
  await expectInherited(settings);
  await capture(settings, 'admin-reset');
  await settings.close();
  expect(query(postings)).toBe(firstPayout);
});

test('dividends initial: another player cannot read or change the bot settings', async ({browser}: {browser: Browser}): Promise<void> => {
  const owner = await open(browser, player, 'owner/bots/1');
  const before = await openSettings(owner, 'button');
  const other = await open(browser, otherPlayer, 'balance');
  await expect(other.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  const [denied] = await Promise.all([response(other, 'GET'), other.goto(ownerRoute)]);
  expect(denied.status()).toBe(404);
  await expect(other.getByText('Данные недоступны для этого аккаунта.')).toBeVisible();
  await expect(other.getByLabel(enabled)).toHaveCount(0);
  await capture(other, 'owner-denied');
  const authorization = await denied.request().headerValue('authorization');
  if (!authorization) throw Error('Expected authenticated settings request');
  const attempt = await other.request.patch(botSettings, {
    headers: {authorization},
    data: {
      requestId: randomUUID(), confirmed: true, reason: 'Чужой бот', values: {dividendBaseRate: '9'}, clear: [],
      expectedRevision: before.revision, expectedDefaultRevision: before.defaultRevision, expectedDividendDay: before.effectiveDay,
    },
  });
  expect(attempt.status()).toBe(404);
  await owner.goto('/#/owner/bots/1');
  expect(await openSettings(owner, 'button')).toEqual(before);
  await other.close();
  await owner.close();
});

test('dividends restart: bot top-up releases the exact frozen credit once', async ({browser}: {browser: Browser}): Promise<void> => {
  await expect.poll((): string => query(days)).toBe('1108|0|paid|0\n408|816|paid|0');
  expect(query(postings)).toBe(bothPayouts);
  const receipt = 'Чек №' + query("SELECT max(id) FROM operations WHERE kind='dividend'");
  const before = query('SELECT balance_minor FROM trade_receipts WHERE player_id=2 ORDER BY id DESC LIMIT 1');
  // The sale receipt includes the first dividend. Only the deferred one is added on restart.
  const finalBalance = String(BigInt(before) + 1224n);
  expect(query(balance)).toBe(finalBalance);
  const page = await open(browser, player, 'balance');
  await expect(page.getByText(bc(finalBalance), {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'История операций'}).click();
  await page.getByRole('button', {name: 'Дивиденды'}).click();
  const receipts = page.getByRole('link', {name: /EXAMPLE · за /});
  await expect(receipts).toHaveCount(2);
  await receipts.first().click();
  await expect(page.getByRole('heading', {name: receipt, exact: true})).toBeVisible();
  await expect(page.getByText('4,08 BC')).toBeVisible();
  await expect(page.getByText('8,16 BC')).toBeVisible();
  await expect(page.getByText('12,24 BC')).toBeVisible();
  await expect(page.getByText(bc(finalBalance), {exact: true})).toBeVisible();
  await capture(page, 'receipt');
  await page.goto('/#/portfolio?tab=dividends');
  await expect(page.getByText('23,32 BC')).toBeVisible();
  await expect(page.getByText('0,00 BC', {exact: true})).toBeVisible();
  const debits = await openBotHistory(page, '0,00 BC');
  await expect(debits).toHaveCount(2);
  await expect(debits.first()).toContainText('−12,24 BC');
  await debits.first().click();
  await expect(page.getByRole('heading', {name: receipt, exact: true})).toBeVisible();
  await expect(page.getByText('4,08 BC')).toBeVisible();
  await expect(page.getByText('8,16 BC')).toBeVisible();
  await expect(page.getByText('−12,24 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('0,00 BC', {exact: true})).toBeVisible();
  await capture(page, 'bot-receipt');
  await page.close();
  expect(query(postings)).toBe(bothPayouts);
});
