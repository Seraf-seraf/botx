import {expect, test} from '@playwright/test';

test('opens existing sections and distinct resource states, then retries', async ({page}) => {
  await page.goto('/?scenario=admin-shell-states&session=admin-e2e#/admin');
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
  await expect(page.getByRole('link', {name: /Комиссии/})).toBeVisible();
  await page.getByRole('link', {name: /Заявки на листинг/}).click();
  await expect(page.getByRole('heading', {name: 'Новых заявок нет'})).toBeVisible();
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('button', {name: /Пользователи и боты/}).click();
  await expect(page.getByRole('status', {name: 'Загрузка пользователей'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: /Экономика/}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeVisible();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeHidden();
  await expect(page.getByText('Комиссия покупки')).toBeVisible();
});

test('opens administration from profile and protects restricted sections on direct entry', async ({page}) => {
  await page.addInitScript(() => {
    localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}}}}));
  });
  await page.goto('/#/profile');
  await page.getByRole('link', {name: 'Администрирование'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
  await page.getByRole('link', {name: /Заявки на листинг/}).click();
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  await expect(page.getByText('Новых заявок нет')).toHaveCount(0);
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('link', {name: /Комиссии/}).click();
  await expect(page.getByRole('heading', {name: 'Доступ ограничен'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
});

test('supports keyboard, Telegram Back, responsive layout and reduced motion', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-shell-states&session=admin-controls#/admin');
  const economy = page.getByRole('button', {name: /Экономика/});
  await economy.focus();
  await expect(economy).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить'})).toBeVisible();
  await expect(page.locator('main section').first()).toHaveCSS('animation-duration', '0.22s');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
  await page.emulateMedia({reducedMotion: 'reduce'});
  await economy.click();
  await expect(page.locator('main section').first()).toHaveCSS('animation-name', 'none');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const dimensions = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(dimensions.scroll).toBe(dimensions.client);
    await expect(page.getByRole('button', {name: 'Повторить'})).toBeVisible();
  }
});

test('returns from existing fees to administration when opened there', async ({page}) => {
  await page.goto('/#/admin');
  await page.getByRole('link', {name: /Комиссии/}).click();
  await expect(page.getByRole('heading', {name: 'Комиссии'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
});

test('keeps direct resource entries in their own context', async ({page}) => {
  await page.goto('/#/admin?section=users');
  await expect(page.getByRole('heading', {name: 'Пользователи'})).toBeVisible();
  await expect(page.getByText('Раздел пока недоступен')).toBeVisible();
  await expect(page.getByText('Комиссия покупки')).toHaveCount(0);
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
  await page.goto('/#/admin?section=economy');
  await expect(page.getByRole('heading', {name: 'Экономика'})).toBeVisible();
  await expect(page.getByText('Комиссия покупки')).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Пользователи'})).toHaveCount(0);
});
