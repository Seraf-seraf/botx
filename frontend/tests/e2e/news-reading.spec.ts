import {expect, test} from '@playwright/test';

test.use({timezoneId: 'Europe/Moscow'});

test('opens a patchnote without revision controls and returns to the same filtered feed', async ({page}) => {
  await page.goto('/?scenario=news-subscribed&session=read-history#/news?tab=following');
  await page.getByRole('heading', {name: 'Встречайте командные квесты'}).click();
  await expect(page.getByText('Версия 2.4')).toBeVisible();
  await expect(page.getByText('История изменений')).toHaveCount(0);
  await page.getByRole('button', {name: 'К странице бота'}).click();
  await expect(page).toHaveURL(/#\/asset\/QST$/);
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Встречайте командные квесты'})).toBeVisible();
  await expect(page.getByText('Версия 2.4')).toBeVisible();
  await page.getByRole('button', {name: 'Отписаться'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Подписки'})).toBeVisible();
  await expect(page.getByText('Встречайте командные квесты')).toHaveCount(0);
});

test('system maintenance opens its own full text', async ({page}) => {
  await page.goto('/?scenario=news-system-maintenance&session=system#/news');
  await page.getByRole('button', {name: /Новости BOTX/}).click();
  await page.getByRole('heading', {name: 'Короткое обслуживание ночью'}).click();
  await expect(page.getByText(/03:00 до 03:20/)).toBeVisible();
  await expect(page.getByText(/03:18/).first()).toBeVisible();
});

test('unavailable material returns to the original feed and filters after reload', async ({page}) => {
  await page.goto('/?scenario=news-unavailable&session=removed#/news/posts/quest-team?revision=quest-team-2&origin=%2Fnews%3Ftab%3Dfollowing');
  await expect(page.getByText('Материал недоступен')).toBeVisible();
  await page.reload();
  await page.getByRole('button', {name: 'К новостям'}).click();
  await expect(page.getByRole('heading', {name: 'Подписки'})).toBeVisible();
});

test('December publication stays distinct from the 2.4 patchnote', async ({page}) => {
  await page.goto('/?scenario=news-december-published&session=december#/news');
  await page.getByRole('heading', {name: 'Новые маршруты декабря'}).click();
  await expect(page.getByText('Версия 2.5')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Новые маршруты декабря'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('heading', {name: 'Встречайте командные квесты'}).click();
  await expect(page.getByText('Версия 2.4')).toBeVisible();
});

test('asset news entry and filtered bot feed restore their origins', async ({page}) => {
  await page.goto('/?scenario=news-reading&session=asset-origin#/asset/QST');
  await page.getByRole('button', {name: 'Новости QuestBot'}).click();
  await page.getByRole('button', {name: 'События'}).click();
  await page.getByRole('heading', {name: 'Уведомления восстановлены'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('button', {name: 'События'})).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/asset\/QST$/);
});

test('reading supports Telegram Back, keyboard focus and narrow and wide layouts', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.emulateMedia({reducedMotion: width === 390 ? 'no-preference' : 'reduce'});
    await page.goto(`/?scenario=news-reading&session=layout-${width}#/news`);
    await page.getByRole('link', {name: /Встречайте командные квесты/}).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', {name: 'Встречайте командные квесты'})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByText('История изменений')).toHaveCount(0);
    await page.getByRole('button', {name: 'К странице бота'}).click();
    await expect(page).toHaveURL(/#\/asset\/QST$/);
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByText('Версия 2.4')).toBeVisible();
    if (width === 390) {
      await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
      expect(await page.locator('main').evaluate((el) => getComputedStyle(el).animationDuration)).toBe('0.18s');
    }
  }
});


test('Muse integration displays the assigned publication time', async ({page}) => {
  await page.goto('/?scenario=news-reading&session=muse-time#/news/posts/muse-telegram');
  await expect(page.getByText('Анна Белова · 28 ноября 2026, 15:20')).toBeVisible();
});

test('subscribing from either patchnote opens confirmation and persists the subscription', async ({page}) => {
  for (const [scenario, id] of [['news-reading', 'quest-team'], ['news-december-published', 'quest-december']]) {
    await page.goto(`/?scenario=${scenario}&session=confirm-${id}#/news/posts/${id}?origin=%2Fnews%3Ftab%3Dall`);
    await page.getByRole('button', {name: 'Подписаться'}).click();
    await expect(page.getByText('Ты подписан')).toBeVisible();
    await expect(page).toHaveURL(/#\/news\/bots\/QST\?/);
    const origin = await page.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('origin'));
    expect(origin).toContain(`/news/posts/${id}?`);
    expect(new URLSearchParams(origin?.split('?')[1]).get('origin')).toBe('/news?tab=all');
    expect(new URLSearchParams(origin?.split('?')[1]).get('revision')).toBe(`${id === 'quest-team' ? 'quest-team-2' : 'quest-december-1'}`);
    await page.reload();
    await expect(page.getByText('Ты подписан')).toBeVisible();
    await page.getByRole('button', {name: 'К подпискам'}).click();
    await expect(page.getByRole('heading', {name: 'Подписки'})).toBeVisible();
    await expect(page.getByText('Встречайте командные квесты')).toBeVisible();
  }
});

test('system feed distinguishes loading and error, then retries', async ({page}) => {
  await page.goto('/?scenario=news-loading&session=system-loading#/news/system');
  await expect(page.getByRole('status')).toBeVisible();
  await expect(page.getByText('Короткое обслуживание ночью')).toHaveCount(0);
  await page.goto('/?scenario=news-error&session=system-error#/news/system');
  await expect(page.getByText('Не удалось загрузить новости')).toBeVisible();
  await expect(page.getByText('Короткое обслуживание ночью')).toHaveCount(0);
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByText('Короткое обслуживание ночью')).toBeVisible();
});


test('subscription storage failure keeps the article and allows a retry', async ({page}) => {
  await page.goto('/?scenario=news-reading&session=reading-storage#/news/posts/quest-team');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    (window as unknown as {restoreStorage: () => void}).restoreStorage = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = () => { throw new Error('storage unavailable'); };
  });
  await page.getByRole('button', {name: 'Подписаться'}).click();
  await expect(page.getByRole('alert')).toHaveText('Не удалось сохранить подписку. Попробуй ещё раз.');
  await expect(page.getByRole('heading', {name: 'Встречайте командные квесты'})).toBeVisible();
  await page.evaluate(() => (window as unknown as {restoreStorage: () => void}).restoreStorage());
  await page.getByRole('button', {name: 'Подписаться'}).click();
  await expect(page.getByText('Ты подписан')).toBeVisible();
});
