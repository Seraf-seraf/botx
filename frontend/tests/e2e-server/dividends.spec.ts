import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {expect, test} from '@playwright/test';
import type {Browser, Page} from '@playwright/test';
import {bc} from '../../src/shared/data/economy-client';
import {mobileScreens} from './mobile-layout';

const capture = mobileScreens('dividends-');
const player = 20;
const admin = 10;

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

async function open(browser: Browser, id: number, path: string): Promise<Page> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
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
const operations = "SELECT count(DISTINCT o.id),count(*),sum(p.delta_minor) FROM operations o " +
  "JOIN postings p ON p.operation_id=o.id WHERE o.kind='dividend' AND o.initiator='BOTX'";
const balance = 'SELECT available_minor FROM wallets WHERE user_id=2';

test('dividends initial: existing holder, closed position and pending reserve', async ({browser}) => {
  // 10 × 11080 minor for 24h. Next day 10 × 11080 for 6h, 5 × 10519 for 6h, then zero.
  expect(query(days)).toBe('1108|0|paid|0\n408|816|pending_reserve|1124');
  expect(query(operations)).toBe('1|2|0');
  expect(query('SELECT coalesce(sum(quantity),0) FROM positions WHERE player_id=2')).toBe('0');
  const page = await open(browser, player, 'portfolio');
  await expect(page.getByText('Пока нет акций')).toBeVisible();
  await page.getByRole('button', {name: 'Дивиденды'}).click();
  await expect(page.getByText(/Ожидает пополнения резерва/)).toBeVisible();
  await expect(page.getByText('11,08 BC')).toHaveCount(2);
  await expect(page.getByText('12,24 BC')).toHaveCount(2);
  await capture(page, 'pending');
  await page.goto('/#/asset/1');
  await expect(page.getByText('База 1% · Бонус 2%')).toBeVisible();
  await expect(page.getByText('Начисление дивидендов отключено')).toBeVisible();
  await capture(page, 'asset');
  await page.goto('/#/balance');
  await expect(page.getByText(bc(query(balance)), {exact: true})).toBeVisible();
  await page.close();
  const owner = await open(browser, admin, 'admin/economy');
  await expect(owner.getByText('Не хватает 11,24 BC')).toBeVisible();
  await owner.getByRole('link', {name: 'Настроить', exact: true}).click();
  await expect(owner.getByLabel('Начисление дивидендов')).toHaveValue('false');
  await capture(owner, 'settings');
  await owner.close();
  expect(query(operations)).toBe('1|2|0');
});

test('dividends restart: top-up releases the exact frozen credit once', async ({browser}) => {
  await expect.poll(() => query(days)).toBe('1108|0|paid|0\n408|816|paid|0');
  expect(query(operations)).toBe('2|4|0');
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
  await expect(page.getByText('4,08 BC')).toBeVisible();
  await expect(page.getByText('8,16 BC')).toBeVisible();
  await expect(page.getByText('12,24 BC')).toBeVisible();
  await expect(page.getByText(bc(finalBalance), {exact: true})).toBeVisible();
  await capture(page, 'receipt');
  await page.goto('/#/portfolio?tab=dividends');
  await expect(page.getByText('23,32 BC')).toBeVisible();
  await expect(page.getByText('0,00 BC', {exact: true})).toBeVisible();
  await page.close();
  expect(query(operations)).toBe('2|4|0');
});
