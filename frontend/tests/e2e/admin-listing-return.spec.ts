import {expect, test} from '@playwright/test';

test('returns a listing, preserves the reason and allows the owner to resubmit', async ({page}) => {
  await page.goto('/?scenario=admin-listing-return&session=return-flow#/admin/listings');
  await page.getByRole('link', {name: 'Открыть заявку'}).click();
  await page.getByRole('button', {name: 'Вернуть на доработку'}).click();
  await expect(page.getByRole('heading', {name: 'Доработка StudyBot'})).toBeVisible();
  await expect(page.getByText('Заявка BX-L-204')).toBeVisible();
  await page.getByLabel('Причина').fill('Уточните возможности бота');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Подтвердите возврат'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Уточните возможности бота');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Вернуть заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка возвращена'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Заявка возвращена'})).toBeVisible();
  const url = new URL(page.url()); url.hash = '#/owner/applications/study-bot/status';
  await page.goto(url.toString());
  await expect(page.getByText('Уточните возможности бота')).toBeVisible();
  await page.getByRole('button', {name: 'Исправить заявку'}).click();
  await page.getByLabel('Описание').fill('Исправленное описание');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await page.getByRole('button', {name: 'Отправить заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('На рассмотрении', {exact: true})).toBeVisible();
});


test('cancel leaves the listing pending and the flow fits required widths with Telegram Back', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-listing-return&session=cancel#/admin/listings/study-bot/return');
  await page.getByLabel('Причина').fill('Причина');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expect(page.getByRole('button', {name: 'Продолжить'})).toBeVisible();
  }
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByLabel('Причина')).toHaveValue('Причина');
  await expect(page.getByRole('button', {name: 'Продолжить'})).toBeFocused();
  await page.emulateMedia({reducedMotion: 'reduce'});
  await expect(page.locator('main > section')).toHaveCSS('animation-name', 'none');
  await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
  await expect(page.getByText('На проверке', {exact: true}).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText('На проверке', {exact: true}).first()).toBeVisible();
});

for (const failure of ['denied', 'conflict', 'storage'] as const) test(`keeps the reason when the actual source reports ${failure}`, async ({page}) => {
  await page.goto(`/?scenario=admin-listing-return&session=error-${failure}#/admin/listings/study-bot/return`);
  if (failure !== 'storage') {
    await page.getByLabel('Причина').fill('Первое решение');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: 'Вернуть заявку'}).click();
    await expect(page.getByRole('heading', {name: 'Заявка возвращена'})).toBeVisible();
    const url = new URL(page.url()); url.hash = '#/owner/applications/study-bot/status';
    await page.goto(url.toString());
    await page.getByRole('button', {name: 'Исправить заявку'}).click();
    await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
    await page.getByRole('button', {name: 'Отправить заявку'}).click();
    await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
    url.hash = '#/admin/listings/study-bot/return';
    await page.goto(url.toString());
  }
  await page.getByLabel('Причина').fill('Сохранённая причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate((kind) => {
    const key = `botx.scenario.error-${kind}`;
    if (kind === 'storage') {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name): void { Storage.prototype.setItem = original; throw new Error(`${name}: failed`); };
      return;
    }
    // Create a persisted account before changing its authoritative state.
    const raw = sessionStorage.getItem(key);
    if (!raw) throw new Error('Expected initialized account');
    const account = JSON.parse(raw);
    account.revision += 1;
    if (kind === 'denied') account.extras.admin.context.permissions = [];
    else account.extras.owner.applications.find((item: {id: string}) => item.id === 'study-bot').revision += 1;
    sessionStorage.setItem(key, JSON.stringify(account));
  }, failure);
  await page.getByRole('button', {name: 'Вернуть заявку'}).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Сохранённая причина');
});
