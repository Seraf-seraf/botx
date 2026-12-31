import {expect, test} from '@playwright/test';

test('finds users and bots and follows their distinct relationships', async ({page}) => {
  await page.goto('/?scenario=admin-identities&session=identities-flow#/admin');
  await page.getByRole('link', {name: /Пользователи и боты/}).click();
  await page.getByRole('link', {name: 'Пользователи', exact: true}).click();
  await page.getByLabel('Поиск').fill('Seraf');
  await page.getByRole('link', {name: /Seraf/}).click();
  await expect(page.getByText('Пользователь U-104')).toBeVisible();
  await expect(page.getByText('3 280 BC')).toBeVisible();
  await expect(page.getByText('120 BC')).toBeVisible();
  await page.goto('/?scenario=admin-identities&session=identities-flow#/admin/bots');
  await page.getByLabel('Поиск').fill('QuestBot');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await expect(page.getByText('6812345678')).toBeVisible();
  await expect(page.getByText('12 500 BC')).toBeVisible();
  await expect(page.getByText(/^Выдано с \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/)).toBeVisible();
  await page.getByRole('link', {name: /Владелец/}).click();
  await expect(page.getByText('U-208')).toBeVisible();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('link', {name: /Разрешения бота/}).click();
  await expect(page.getByText('HTTP API / MCP')).toBeVisible();
  await expect(page.getByText('Из кошелька бота')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Полномочия QuestBot')).toBeVisible();
});

test('preserves search on Back and supports keyboard and responsive layouts', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-identities&session=identities-controls#/admin/users');
  await page.getByLabel('Поиск').fill('missing');
  await expect(page.getByText('Ничего не найдено')).toBeVisible();
  await page.getByLabel('Поиск').fill('seraf');
  await page.getByRole('link', {name: /Seraf/}).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Пользователь U-104')).toBeVisible();
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByLabel('Поиск')).toHaveValue('seraf');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    for (const path of ['identities', 'users', 'users/U-104', 'bots', 'bots/telegram-1001', 'owners/U-208', 'bots/telegram-1001/connection']) {
      await page.goto(`/?scenario=admin-identities&session=identities-controls#/admin/${path}`);
      const dimensions = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
      expect(dimensions.scroll).toBe(dimensions.client);
      await expect(page.locator('h1')).toBeVisible();
    }
  }
});

test('uses directional transitions and respects reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-identities&session=identities-motion#/admin/identities');
  await page.getByRole('link', {name: 'Пользователи', exact: true}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'forward');
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: /назад/i}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('link', {name: 'Пользователи', exact: true}).click();
  await expect(page.locator('main')).toHaveCSS('animation-name', 'none');
});

test('handles direct entry, missing identities and restricted access', async ({page}) => {
  await page.goto('/?scenario=admin-identities&session=identities-direct#/admin/owners/U-208');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('6812345678')).toBeVisible();
  await expect(page.getByRole('link', {name: /История операций/})).toHaveAttribute('href', '#/admin/bots/telegram-1001/activity');
  await page.goto('/?scenario=admin-identities&session=identities-direct#/admin/users/unknown');
  await expect(page.getByRole('heading', {name: 'Не найдено'})).toBeVisible();
  await page.goto('/#/admin');
  await page.evaluate(() => localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}}}})));
  await page.goto('/#/admin/bots/telegram-1001/connection');
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  await expect(page.getByText('HTTP API / MCP')).toHaveCount(0);
});

test('searches and opens other registry bots by stable ID', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-identities&session=identity-registry#/admin/bots');
  await page.getByLabel('Поиск').fill('StudyBot');
  await page.getByRole('link', {name: /StudyBot/}).click();
  await expect(page.getByRole('heading', {name: 'StudyBot'})).toBeVisible();
  await expect(page.getByText('@study_helper_bot')).toBeVisible();
  await expect(page.getByRole('button', {name: /Разрешения бота/})).toBeDisabled();
  await page.goto('/?scenario=admin-identities&session=identity-registry#/admin/bots/telegram-1002');
  await expect(page.getByRole('heading', {name: 'StudyBot'})).toBeVisible();

});

test('returns to bots after visiting owner and reopening bot', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-identities&session=identity-back#/admin/bots');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('link', {name: /Владелец/}).click();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await expect(page.getByText('6812345678')).toBeVisible();
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Боты', exact: true})).toBeVisible();
});

test('shows an owner bot without an optional market symbol', async ({page}) => {
  await page.addInitScript(() => {
    const bot = {botId: 'extra-bot-id', ownerId: 'owner-1', applicationId: 'extra-app', name: 'ExtraBot', username: '@extra_bot'};
    const application = {id: 'extra-app', name: 'ExtraBot', username: '@extra_bot', status: 'draft'};
    localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 1, balance: 328000, holdings: {}, operations: [], claimedOn: null, extras: {owner: {ownerId: 'owner-1', bots: [bot], applications: [application]}}}));
  });
  await page.goto('/#/admin/owners/U-208');
  const bot = page.getByRole('link', {name: /ExtraBot/});
  await expect(bot).toContainText('@extra_bot');
  await expect(bot).not.toContainText('undefined');
  await expect(bot).not.toContainText('·');
  await bot.click();
  await expect(page.getByRole('heading', {name: 'ExtraBot'})).toBeVisible();
});
