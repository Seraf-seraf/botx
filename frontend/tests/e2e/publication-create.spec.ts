import {expect, test} from '@playwright/test';

test('edits, previews, saves and submits a publication without publishing it', async ({page}) => {
  await page.goto('/?scenario=publication-new&session=publication-flow#/owner/bots/telegram-1001');
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: 'Написать публикацию'}).click();
  await page.getByLabel('Заголовок').fill('Новые маршруты декабря');
  await page.getByLabel('Текст', {exact: true}).fill('Авторский текст');
  await page.getByLabel('Версия').fill('2.5');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await expect(page.getByText('Авторский текст')).toBeVisible();
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  await expect(page.getByRole('heading', {name: 'На проверке'})).toBeVisible();
  await expect(page.getByText('Отправлена', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  await expect(page.getByRole('button', {name: /Новые маршруты декабря/}).filter({hasText: 'На проверке'})).toBeVisible();
  await page.goto('/?scenario=publication-new&session=publication-flow#/news');
  await expect(page.getByText('Новые маршруты декабря')).toHaveCount(0);
});

test('preserves saved text on discard and restores changes after an error', async ({page}) => {
  await page.goto('/?scenario=publication-save-error&session=publication-save#/owner/bots/telegram-1001/publications/owner-quest-december/edit');
  await page.getByLabel('Текст', {exact: true}).fill('Сохранённый текст');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось сохранить'})).toBeVisible();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await page.reload();
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Сохранённый текст');
  await page.getByLabel('Текст', {exact: true}).fill('Несохранённое изменение');
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Выйти без сохранения'}).click();
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Сохранённый текст');
});

test('retains entered text when publication rights are lost', async ({page}) => {
  await page.goto('/?scenario=publication-no-rights&session=publication-denied#/owner/bots/telegram-1001/publications/owner-quest-december/edit');
  await page.getByLabel('Текст', {exact: true}).fill('Текст при потере прав');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  await expect(page.getByText('Нет права публикации')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Текст при потере прав');
});

test('supports category selection, Escape, Telegram Back and responsive widths', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{handlers:[],show(){}, hide(){}, onClick(fn){this.handlers.push(fn);window.backClick=()=>this.handlers[this.handlers.length-1]?.()}, offClick(fn){this.handlers=this.handlers.filter(x=>x!==fn)}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=publication-new&session=publication-${width}#/owner/bots/telegram-1001/publications/new`);
    await page.getByRole('button', {name: 'Обновление'}).click();
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
    await expect(page.getByRole('heading', {name: 'Новая публикация'})).toBeVisible();
    await page.getByRole('button', {name: 'Обновление'}).click();
    await page.getByRole('button', {name: /Патчноут/}).click();
    await page.getByLabel('Заголовок').fill('Проверка');
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByText('Есть изменения')).toBeVisible();
    await page.getByRole('button', {name: 'Продолжить писать'}).click();
    await expect(page.getByLabel('Заголовок')).toHaveValue('Проверка');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test('reports unsaved text after storage failure and keeps it in the editor', async ({page}) => {
  await page.goto('/?scenario=publication-save-error&session=submit-error#/owner/bots/telegram-1001/publications/owner-quest-december/edit');
  await page.getByLabel('Текст', {exact: true}).fill('Текст, ещё не сохранённый');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  await expect(page.getByText('Текст не сохранён')).toBeVisible();
  await page.getByRole('button', {name: 'К редактору'}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Текст, ещё не сохранённый');
});

test('keeps unsaved preview input with browser and application Back', async ({page}) => {
  await page.goto('/?scenario=publication-new&session=browser-back#/owner/bots/telegram-1001/publications/owner-quest-december/edit');
  await page.getByLabel('Текст', {exact: true}).fill('Текст в предпросмотре');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.goBack();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Текст в предпросмотре');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Текст в предпросмотре');
});

test('Escape closes category and denied exit keeps text for returning', async ({page}) => {
  await page.goto('/?scenario=publication-no-rights&session=escape-denied#/owner/bots/telegram-1001/publications/owner-quest-december/edit');
  await page.getByRole('button', {name: 'Патчноут'}).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', {name: 'Новая публикация'})).toBeVisible();
  await page.getByLabel('Текст', {exact: true}).fill('Сохранить при отказе');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  expect(await page.evaluate(() => JSON.stringify(window.sessionStorage))).not.toContain('Сохранить при отказе');
  await expect(page.locator('main').getByRole('button')).toHaveCount(1);
  await expect(page.getByText('Текст остался в редакторе')).toHaveCSS('text-align', 'left');
  await page.getByRole('button', {name: 'К своим ботам'}).click();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Сохранить при отказе');
});

test('keeps an in-flight submission visible through browser Back and creates one record', async ({page}) => {
  await page.goto('/#/owner/bots/telegram-1001/publications/new');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByLabel('Заголовок').fill('Публикация при блокировке');
  await page.getByLabel('Текст', {exact: true}).fill('Текст для проверки');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.evaluate(async () => {
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    void navigator.locks.request('botx.demo.v2', async () => {
      await new Promise<void>((resolve) => { (window as unknown as {releasePublicationLock: () => void}).releasePublicationLock = resolve; acquired(); });
    });
    await ready;
  });
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  await expect(page.getByRole('heading', {name: 'Отправляем публикацию'})).toBeVisible();
  await page.evaluate(() => new Promise<void>((resolve) => { window.addEventListener('popstate', () => resolve(), {once: true}); history.back(); }));
  await expect(page.getByRole('heading', {name: 'Отправляем публикацию'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Отправляем…'})).toBeDisabled();
  await page.evaluate(() => (window as unknown as {releasePublicationLock: () => void}).releasePublicationLock());
  await expect(page.getByRole('heading', {name: 'На проверке'})).toBeVisible();
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  const row = page.getByRole('button', {name: /Публикация при блокировке/});
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(page.getByRole('heading', {name: 'На проверке'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Отправить на проверку'})).toHaveCount(0);
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  await expect(page.getByRole('button', {name: /Публикация при блокировке/})).toHaveCount(1);
});
