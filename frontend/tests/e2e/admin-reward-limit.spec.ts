import {expect, test} from '@playwright/test';

test('shows actual issued amounts without a quota editor on the bot and connection', async ({page}) => {
  await page.goto('/?scenario=admin-identities&session=bot-activity#/admin/bots/telegram-1001');
  await expect(page.getByText(/^Выдано с \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/)).toBeVisible();
  await expect(page.getByText('12 500 BC', {exact: true})).toBeVisible();
  await expect(page.getByText(/Лимит наград/)).toHaveCount(0);
  await page.getByRole('link', {name: /Разрешения бота/}).click();
  await expect(page.getByText('Из кошелька бота')).toBeVisible();
  await expect(page.getByText(/Лимит наград/)).toHaveCount(0);
});

test('allows two independent rewards above the former daily limit', async ({page}) => {
  const base = '/?scenario=reward-ready&session=reward-repeat#/owner/bots/telegram-1001/rewards';
  await page.goto(base + '/new');
  await page.getByLabel('Сумма награды').fill('2500');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выдать 2 500 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  await page.goto(base + '/new');
  await page.getByRole('button', {name: 'Выбрать получателя'}).click();
  await page.getByLabel('Имя или username').fill('Seraf');
  await page.getByRole('button', {name: 'Seraf · @seraf'}).click();
  await page.getByLabel('Сумма награды').fill('10');
  await page.getByLabel('За что').fill('Вторая награда');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выдать 10 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  await page.getByRole('button', {name: 'К наградам'}).click();
  await page.reload();
  await expect(page.getByText('9 990 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('2 960 BC', {exact: true})).toBeVisible();
});

test('retains the independent trading limit with no navigation to daily quotas', async ({page}) => {
  await page.goto('/#/admin/settings/limits');
  await expect(page.getByLabel('Максимум одной сделки')).toBeVisible();
  await expect(page.getByRole('link', {name: /Лимит наград/})).toHaveCount(0);
  await page.goto('/#/admin/economy/sources');
  await expect(page.getByText('Источники и лимиты')).toBeVisible();
  await expect(page.getByText('Лимит наград')).toHaveCount(0);
});

test('preserves ordinary session back, keyboard and responsive layouts for the bot', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/#/admin');
  await page.getByRole('link', {name: /Пользователи и боты/}).click();
  await page.getByRole('link', {name: /Боты/}).click();
  await page.getByRole('link', {name: /QuestBot/}).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/^Выдано с \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/)).toBeVisible();
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(size.scroll).toBe(size.client);
  }
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page).toHaveURL(/#\/admin\/bots$/);
});

test('retired quota links never edit legacy accounts', async ({page}) => {
  const legacy = {version: 1, revision: 0, balance: 328000, holdings: {}, operations: [], claimedOn: null};
  await page.addInitScript((account) => { localStorage.setItem('botx.demo.v1', JSON.stringify(account)); }, legacy);
  await page.goto('/#/admin/bots/telegram-1001/reward-limit');
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.getByLabel('Новый дневной лимит')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v1'))).toBe(JSON.stringify(legacy));
});
