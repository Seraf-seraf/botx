import {createHmac, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {test, expect} from '@playwright/test';
import type {Browser, Page} from '@playwright/test';
import {mobileScreens} from './mobile-layout';

const capture = mobileScreens('economy-');

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}
async function open(browser: Browser, id: number): Promise<Page> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
    user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  fields.set(
    'hash',
    createHmac('sha256', key)
      .update([...fields].map(([k, v]) => k + '=' + v).join('\n'))
      .digest('hex'),
  );
  await page.route('https://telegram.org/**', (route) => route.abort());
  await page.addInitScript((initData: string): void => {
    Object.assign(window, {Telegram: {WebApp: {platform: 'web', initData}}});
  }, fields.toString());
  await page.goto('/#/balance');
  await expect(page.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  return page;
}
async function click(page: Page, name: string): Promise<void> {
  await page.getByText(name, {exact: true}).first().click();
}
async function back(page: Page): Promise<void> {
  await page.getByRole('button', {name: 'Назад', exact: true}).click();
}
async function configure(page: Page, reason: string): Promise<void> {
  await page.getByLabel('Причина').fill(reason);
  await click(page, 'Проверить изменения');
  await click(page, 'Подтвердить');
  await expect(page.getByText('Настройки сохранены.')).toBeVisible();
  await back(page);
}
async function submit(page: Page, amount: string, reason: string): Promise<void> {
  await page.getByLabel('Сумма, BC').fill(amount);
  await page.getByLabel('Причина').fill(reason);
  await click(page, 'Проверить операцию');
  await click(page, 'Подтвердить');
  await expect(page.getByRole('heading', {name: /Операция №.*выполнена/})).toBeVisible();
}
test('economy initial', async ({browser}) => {
  const admin = await open(browser, 100);
  await expect(admin.getByText(/начисление пока недоступно/)).toBeVisible();
  await capture(admin, 'balance');
  await click(admin, 'Администрирование');
  await click(admin, 'Экономика и резерв');
  await expect(admin.getByText('За последние 24 часа')).toBeVisible();
  await capture(admin, 'overview');
  await click(admin, 'Оборот и комиссии');
  await expect(admin.getByText('Оборот торгов за 24 часа')).toBeVisible();
  await expect(admin.getByText('Комиссии торгов')).toBeVisible();
  await capture(admin, 'turnover-and-fees');
  await back(admin);
  await click(admin, 'Настроить резерв');
  await submit(admin, '92000', 'Подготовка');
  await back(admin);
  const a = await open(browser, 200);
  await expect(a.getByText(/50\s000,00 BC/)).toBeVisible();
  await a.goto('/#/admin/settings');
  await expect(a).toHaveURL(/#\/balance$/);
  await expect(a.getByText('Настройки платформы')).toHaveCount(0);
  await click(admin, 'Стартовый баланс');
  await admin.getByLabel('Стартовый баланс, BC').fill('42000');
  await configure(admin, 'Новая сумма');
  await click(admin, 'Комиссии');
  await admin.getByLabel('Покупка, %').fill('0');
  await admin.getByLabel('Продажа, %', {exact: true}).fill('2,5');
  await admin.getByLabel('Перевод, %', {exact: true}).fill('2,5');
  await admin.getByLabel('Оплата, %', {exact: true}).fill('2,5');
  await admin.getByLabel('Награды, %', {exact: true}).fill('2,5');
  await admin.getByLabel('Административные начисления, %', {exact: true}).fill('2,5');
  await capture(admin, 'fee-settings');
  await configure(admin, 'Проверка нуля');
  await click(admin, 'Лимиты и бюджеты');
  await admin.getByRole('combobox', {name: 'Торговля', exact: true}).selectOption('false');
  await admin.getByLabel('Максимум одной сделки, BC', {exact: true}).fill('250,25');
  await admin.getByRole('combobox', {name: 'Переводы', exact: true}).selectOption('false');
  await admin.getByRole('combobox', {name: 'Оплата услуг', exact: true}).selectOption('false');
  await admin.getByLabel('Лимит перевода, BC', {exact: true}).fill('250,25');
  await admin.getByLabel('Бюджет переводов, BC', {exact: true}).fill('250,25');
  await admin.getByLabel('Период переводов, с', {exact: true}).fill('3600');
  await admin.getByRole('combobox', {name: 'Награды', exact: true}).selectOption('false');
  await expect(admin.getByLabel(/Лимит награды|Бюджет наград|Период наград/)).toHaveCount(0);
  await configure(admin, 'Настройки будущих операций');
  await click(admin, 'Лимиты и бюджеты');
  await expect(admin.getByRole('combobox', {name: 'Награды', exact: true})).toHaveValue('false');
  await expect(admin.getByLabel('Период переводов, с')).toHaveValue('3600');
  await back(admin);
  await click(admin, 'Разрешения на выпуск BC');
  await admin.getByLabel('Выпуск в резерв').selectOption('true');
  await admin.getByRole('combobox', {name: 'Выпуск игроку', exact: true}).selectOption('false');
  await admin.getByRole('combobox', {name: 'Выпуск подключённому боту', exact: true}).selectOption('false');
  await configure(admin, 'Разрешить выпуск');
  const policy = JSON.parse(query('select values_json from economy_settings'));
  expect(Object.keys(policy)).toHaveLength(18);
  for (const key of ['rewardLimitMinor', 'rewardBudgetMinor', 'rewardPeriodSeconds']) expect(policy).not.toHaveProperty(key);
  expect(policy).toMatchObject({
    buyRate: '0',
    sellRate: '2.5',
    transferLimitMinor: '25025',
    issueUser: 'false',
    rewardEnabled: 'false',
  });

  const [b, b2] = await Promise.all([open(browser, 300), open(browser, 300)]);
  for (const player of [b, b2]) await expect(player.getByText(/42\s000,00 BC/)).toBeVisible();
  const c = await open(browser, 400);
  await expect(c.getByText(/начисление пока недоступно/)).toBeVisible();
  expect(query("select count(*) from operations where kind='grant' and status='confirmed'")).toBe('2');
  await click(admin, 'Экономика и резерв');
  await click(admin, 'Эмиссия BC');
  let issued = 0;
  await admin.route('**/api/v1/admin/economy/issuance', async (route) => {
    issued++;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort('failed');
  });
  await submit(admin, '42001', 'Пополнение после отказа');
  expect(issued).toBe(1);
  await capture(admin, 'issuance-recovered');
  const reserveReceipt = await admin.getByText(/^Системный кошелёк ·/).innerText();
  await admin.getByRole('link', {name: 'Событие аудита'}).click();
  await expect(admin.getByText('Причина', {exact: true}).locator('..')).toContainText('Пополнение после отказа');
  await capture(admin, 'reserve-audit');
  await click(c, 'Проверить начисление');
  await expect(c.getByText(/42\s000,00 BC/)).toBeVisible();
  await click(admin, 'К квитанции');
  await expect(admin.getByRole('heading', {name: /Операция №.*выполнена/})).toBeVisible();
  await expect(admin.getByText(/^Системный кошелёк ·/)).toHaveText(reserveReceipt);
  expect(issued).toBe(1);
  await click(admin, 'К обзору экономики');
  await click(admin, 'Корректировка');
  await admin.getByLabel('ID в BOTX').fill(query('select id from users where telegram_id=400'));
  await submit(admin, '1', 'Корректировка игроку');
  await admin.getByRole('link', {name: 'Событие аудита'}).click();
  await expect(admin.getByText('Причина', {exact: true}).locator('..')).toContainText('Корректировка игроку');
  await capture(admin, 'player-adjustment-audit');
  await back(admin);
  await expect(admin.getByRole('heading', {name: /Операция №.*выполнена/})).toBeVisible();
  await click(admin, 'Журнал аудита');
  await admin
    .getByText(/Пополнение после отказа/)
    .first()
    .click();
  await expect(admin.getByText('Причина', {exact: true}).locator('..')).toContainText('Пополнение после отказа');
  await capture(admin, 'audit');
  await click(admin, 'К квитанции');
  await expect(admin.getByRole('heading', {name: /Операция №.*выполнена/})).toBeVisible();
  await back(admin);
  await expect(admin.getByText('Причина', {exact: true}).locator('..')).toContainText('Пополнение после отказа');
  await back(admin);
  await expect(admin.getByRole('link', {name: /Пополнение после отказа/})).toBeVisible();
  expect(query("select count(*) from operations where kind='issuance'")).toBe('1');
  expect(query('select sum(available_minor+locked_minor) from wallets')).toBe('13400100');
  expect(query("select available_minor from wallets where kind='system'")).toBe('0');
  expect(query('select count(*) from admin_audit')).toBe('7');
  expect(await admin.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const page of [a, b, b2, c, admin]) await page.close();
});
test('economy restart', async ({browser}) => {
  const a = await open(browser, 200);
  await expect(a.getByText(/50\s000,00 BC/)).toBeVisible();
  const c = await open(browser, 400);
  await expect(c.getByText(/42\s001,00 BC/)).toBeVisible();
  await expect(c.getByText(/Стартовое начисление/)).toHaveCount(0);
  await capture(c, 'balance-granted');
  await click(c, 'История операций');
  await expect(c.getByText(/Корректировка ·/)).toBeVisible();
  await expect(c.getByText(/Стартовое начисление ·/)).toBeVisible();
  expect(query("select revision,values_json->>'buyRate',values_json->>'startMinor' from economy_settings")).toBe(
    '5|0|4200000',
  );
  expect(query("select count(*) from operations where kind='grant' and status='confirmed'")).toBe('3');
  expect(query('select sum(locked_minor) from wallets')).toBe('0');
  expect(query('select count(*) from admin_audit')).toBe('7');
  await a.close();
  await c.close();
});
