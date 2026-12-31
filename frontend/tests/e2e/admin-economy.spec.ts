import {expect, test} from '@playwright/test';

test.use({timezoneId: 'Europe/Moscow'});

test('opens the economy, reserves, turnover and transfer parameters', async ({page}) => {
  await page.goto('/?scenario=admin-economy&session=economy-flow#/admin');
  await page.getByRole('link', {name: /Экономика/}).click();
  await expect(page.getByRole('heading', {name: 'Экономика'})).toBeVisible();
  await expect(page.getByText('2 000 000 BC')).toBeVisible();
  await expect(page.getByText('На 29 ноября, 11:00')).toBeVisible();
  await page.getByRole('link', {name: /Резервы/}).click();
  await expect(page.getByText('250 000 BC')).toBeVisible();
  await page.getByRole('link', {name: /QuestBot · QST/}).click();
  await expect(page.getByText('30 000 BC')).toHaveCount(0);
  await expect(page.getByText('2 500 QST')).toBeVisible();
  await expect(page.getByText('248 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('link', {name: /Оборот и комиссии/}).click();
  for (const value of ['184 500 BC', '124 000 BC', '60 500 BC', '9 225 BC', '175 BC', '9 400 BC']) await expect(page.getByText(value, {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('link', {name: /Источники и лимиты/}).click();
  await page.getByRole('link', {name: /Переводы из кошельков ботов/}).click();
  await expect(page.getByText('0,5%', {exact: true})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Параметры переводов'})).toBeVisible();
});

test('supports responsive screens, keyboard and Telegram Back with both motion settings', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-economy&session=economy-visual#/admin/economy');
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await expect(page.locator('[data-app-shell] > header')).toHaveCount(0);
  const reserves = page.getByRole('link', {name: /Резервы/});
  await reserves.focus();
  await expect(reserves).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', {name: 'Резервы'})).toBeVisible();
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.22s');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Экономика'})).toBeVisible();
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  const routes = ['economy', 'economy/reserves', 'economy/reserves/QST', 'economy/sources', 'economy/transfers', 'economy/turnover'];
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    for (const route of routes) {
      await page.goto(`/?scenario=admin-economy&session=economy-visual#/admin/${route}`);
      await expect(page.locator('main h1')).toBeVisible();
      const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
      expect(size.scroll).toBe(size.client);
      await expect(page.locator('main')).toHaveCSS('animation-name', 'none');
    }
  }
});

test('ordinary new sessions work and existing accounts and permissions are preserved', async ({page}) => {
  await page.goto('/#/admin/economy');
  await expect(page.getByText('2 000 000 BC')).toBeVisible();
  await page.reload();
  await expect(page.getByText('250 000 BC')).toHaveCount(0);
  await page.getByRole('link', {name: /Резервы/}).click();
  await expect(page.getByText('250 000 BC')).toBeVisible();
  const old = JSON.stringify({version: 2, revision: 2, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}}, wallets: {totalSupply: null, balances: {system: 345}}}});
  await page.evaluate((data) => localStorage.setItem('botx.demo.v2', data), old);
  await page.goto('/#/admin/economy');
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBe(old);
});


test('shows an error for corrupt storage and an empty state for an older account without economy data', async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('botx.demo.v2', '{broken'));
  await page.goto('/#/admin/economy');
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBe('{broken');
  const old = JSON.stringify({version: 2, revision: 2, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin', permissions: ['economy']}}, wallets: {totalSupply: null, balances: {system: 345}}}});
  await page.evaluate((data) => localStorage.setItem('botx.demo.v2', data), old);
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByRole('heading', {name: 'Данные недоступны'})).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBe(old);
});

test('handles a valid account without admin data and an invalid historical timestamp', async ({page}) => {
  const old = {version: 2, revision: 0, balance: 12345, holdings: {}, operations: [], claimedOn: null};
  await page.goto('/#/admin/economy');
  await page.evaluate((account) => localStorage.setItem('botx.demo.v2', JSON.stringify(account)), old);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2')!))).toEqual(old);
  const corrupted = {...old, extras: {admin: {context: {actorId: 'admin', permissions: ['economy']}, economy: {asOf: Number.MAX_SAFE_INTEGER, buyMinor: 1, sellMinor: 1, tradeFeesMinor: 1, transferVolumeMinor: 1, transferFeesMinor: 1, reserves: []}}, wallets: {totalSupply: 100, balances: {system: 0}}}};
  await page.evaluate((account) => localStorage.setItem('botx.demo.v2', JSON.stringify(account)), corrupted);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2')!))).toEqual(corrupted);
});
