import {expect, test} from '@playwright/test';

test('requests verification, restores the same request from owner cabinet and checks it', async ({page}) => {
  await page.goto('/?scenario=listing-draft-filled&session=verification-flow#/owner/applications/new');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Подтверди управление'})).toBeVisible();
  await page.getByLabel('Контакт в Telegram').fill('@alexey_m');
  await page.getByRole('button', {name: 'Запросить проверку'}).click();
  await expect(page.getByText('BX-L-204')).toBeVisible();
  await page.getByRole('button', {name: 'К моим ботам'}).click();
  await page.getByRole('link', {name: /StudyBot/}).click();
  await expect(page.getByText('BX-L-204')).toBeVisible();
  await page.reload();
  await expect(page.getByText('@alexey_m')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Управление подтверждено'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Проверить заявку'})).toBeEnabled();
  await expect(page.getByLabel(/токен/i)).toHaveCount(0);
});

test('failure keeps reason and contact for correction', async ({page}) => {
  await page.goto('/?scenario=owner-verification-failed&session=verification-failed#/owner/applications/study-bot/verification');
  await expect(page.getByText(/Не удалось связаться/)).toBeVisible();
  await page.getByRole('button', {name: 'Дополнить данные'}).click();
  await expect(page.getByLabel('Контакт в Telegram')).toHaveValue('@alexey_m');
  await page.getByLabel('Контакт в Telegram').fill('@new_contact');
  await page.getByLabel('Комментарий').fill('Связаться вечером');
  await page.getByRole('button', {name: 'Запросить проверку'}).click();
  await expect(page.getByText('@new_contact')).toBeVisible();
  await page.reload();
  await expect(page.getByText('@new_contact')).toBeVisible();
});

test('fits narrow and wide screens and handles Telegram Back', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.setViewportSize({width: 320, height: 844});
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=owner-verification-verified&session=verification-responsive#/owner/applications/study-bot/verification');
  await expect(page.getByRole('heading', {name: 'Управление подтверждено'})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Подтверди управление'})).toBeVisible();
  await page.getByLabel('Контакт в Telegram').focus();
  await expect(page.getByLabel('Контакт в Telegram')).toBeFocused();
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.setViewportSize({width: 1440, height: 844});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});


test('preserves edited contact and comment when returning to the cabinet', async ({page}) => {
  await page.goto('/?scenario=owner-verification-failed&session=verification-save#/owner/applications/study-bot/verification');
  await page.getByRole('button', {name: 'Дополнить данные'}).click();
  await page.getByLabel('Контакт в Telegram').fill('@evening');
  await page.getByLabel('Комментарий').fill('Вечером');
  await page.getByRole('button', {name: 'Сохранить и выйти'}).click();
  await page.getByRole('link', {name: /StudyBot/}).click();
  await page.getByRole('button', {name: 'Дополнить данные'}).click();
  await expect(page.getByLabel('Контакт в Telegram')).toHaveValue('@evening');
  await expect(page.getByLabel('Комментарий')).toHaveValue('Вечером');
});

test('back and bot card return to the same draft without losing edits', async ({page}) => {
  await page.goto('/?scenario=owner-verification-failed&session=verification-draft-back#/owner/applications/study-bot/verification');
  await page.getByRole('button', {name: 'Дополнить данные'}).click();
  await page.getByLabel('Контакт в Telegram').fill('@updated');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('Контакт в Telegram')).toHaveValue('@updated');
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Сохранить и выйти'}).click();
  await expect(page).toHaveURL(/study-bot\/edit/);
  await expect(page.getByLabel('Контакт для связи')).toHaveValue('@updated');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await page.getByRole('button', {name: 'Дополнить данные'}).click();
  await page.getByRole('button', {name: /StudyBot/}).click();
  await expect(page).toHaveURL(/study-bot\/edit/);
  await expect(page.getByLabel('Контакт для связи')).toHaveValue('@updated');
});

test('verified back shows the actual status without creating another request', async ({page}) => {
  await page.goto('/?scenario=owner-verification-verified&session=verification-verified-back#/owner/applications/study-bot/verification');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Управление подтверждено', {exact: true})).toBeVisible();
  await expect(page.getByText('Проверка не начата')).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'Запросить проверку'})).toBeDisabled();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Управление подтверждено'})).toBeVisible();
});


test('animates verification state changes and respects reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=owner-verification-failed&session=verification-motion#/owner/applications/study-bot/verification');
  await expect(page.getByText('Управление не подтверждено')).toHaveCSS('color', 'rgb(255, 197, 91)');
  await page.getByRole('button', {name: 'Дополнить данные'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  const frames = await page.locator('main > section').evaluate((element) => { const animation = element.getAnimations()[0]; return animation ? (animation.effect as KeyframeEffect).getKeyframes().map((frame) => frame.transform) : []; });
  expect(frames).toContain('translate(12px)');
  await page.getByRole('button', {name: 'Запросить проверку'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем управление'})).toBeVisible();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Управление подтверждено'})).toBeVisible();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-name', 'none');
});
