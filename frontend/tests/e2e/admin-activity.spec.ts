import {expect, test} from '@playwright/test';

test('opens the same reward from user and bot history and returns to each profile', async ({page}) => {
  await page.goto('/?scenario=admin-activity&session=activity-flow#/admin/users/U-104');
  await page.getByRole('link', {name: /История операций/}).click();
  await expect(page.getByRole('heading', {name: 'История Seraf'})).toBeVisible();
  await page.getByRole('link', {name: /Перевод Марии/}).click();
  await expect(page.getByText('Перевод BX-T-1002')).toBeVisible();
  await expect(page.getByText('50,25 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('link', {name: /Награда от QuestBot/}).click();
  await expect(page.getByText('Награда BX-R-190')).toBeVisible();
  await expect(page.getByText('3 280 BC')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Награда BX-R-190')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'История Seraf'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Пользователь U-104')).toBeVisible();
  await page.goto('/?scenario=admin-activity&session=activity-flow#/admin/bots/telegram-1001');
  await page.getByRole('link', {name: /История операций/}).click();
  await expect(page.getByRole('heading', {name: 'История QuestBot'})).toBeVisible();
  await expect(page.getByText('450 BC', {exact: true})).toBeVisible();
  await page.getByRole('link', {name: /Seraf · 100 BC/}).click();
  await expect(page.getByRole('heading', {name: 'Награда пользователю'})).toBeVisible();
  await expect(page.getByText('BX-R-190')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'История QuestBot'})).toBeVisible();
});

test('preserves origin and filter with keyboard, Telegram Back, reload and responsive widths', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-activity&session=activity-controls#/admin/users/U-104/activity?kind=reward');
  await expect(page.getByRole('link', {name: /Перевод Марии/})).toHaveCount(0);
  const reward = page.getByRole('link', {name: /Награда от QuestBot/});
  await reward.focus();
  await page.keyboard.press('Enter');
  await page.reload();
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'История Seraf'})).toBeVisible();
  await expect(page.getByRole('link', {name: /Перевод Марии/})).toHaveCount(0);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    for (const path of ['users/U-104/activity', 'activity/BX-T-1002?kind=users&subject=U-104', 'activity/BX-R-190?kind=users&subject=U-104', 'bots/telegram-1001/activity', 'activity/BX-R-190?kind=bots&subject=telegram-1001']) {
      await page.goto(`/?scenario=admin-activity&session=activity-controls#/admin/${path}`);
      await expect(page.locator('h1')).toBeVisible();
      const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
      expect(size.scroll).toBe(size.client);
    }
  }
});

test('applies transition durations and shows denied or missing states', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-activity&session=activity-motion#/admin/users/U-104');
  await page.getByRole('link', {name: /История операций/}).click();
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('link', {name: /История операций/}).click();
  await expect(page.locator('main')).toHaveCSS('animation-name', 'none');
  await page.goto('/?scenario=admin-activity&session=activity-motion#/admin/users/missing/activity');
  await expect(page.getByRole('heading', {name: 'Не найдено'})).toBeVisible();
  await page.goto('/#/admin');
  await page.evaluate(() => localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 1, balance: 0, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}}}})));
  await page.goto('/#/admin/activity/BX-R-190?kind=users&subject=U-104');
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
});

test('reports corrupted account data without replacing it and recovers on retry', async ({page}) => {
  const broken = JSON.stringify({version: 2, revision: 0, balance: 0, holdings: {}, operations: [{id: 'bad'}], claimedOn: null});
  await page.addInitScript((raw) => localStorage.setItem('botx.demo.v2', raw), broken);
  await page.goto('/#/admin/users/U-104/activity');
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeVisible();
  await expect(page.getByText('Операций пока нет')).toHaveCount(0);
  await expect(page.getByText('Награда от QuestBot')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBe(broken);
  await page.goto('/#/admin/activity/BX-R-190?kind=users&subject=U-104');
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBe(broken);
  await page.evaluate(() => localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 0, balance: 0, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin', permissions: ['users']}}}})));
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByRole('heading', {name: 'Не найдено'})).toBeVisible();
  await page.goto('/#/admin/users/U-104/activity');
  await expect(page.getByText('Операций пока нет')).toBeVisible();
});
