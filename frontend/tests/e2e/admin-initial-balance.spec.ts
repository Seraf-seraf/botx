import {expect, test} from '@playwright/test';

test('confirms a new initial balance and retains it after reload', async ({page}) => {
  await page.goto('/?scenario=admin-initial-balance&session=initial-success#/admin/economy/initial-balance');
  await expect(page.getByText('50 000 BC', {exact: true})).toBeVisible();
  await page.getByLabel('Новое начисление').fill('150');
  await page.getByLabel('Причина').fill('Обновление условий регистрации');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Подтвердите баланс'})).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Событие BX-A-212')).toBeVisible();
  await page.reload();
  await expect(page.getByText('150 BC', {exact: true})).toBeVisible();
  const before = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.initial-success')!));
  await page.getByLabel('Новое начисление').fill('200');
  await page.getByLabel('Причина').fill('Ещё одно изменение');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: 'Стартовый баланс сохранён'})).toBeVisible();
  const after = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.initial-success')!));
  expect(after.balance).toEqual(before.balance);
  expect(after.operations).toEqual(before.operations);
  expect(after.extras.wallets).toEqual(before.extras.wallets);
  expect(after.extras.admin.auditEvents.slice(0, before.extras.admin.auditEvents.length)).toEqual(before.extras.admin.auditEvents);
});

test('opens from ordinary economy, cancels confirmation and preserves historical data', async ({page}) => {
  await page.goto('/#/admin');
  await page.getByRole('link', {name: /Экономика/}).click();
  await page.getByRole('link', {name: /Стартовый баланс/}).click();
  await page.getByLabel('Новое начисление').fill('150');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Причина');
  await page.reload();
  await expect(page.getByText('50 000 BC', {exact: true})).toBeVisible();
  await page.getByLabel('Новое начисление').fill('150');
  await page.getByLabel('Причина').fill('Обновление условий регистрации');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('link', {name: /Экономика/}).click();
  await expect(page.getByRole('link', {name: /Стартовый баланс/})).toContainText('150 BC');
  await page.goto('/#/admin/audit');
  await page.getByRole('link', {name: /Изменение стартового баланса/}).click();
  await expect(page.getByText('150 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('50 000 BC', {exact: true})).toBeVisible();
});

test('keeps input through a conflict and write failure', async ({page}) => {
  const key = 'botx.scenario.initial-errors';
  await page.goto('/?scenario=admin-initial-balance&session=initial-errors#/admin/economy/initial-balance');
  await page.getByLabel('Новое начисление').fill('150');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await page.reload();
  await page.getByLabel('Новое начисление').fill('200');
  await page.getByLabel('Причина').fill('Другая причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate((key) => {
    const account = JSON.parse(sessionStorage.getItem(key)!);
    account.revision += 1;
    account.extras.admin.initialBalance = {amountMinor: 17500, revision: 2};
    sessionStorage.setItem(key, JSON.stringify(account));
  }, key);
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: 'Данные изменились'})).toBeVisible();
  await page.getByRole('button', {name: 'Обновить'}).click();
  await expect(page.getByText('175 BC', {exact: true})).toBeVisible();
  await expect(page.getByLabel('Причина')).toHaveValue('Другая причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('quota'); }; });
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить');
  await expect(page.getByLabel('Причина')).toHaveValue('Другая причина');
});

test('supports Telegram Back, responsive layout and reduced motion', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-initial-balance&session=initial-controls#/admin/economy/initial-balance');
  await page.getByLabel('Новое начисление').fill('150');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Продолжить'}).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.22s');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.18s');
  await expect(page.getByLabel('Причина')).toHaveValue('Причина');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-name', 'none');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(size.scroll).toBe(size.client);
    await expect(page.getByRole('button', {name: 'Сохранить'})).toBeVisible();
  }
});

test('rejects access after economy permission is removed', async ({page}) => {
  await page.goto('/?scenario=admin-initial-balance&session=initial-denied#/admin/economy/initial-balance');
  await page.getByLabel('Новое начисление').fill('150');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await page.evaluate(() => {
    const key = 'botx.scenario.initial-denied';
    const account = JSON.parse(sessionStorage.getItem(key)!);
    account.extras.admin.context.permissions = [];
    sessionStorage.setItem(key, JSON.stringify(account));
  });
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Недостаточно прав'})).toBeVisible();
  await expect(page.getByLabel('Новое начисление')).toHaveCount(0);
});
