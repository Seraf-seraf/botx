import {expect, test} from '@playwright/test';

test('verified owner submits once and reload keeps the pending application', async ({page}) => {
  await page.goto('/?scenario=listing-review-ready&session=submit-flow#/owner/applications/study-bot/review');
  await expect(page.getByRole('heading', {name: 'Проверь заявку'})).toBeVisible();
  await page.getByRole('button', {name: 'Отправить заявку'}).dblclick();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('На рассмотрении', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'К моим ботам'}).click();
  await expect(page.getByRole('link', {name: /StudyBot/})).toContainText('На рассмотрении');
  await page.getByRole('link', {name: /StudyBot/}).click();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
});

test('returned application opens same saved data, can be corrected and resubmitted', async ({page}) => {
  await page.goto('/?scenario=listing-returned&session=returned-flow#/owner/applications/study-bot/status');
  await expect(page.getByRole('heading', {name: 'Заявку нужно дополнить'})).toBeVisible();
  await expect(page.getByText('Мария Иванова')).toBeVisible();
  await page.getByRole('button', {name: 'Исправить заявку'}).click();
  await expect(page).toHaveURL(/study-bot\/edit/);
  await expect(page.getByLabel('Название')).toHaveValue('StudyBot');
  await page.getByLabel('Описание').fill('Исправленное описание');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Проверь заявку'})).toBeVisible();
  await expect(page.getByText('Исправленное описание')).toBeVisible();
  await page.getByRole('button', {name: 'Отправить заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
});

test('rejection survives Back and approved remains closed until listed', async ({page}) => {
  await page.goto('/?scenario=listing-rejected-owner&session=rejected-flow#/owner/applications/study-bot/status');
  await expect(page.getByRole('heading', {name: 'Заявка отклонена'})).toBeVisible();
  await expect(page.getByText('Мария Иванова')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('link', {name: /StudyBot/})).toContainText('Заявка отклонена');
  await page.goto('/?scenario=listing-approved-owner&session=approved-flow#/owner/applications/study-bot/status');
  await expect(page.getByText('Торги ещё не открыты', {exact: false})).toBeVisible();
  await expect(page.getByText('1 000 000 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'StudyBot одобрен'})).toBeVisible();
  await page.goto('/?scenario=listing-listed-owner&session=listed-flow#/owner/applications/study-bot/status');
  await expect(page.getByRole('heading', {name: 'StudyBot размещён'})).toBeVisible();
});

test('processing and status screens fit narrow and wide displays, retain focus and respect motion settings', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.setViewportSize({width: 320, height: 844});
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=listing-submitting&session=processing-responsive#/owner/applications/study-bot/review');
  await expect(page.getByRole('heading', {name: 'Отправляем заявку'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Отправляем…'})).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  await page.goto('/?scenario=listing-returned&session=status-responsive#/owner/applications/study-bot/status');
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Исправить заявку'}).focus();
  await expect(page.getByRole('button', {name: 'Исправить заявку'})).toBeFocused();
  await page.emulateMedia({reducedMotion: 'reduce'});
  await expect(page.locator('main > section')).toHaveCSS('animation-name', 'none');
  await page.setViewportSize({width: 1440, height: 844});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('link', {name: /StudyBot/})).toContainText('Нужны изменения');
});

test('changing the bot username requires a new management verification', async ({page}) => {
  await page.goto('/?scenario=listing-review-ready&session=identity-change#/owner/applications/study-bot/review');
  await page.getByRole('button', {name: 'Изменить данные'}).click();
  await page.getByLabel('Telegram username').fill('@different_bot');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Подтверди управление'})).toBeVisible();
  await expect(page.getByLabel('Контакт в Telegram')).toHaveValue('@alexey_m');
  await expect(page.getByRole('button', {name: 'Запросить проверку'})).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Подтверди управление'})).toBeVisible();
  await page.getByRole('button', {name: 'Запросить проверку'}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await page.getByRole('button', {name: 'Проверить заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Проверь заявку'})).toBeVisible();
  await expect(page.getByText('@different_bot')).toBeVisible();
});
