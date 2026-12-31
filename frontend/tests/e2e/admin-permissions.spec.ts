import {pressTelegramBack} from './telegram-back';
import {expect, test} from '@playwright/test';

test.use({timezoneId: 'Europe/Moscow'});

test('opens a permission, cancels and revokes it with a recorded reason', async ({page}) => {
  await page.goto('/?scenario=admin-permissions&session=permissions-flow#/admin/users/U-104');
  await page.getByRole('link', {name: 'Разрешения', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Разрешения Seraf'})).toBeVisible();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await expect(page.getByText('300 BC')).toBeVisible();
  await expect(page.getByText('1 000 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await page.getByLabel('Причина').fill('Доступ больше не требуется');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Действует', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await page.getByLabel('Причина').fill('Доступ больше не требуется');
  await page.getByRole('button', {name: 'Подтвердить отзыв'}).click();
  await expect(page.getByText('Событие BX-A-214')).toBeVisible();
  await expect(page.getByText('Доступ больше не требуется')).toBeVisible();
  await expect(page.getByText('29 ноября, 11:45')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Событие BX-A-214')).toBeVisible();
  await page.goto('/?scenario=admin-permissions&session=permissions-flow#/transfers/new');
  await expect(page.getByText('Разрешение отозвано')).toBeVisible();
  await page.goto('/?scenario=admin-permissions&session=permissions-flow#/admin/permissions/permission-u104-quest?user=U-104&result=BX-A-214');
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('link', {name: /Аудит/}).click();
  await page.getByRole('link', {name: /Отзыв разрешения/}).click();
  await expect(page.getByText('Отозвано', {exact: true})).toBeVisible();
});


test('supports back, keyboard and responsive widths', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-permissions&session=permissions-controls#/admin/users/U-104/permissions');
  await page.getByRole('link', {name: /QuestBot/}).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await page.getByLabel('Причина').fill('Сохранить ввод');
  await pressTelegramBack(page);
  await expect(page.getByText('Действует', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Сохранить ввод');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const dimensions = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(dimensions.scroll).toBe(dimensions.client);
    await expect(page.getByLabel('Причина')).toBeVisible();
  }
});

test('validates the reason and preserves it after a save failure', async ({page}) => {
  await page.goto('/?scenario=admin-permissions&session=permissions-error#/admin/permissions/permission-u104-quest?user=U-104');
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await page.getByRole('button', {name: 'Подтвердить отзыв'}).click();
  await expect(page.getByRole('alert')).toHaveText('Укажите причину отзыва.');
  await page.getByLabel('Причина').fill('Проверка сохранения');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key: string, value: string): void {
      if (key.startsWith('botx.scenario.')) throw new Error('storage unavailable');
      original.call(this, key, value);
    };
  });
  await page.getByRole('button', {name: 'Подтвердить отзыв'}).click();
  await expect(page.getByRole('alert')).toHaveText('Не удалось сохранить изменение. Попробуйте снова.');
  await expect(page.getByLabel('Причина')).toHaveValue('Проверка сохранения');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Действует', {exact: true})).toBeVisible();
});

test('animates state changes and respects reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-permissions&session=permissions-motion#/admin/permissions/permission-u104-quest?user=U-104');
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-name', 'none');
});

test('shows an empty permissions list for a different known user', async ({page}) => {
  await page.goto('/?scenario=admin-permissions&session=permissions-other#/admin/users/U-208/permissions');
  await expect(page.getByRole('heading', {name: 'Разрешения Алексей Морозов'})).toBeVisible();
  await expect(page.getByText('Разрешений пока нет')).toBeVisible();
  await expect(page.getByRole('link', {name: /QuestBot/})).toHaveCount(0);
});

test('keeps a completed receipt while showing revoked access for the next transfer', async ({page}) => {
  const base = '/?scenario=admin-permissions&session=permissions-history';
  await page.goto(`${base}#/transfers/new`);
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Перевести 10,05 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  const receipt = page.url();
  await page.goto(`${base}#/admin/permissions/permission-u104-quest?user=U-104`);
  await page.getByRole('button', {name: 'Отозвать'}).click();
  await page.getByLabel('Причина').fill('Доступ больше не требуется');
  await page.getByRole('button', {name: 'Подтвердить отзыв'}).click();
  await expect(page.getByText('Событие BX-A-214')).toBeVisible();
  await page.goto(`${base}#/transfers/new`);
  await expect(page.getByRole('heading', {name: 'Разрешение отозвано'})).toBeVisible();
  await page.goto(receipt);
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
});


test('ordinary account exposes its saved grant and rejects a mismatched owner', async ({page}) => {
  await page.goto('/#/admin/users/U-104');
  await page.getByRole('link', {name: 'Разрешения', exact: true}).click();
  await expect(page.getByRole('link', {name: /QuestBot/})).toBeVisible();
  await page.goto('/#/admin/permissions/permission-u104-quest?user=U-208');
  await expect(page.getByRole('heading', {name: 'Не найдено'})).toBeVisible();
});

test('shows only the selected owner’s registered permission after reload', async ({page}) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('botx.scenario.permissions-another-owner', JSON.stringify({version: 2, revision: 3, balance: 328000, holdings: {}, operations: [], claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 0}, permissions: [
      {id: 'grant-208', grantorWalletId: 'U-208', granteeBotId: 'telegram-1001', maxAmountMinor: 5000, remainingBudgetMinor: 12000, status: 'active', revision: 0},
      {id: 'grant-104', grantorWalletId: 'user', granteeBotId: 'telegram-1001', maxAmountMinor: 30000, remainingBudgetMinor: 100000, status: 'active', revision: 0},
    ]}}}));
  });
  await page.goto('/?scenario=admin-permissions&session=permissions-another-owner#/admin/users/U-208/permissions');
  await page.reload();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await expect(page.getByText('Разрешение U-208 → QuestBot')).toBeVisible();
  await expect(page.getByText('50 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('120 BC', {exact: true})).toBeVisible();
  await page.goto('/?scenario=admin-permissions&session=permissions-another-owner#/admin/permissions/grant-208?user=U-104');
  await expect(page.getByRole('heading', {name: 'Не найдено'})).toBeVisible();
  await page.goto('/?scenario=admin-permissions&session=permissions-another-owner#/admin/users/U-104/permissions');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await expect(page.getByText('Разрешение U-104 → QuestBot')).toBeVisible();
  await expect(page.getByText('300 BC', {exact: true})).toBeVisible();
});
