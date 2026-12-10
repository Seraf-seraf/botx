import {expect, test} from '@playwright/test';

test('profile opens news and switches between feed filters', async ({page}) => {
  await page.goto('/?scenario=news-all&session=feed#/profile');
  await page.getByRole('link', {name: 'Новости'}).click();
  await expect(page.getByRole('heading', {name: 'Новости'})).toBeVisible();
  await page.getByRole('button', {name: 'Подписки'}).click();
  await expect(page.getByRole('heading', {name: 'Подписки'})).toBeVisible();
});

test('bot categories and error retry preserve bot and filter', async ({page}) => {
  await page.goto('/?scenario=news-error&session=error#/news/bots/QST?category=events');
  await expect(page.getByText('Не удалось загрузить новости')).toBeVisible();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByRole('heading', {name: 'Новости QuestBot'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'События'})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Уведомления восстановлены')).toBeVisible();
  await expect(page.getByText('Зимний сезон начинается')).toBeVisible();
  await page.getByRole('button', {name: 'Патчноуты'}).click();
  await expect(page.getByText('Встречайте командные квесты')).toBeVisible();
  await expect(page.getByText('Зимний сезон начинается')).toHaveCount(0);
  await page.getByRole('button', {name: 'Все', exact: true}).click();
  await expect(page.getByText('Зимний сезон начинается')).toBeVisible();
  await page.getByRole('button', {name: /Страница QuestBot/}).click();
  await expect(page).toHaveURL(/#\/asset\/QST/);
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Новости QuestBot'})).toBeVisible();
});

test('subscription survives reload and remains isolated by session', async ({page}) => {
  await page.goto('/?scenario=news-empty&session=subscription-a#/news/bots/QST');
  await page.getByRole('button', {name: 'Подписаться', exact: true}).click();
  await expect(page.getByText('Ты подписан')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Ты подписан')).toBeVisible();
  await page.getByRole('button', {name: 'К подпискам'}).click();
  await expect(page.getByText('Встречайте командные квесты')).toBeVisible();
  await page.goto('/?scenario=news-empty&session=subscription-b#/news?tab=following');
  await expect(page.getByText('Здесь пока тихо')).toBeVisible();
});

test('bot search supports selection and Escape restores focus', async ({page}) => {
  await page.goto('/?scenario=news-all&session=search#/news');
  const trigger = page.getByRole('button', {name: /Все боты/});
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Поиск').fill('Quest');
  await dialog.getByRole('button', {name: /QuestBot/}).click();
  await expect(page.getByRole('heading', {name: 'Новости QuestBot'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/bots=QST/);
  await expect(page.getByText('Заметки теперь в Telegram')).toHaveCount(0);
  await trigger.click();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('supports Telegram Back, reduced motion and narrow screens', async ({page}) => {
  await page.setViewportSize({width: 320, height: 844});
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `
    const handlers = new Set();
    window.pressBack = () => [...handlers].forEach((handler) => handler());
    window.Telegram = {WebApp: {platform: 'android', BackButton: {
      show() {}, hide() {}, onClick(handler) { handlers.add(handler); },
      offClick(handler) { handlers.delete(handler); },
    }}};
  `}));
  const pressBack = (): Promise<void> => page.evaluate(() => (window as Window & {pressBack: () => void}).pressBack());
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=news-all&session=back#/news');
  const trigger = page.getByRole('button', {name: /Все боты/});
  await trigger.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await pressBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/#\/news$/);
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.emulateMedia({reducedMotion: 'reduce'});
  await trigger.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await pressBack();
  await expect(page).toHaveURL(/#\/profile$/);
});

test('empty feed recovers through bot search and subscribed state can be undone', async ({page}) => {
  await page.goto('/?scenario=news-empty&session=recover#/news');
  await expect(page.getByText('Здесь пока тихо')).toBeVisible();
  await page.getByRole('button', {name: 'Найти ботов'}).click();
  await page.getByRole('dialog').getByRole('button', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: 'Подписаться', exact: true}).click();
  await expect(page.getByText('Ты подписан')).toBeVisible();
  await page.getByRole('button', {name: 'Отписаться'}).click();
  await expect(page.getByRole('button', {name: 'Подписаться', exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Подписки'}).click();
  await expect(page.getByText('Здесь пока тихо')).toBeVisible();
  await page.getByRole('button', {name: 'Все новости'}).click();
  await expect(page.getByText('Встречайте командные квесты')).toBeVisible();
});

test('Back from following, portfolio and empty feeds returns to all news', async ({page}) => {
  for (const scenario of ['news-following', 'news-portfolio', 'news-empty']) {
    await page.goto(`/?scenario=${scenario}&session=back-${scenario}#/news`);
    await page.getByRole('button', {name: 'Назад'}).click();
    await expect(page.getByRole('heading', {name: 'Новости', exact: true})).toBeVisible({timeout: 2000});
  }
});

test('selection row opens bot directly; confirmation Back opens subscriptions', async ({page}) => {
  await page.goto('/?scenario=news-empty&session=row#/news');
  await page.getByRole('button', {name: 'Найти ботов'}).click();
  await page.getByRole('dialog').getByRole('button', {name: /QuestBot/}).click();
  await expect(page.getByRole('heading', {name: 'Новости QuestBot'})).toBeVisible({timeout: 2000});
  await page.getByRole('button', {name: 'Подписаться', exact: true}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Подписки'})).toBeVisible();
});

test('reset from subscriptions opens all news and publication date uses design format', async ({page}) => {
  await page.goto('/?scenario=news-following&session=reset#/news');
  await page.getByRole('button', {name: /Мои подписки/}).click();
  await page.getByRole('button', {name: 'Сбросить выбор'}).click();
  await expect(page.getByRole('heading', {name: 'Новости', exact: true})).toBeVisible({timeout: 2000});
  await expect(page.getByText('Патчноут · 29 ноября, 10:30')).toBeVisible();
});

test('bot filter closes when its 180ms exit animation completes', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=news-all&session=sheet-motion#/news');
  const trigger = page.getByRole('button', {name: /Все боты/});
  await trigger.click();
  const dialog = page.getByRole('dialog');
  const row = dialog.getByRole('button', {name: /QuestBot/});
  await expect(row.locator('span[aria-hidden="true"]')).toBeVisible();
  await page.waitForTimeout(250);
  const closeEvidence = page.evaluate(() => new Promise<{duration: string; delay: number}>((resolve) => {
    const sheet = document.querySelector('dialog');
    const panel = sheet?.querySelector('h1')?.parentElement;
    if (!sheet || !panel) throw new Error('sheet missing');
    panel.addEventListener('animationstart', () => {
      const duration = getComputedStyle(panel).animationDuration;
      panel.addEventListener('animationend', () => {
        const ended = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector('dialog')) { observer.disconnect(); resolve({duration, delay: performance.now() - ended}); }
        });
        observer.observe(document.body, {childList: true, subtree: true});
      }, {once: true});
    }, {once: true});
  }));
  await page.keyboard.press('Escape');
  const evidence = await closeEvidence;
  expect(evidence.duration).toBe('0.18s');
  expect(evidence.delay).toBeLessThan(35);
  await expect(trigger).toBeFocused();
});
