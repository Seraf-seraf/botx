import {expect, test} from '@playwright/test';

test('opens the owner dashboard from profile and returns', async ({page}) => {
  await page.goto('/?scenario=owner-ready&session=owner-profile#/profile');
  await page.getByRole('link', {name: 'Мои боты'}).click();
  await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  await expect(page.getByText('Черновик заявки')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Профиль'})).toBeVisible();
});

test('distinguishes empty, retry, denial and approved without a market', async ({page}) => {
  await page.goto('/?scenario=owner-empty&session=empty#/owner/bots');
  await expect(page.getByText('Добавь своего бота')).toBeVisible();
  await page.getByRole('button', {name: 'Подать заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Добавить бота'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Добавь своего бота')).toBeVisible();
  await page.goto('/?scenario=owner-error&session=error#/owner/bots');
  await expect(page.getByText('Не удалось загрузить ботов')).toBeVisible();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByText('На рассмотрении')).toBeVisible();
  await expect(page.getByText('Заявка BX-L-204 · 29 ноября')).toBeVisible();
  await page.goto('/?scenario=owner-denied&session=denied#/owner/bots');
  await expect(page.getByRole('heading', {name: 'Нет доступа'})).toBeVisible();
  await page.getByRole('button', {name: 'К своим ботам'}).click();
  await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  await page.goto('/?scenario=owner-denied&session=denied-back#/owner/bots');
  await expect(page.getByRole('heading', {name: 'Нет доступа'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Профиль'})).toBeVisible();
  await page.goto('/?scenario=owner-approved&session=approved#/owner/bots');
  await expect(page.getByText('Одобрен · STUDY')).toBeVisible();
  await expect(page.getByText('Торги ещё не открыты')).toBeVisible();
  await page.goto('/?scenario=owner-approved&session=approved#/');
  await expect(page.getByRole('link', {name: /Study Bot/})).toHaveCount(0);
});

test('preserves a paused listing across reload and return', async ({page}) => {
  await page.goto('/?scenario=owner-paused&session=paused#/owner/bots');
  await expect(page.getByText('Торги приостановлены · QST')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Акции и история сохранены', {exact: false})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('link', {name: 'Мои боты'}).click();
  await expect(page.getByText('Торги приостановлены · QST')).toBeVisible();
});

test('supports keyboard, Telegram Back and responsive motion', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.setViewportSize({width: 320, height: 844});
  await page.goto('/?scenario=owner-ready&session=keyboard#/profile');
  const link = page.getByRole('link', {name: 'Мои боты'});
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'forward');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Профиль'})).toBeVisible();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.setViewportSize({width: 1440, height: 844});
  await page.getByRole('link', {name: 'Мои боты'}).click();
  await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  expect(await page.locator('main').evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=owner-ready&session=direct#/owner/bots');
  await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Профиль'})).toBeVisible();
  expect(await page.locator('main').evaluate((element) => getComputedStyle(element).animationDuration)).toBe('0.18s');
});

test('recovers from a damaged account and shows the actual listing date', async ({page}) => {
  await page.addInitScript(() => { if (!sessionStorage.getItem('damaged-seeded')) { localStorage.setItem('botx.demo.v2', '{broken'); sessionStorage.setItem('damaged-seeded', '1'); } });
  await page.goto('/#/owner/bots');
  await expect(page.getByText('Не удалось загрузить ботов')).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('botx.demo.v2'));
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByText('Размещён · QST')).toBeVisible();
  await page.goto('/?scenario=payment-open&session=listing-date#/admin/listings/study-bot');
  await page.getByLabel('Начальная цена акции').fill('100');
  await page.getByLabel('Количество акций').fill('100');
  await page.getByRole('button', {name: 'Одобрить листинг'}).click();
  await page.getByRole('button', {name: 'Разместить акции'}).click();
  await expect(page.getByRole('heading', {name: 'Бот размещён'})).toBeVisible();
  await page.goto('/?scenario=payment-open&session=listing-date#/owner/bots');
  await expect(page.getByText('Размещён · STUDY')).toBeVisible();
  await expect(page.getByText('Торги открыты сегодня')).toBeVisible();
});
