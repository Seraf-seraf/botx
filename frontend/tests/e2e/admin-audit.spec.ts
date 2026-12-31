import {expect, test} from '@playwright/test';

test.use({timezoneId: 'Europe/Moscow'});

test('opens audit history and both immutable event details, including after reload', async ({page}) => {
  await page.goto('/?scenario=admin-audit-history&session=audit-history#/admin');
  await page.getByRole('link', {name: /Аудит/}).click();
  await expect(page.getByRole('link', {name: /BX-E-500/})).toBeVisible();
  await expect(page.getByRole('link', {name: /BX-A-204/})).toBeVisible();
  await page.getByRole('link', {name: /BX-E-500/}).click();
  await expect(page.getByText('Эмиссия BX-E-500')).toBeVisible();
  await expect(page.getByText('10 000 BC')).toBeVisible();
  await expect(page.getByText('250 000 BC')).toBeVisible();
  await expect(page.getByText('27 ноября, 09:00')).toBeVisible();
  await page.reload();
  await expect(page.getByText('250 000 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('link', {name: /BX-A-204/}).click();
  await expect(page.getByText('Событие BX-A-204')).toBeVisible();
  await expect(page.getByText('4 000 BC')).toBeVisible();
  await expect(page.getByText('5 000 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Аудит'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
});

test('supports keyboard, Telegram Back, responsive layouts and motion preferences', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-audit-history&session=audit-controls#/admin/audit');
  const event = page.getByRole('link', {name: /BX-E-500/});
  await event.focus();
  await expect(event).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Эмиссия BX-E-500')).toBeVisible();
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.22s');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Аудит'})).toBeVisible();
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('link', {name: /BX-A-204/}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-name', 'none');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(size.scroll).toBe(size.client);
    await expect(page.getByText('5 000 BC')).toBeVisible();
  }
});

test('keeps restricted and missing audit entries distinct', async ({page}) => {
  await page.goto('/?scenario=admin-audit-history&session=audit-missing#/admin/audit/missing');
  await expect(page.getByText('Событие не найдено')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Аудит'})).toBeVisible();
  await page.addInitScript(() => localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}}}})));
  await page.goto('/#/admin/audit/BX-E-500');
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  await expect(page.getByText('Эмиссия BX-E-500')).toHaveCount(0);
});

test('keeps restricted permissions when stored audit history is malformed', async ({page}) => {
  const saved = {version: 2, revision: 5, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}, auditEvents: [{id: 'broken'}]}}};
  await page.addInitScript((account) => localStorage.setItem('botx.demo.v2', JSON.stringify(account)), saved);
  await page.goto('/#/admin/audit/BX-E-500');
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  await expect(page.getByText('Эмиссия BX-E-500')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2')!))).toEqual(saved);
});

test('reports damaged history to an authorized administrator without replacing saved data', async ({page}) => {
  const saved = {version: 2, revision: 5, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: ['economy']}, auditEvents: [{id: 'broken'}]}}};
  await page.addInitScript((account) => localStorage.setItem('botx.demo.v2', JSON.stringify(account)), saved);
  await page.goto('/#/admin/audit');
  await expect(page.getByText('Не удалось загрузить историю аудита')).toBeVisible();
  await expect(page.getByText('BX-E-500')).toHaveCount(0);
  await page.goto('/#/admin/audit/BX-E-500');
  await expect(page.getByText('Не удалось загрузить историю аудита')).toBeVisible();
  await expect(page.getByText('Событие не найдено')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2')!))).toEqual(saved);
});
