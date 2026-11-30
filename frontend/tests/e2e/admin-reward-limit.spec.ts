import {expect, test} from '@playwright/test';

test('changes the shared reward limit and retains the audit and balances', async ({page}) => {
  await page.goto('/?scenario=admin-reward-limit&session=limit-success#/admin/bots/telegram-1001/reward-limit');
  await expect(page.getByRole('heading', {name: 'Лимит наград QuestBot'})).toBeVisible();
  await expect(page.getByText('1 550 BC', {exact: true})).toBeVisible();
  await page.getByLabel('Новый дневной лимит').fill('2500');
  await page.getByLabel('Причина').fill('Расширение программы наград');
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await expect(page.getByText('2 050 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await expect(page.getByRole('heading', {name: 'Лимит обновлён'})).toBeVisible();
  await expect(page.getByText('Событие BX-A-216')).toBeVisible();
  await page.reload();
  await expect(page.getByText('2 050 BC', {exact: true})).toBeVisible();
  await page.goto('/?scenario=admin-reward-limit&session=limit-success#/admin/audit');
  await page.getByRole('link', {name: /Изменение лимита наград/}).click();
  await expect(page.getByText('2 500 BC', {exact: true})).toBeVisible();
});

test('cancels confirmation and changes the limit below issued without changing wallets', async ({page}) => {
  const key = 'botx.scenario.limit-low';
  await page.goto('/?scenario=admin-reward-limit&session=limit-low#/admin/bots/telegram-1001');
  await page.getByRole('link', {name: /Лимит наград/}).click();
  await page.getByLabel('Новый дневной лимит').fill('400');
  await page.getByLabel('Причина').fill('Снижение лимита');
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await expect(page.getByText('0 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Отменить'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Снижение лимита');
  await expect(page.getByText('1 550 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await expect(page.getByText('0 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('450 BC', {exact: true})).toBeVisible();
  await page.reload();
  await expect(page.getByText('0 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('12 500 BC', {exact: true})).toBeVisible();
  const saved = await page.evaluate((storageKey) => JSON.parse(sessionStorage.getItem(storageKey)!), key);
  expect(saved.extras.admin.rewardLimits['telegram-1001'].amountMinor).toBe(40_000);
  await page.goto('/?scenario=admin-reward-limit&session=limit-low#/owner/bots/telegram-1001/rewards/new');
  await expect(page.getByText('0 BC', {exact: true}).first()).toBeVisible();
});

test('keeps the entered reason through conflicts and storage failures', async ({page}) => {
  const key = 'botx.scenario.limit-errors';
  await page.goto('/?scenario=admin-reward-limit&session=limit-errors#/admin/bots/telegram-1001/reward-limit');
  await page.getByLabel('Новый дневной лимит').fill('2500');
  await page.getByLabel('Причина').fill('Причина изменения');
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await page.reload();
  await page.getByLabel('Новый дневной лимит').fill('3000');
  await page.getByLabel('Причина').fill('Другая причина');
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await page.evaluate((storageKey) => { const account = JSON.parse(sessionStorage.getItem(storageKey)!); account.revision += 1; account.extras.admin.rewardLimits['telegram-1001'] = {amountMinor: 275_000, revision: 2}; sessionStorage.setItem(storageKey, JSON.stringify(account)); }, key);
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await expect(page.getByRole('heading', {name: 'Данные изменились'})).toBeVisible();
  await page.getByRole('button', {name: 'Обновить'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Другая причина');
  await expect(page.getByText('2 750 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('quota'); }; });
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить');
  await expect(page.getByLabel('Причина')).toHaveValue('Другая причина');
});

test('works in ordinary session and honours back, keyboard, responsive width and motion preferences', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/#/admin');
  await page.getByRole('link', {name: /Пользователи и боты/}).click();
  await page.getByRole('link', {name: /Боты/}).click();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('link', {name: /Лимит наград/}).click();
  await page.getByLabel('Новый дневной лимит').fill('2500');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Проверить изменение'}).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.22s');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.18s');
  await expect(page.getByLabel('Причина')).toHaveValue('Причина');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-name', 'none');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(size.scroll).toBe(size.client);
    await expect(page.getByRole('button', {name: 'Сохранить лимит'})).toBeVisible();
  }
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await expect(page.getByRole('heading', {name: 'Лимит обновлён'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('Лимит', {exact: true}).locator('..')).toContainText('2 500 BC');
});

test('saves the limit for a legacy account using its fixture authority', async ({page}) => {
  const legacy = {version: 1, revision: 0, balance: 328000, holdings: {}, operations: [], claimedOn: null};
  await page.addInitScript((account) => { localStorage.setItem('botx.demo.v1', JSON.stringify(account)); }, legacy);
  await page.goto('/#/admin/bots/telegram-1001/reward-limit');
  await page.getByLabel('Новый дневной лимит').fill('2500');
  await page.getByLabel('Причина').fill('Обновление');
  await page.getByRole('button', {name: 'Проверить изменение'}).click();
  await page.getByRole('button', {name: 'Сохранить лимит'}).click();
  await expect(page.getByRole('heading', {name: 'Лимит обновлён'})).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2')!));
  expect(saved.balance).toBe(legacy.balance);
  expect(saved.operations).toEqual(legacy.operations);
  expect(saved.extras.admin.auditEvents.at(-1)).toMatchObject({action: 'reward-limit', reason: 'Обновление'});
});
