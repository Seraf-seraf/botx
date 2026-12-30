import {expect, test} from '@playwright/test';

test('corrects the returned publication and retains the separate draft after reload', async ({page}) => {
  await page.goto('/?scenario=publication-returned&session=returned-ui#/owner/bots/telegram-1001/publications');
  await page.getByRole('button', {name: /Плановые работы/}).click();
  await expect(page.getByText('Уточни время работ')).toBeVisible();
  await page.getByRole('button', {name: 'Исправить публикацию'}).click();
  await page.getByLabel('Текст', {exact: true}).fill('30 ноября, UTC+6: поиск и запуск квестов недоступны.');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  await expect(page.getByRole('button', {name: /Плановые работы/})).toContainText('На проверке');
  await expect(page.getByRole('button', {name: /Новые маршруты декабря/})).toContainText('Черновик');
});

test('submits a published revision without changing the public article', async ({page}) => {
  await page.goto('/?scenario=publication-published&session=published-ui#/owner/bots/telegram-1001/publications');
  await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
  await page.getByRole('button', {name: 'Редактировать'}).click();
  await page.getByLabel('Текст', {exact: true}).fill('Новая редакция');
  await page.getByRole('button', {name: 'Проверить изменения'}).click();
  await page.getByRole('button', {name: 'Отправить изменения'}).click();
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  await expect(page.getByRole('button', {name: /Встречайте командные квесты/})).toContainText('Изменения на проверке');
  await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
  await expect(page.getByText('До проверки читатели видят прежний текст.')).toBeVisible();
  await page.getByRole('button', {name: 'Открыть текущую версию'}).click();
  await expect(page.getByText('Новая редакция')).toHaveCount(0);
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Изменения отправлены'})).toBeVisible();
});

test('discard returns to the decision for the same publication', async ({page}) => {
  for (const scenario of ['publication-returned', 'publication-published']) {
    const id = scenario === 'publication-returned' ? 'owner-quest-maintenance' : 'quest-team';
    await page.goto(`/?scenario=${scenario}&session=discard-${scenario}#/owner/bots/telegram-1001/publications/${id}/decision`);
    await page.getByRole('button', {name: scenario === 'publication-returned' ? 'Исправить публикацию' : 'Редактировать'}).click();
    await page.getByLabel('Текст', {exact: true}).fill('Несохранённое изменение');
    await page.getByRole('button', {name: 'Назад'}).click();
    await expect(page.getByRole('button', {name: 'Выйти без сохранения'})).toBeVisible();
    await page.getByRole('button', {name: 'Выйти без сохранения'}).click();
    await expect(page.getByRole('heading', {name: scenario === 'publication-returned' ? 'Нужны изменения' : 'Публикация доступна'})).toBeVisible();
    await expect(page.getByText('Несохранённое изменение')).toHaveCount(0);
  }
});

test('keeps navigation and input usable at narrow and wide widths', async ({page}) => {
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=publication-returned&session=width-${width}#/owner/bots/telegram-1001/publications/owner-quest-maintenance/decision`);
    await page.getByRole('button', {name: 'Исправить публикацию'}).click();
    await page.getByRole('button', {name: 'Технические работы'}).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await page.getByLabel('Текст', {exact: true}).fill('Проверка ввода');
    await page.getByRole('button', {name: 'Назад'}).click();
    await page.getByRole('button', {name: 'Продолжить редактирование'}).click();
    await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Проверка ввода');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test('navigation remains usable with normal motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=publication-returned&session=motion#/owner/bots/telegram-1001/publications/owner-quest-maintenance/decision');
  await page.getByRole('button', {name: 'Исправить публикацию'}).click();
  await expect(page.getByRole('heading', {name: 'Исправить публикацию'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Нужны изменения'})).toBeVisible();
});

test('uses the specified direction and duration for forward and back transitions', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=publication-published&session=motion-timing#/owner/bots/telegram-1001/publications/quest-team/decision');
  await page.getByRole('button', {name: 'Редактировать'}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'forward');
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.18s');
  await page.getByRole('button', {name: 'Редактировать'}).click();
  await page.getByLabel('Текст', {exact: true}).fill('Изменённый текст');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Закрыть редактор?'}).locator('..')).toHaveCSS('animation-duration', '0.18s');
  await page.getByRole('button', {name: 'Продолжить редактирование'}).click();
  await expect(page.getByRole('heading', {name: 'Редактировать'}).locator('..')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Выйти без сохранения'}).click();
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Редактировать'}).click();
  await expect(page.locator('main')).toHaveCSS('animation-name', 'none');
});

test('opens the published revision through the ordinary owner journey with older saved data', async ({page}) => {
  await page.goto('/#/owner/bots');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: 'Написать публикацию'}).click();
  await page.getByLabel('Заголовок').fill('Прежний черновик');
  await page.getByLabel('Текст', {exact: true}).fill('Текст черновика');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByRole('button', {name: /Прежний черновик/})).toBeVisible();
  await page.evaluate(() => {
    const account = JSON.parse(localStorage.getItem('botx.demo.v2')!);
    account.extras.publications.publications = account.extras.publications.publications.filter((item: {publicationId: string}) => item.publicationId !== 'quest-team');
    localStorage.setItem('botx.demo.v2', JSON.stringify(account));
  });
  await page.goto('/#/owner/bots');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
  await expect(page.getByRole('heading', {name: 'Публикация доступна'})).toBeVisible();
  await page.getByRole('button', {name: 'Редактировать'}).click();
  await page.getByLabel('Текст', {exact: true}).fill('Версия владельца');
  await page.getByRole('button', {name: 'Проверить изменения'}).click();
  await page.getByRole('button', {name: 'Отправить изменения'}).click();
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  await expect(page.getByRole('button', {name: /Встречайте командные квесты/})).toContainText('Изменения на проверке');
  await expect(page.getByRole('button', {name: /Прежний черновик/})).toContainText('Черновик');
  await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
  await page.getByRole('button', {name: 'Открыть текущую версию'}).click();
  await expect(page.getByText('Версия владельца')).toHaveCount(0);
});

test('serializes simultaneous ordinary writes without losing either publication', async ({page, context}) => {
  await page.goto('/#/owner/bots/telegram-1001/publications');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  const other = await context.newPage();
  await other.goto('/#/owner/bots/telegram-1001/publications/new');
  await other.getByLabel('Заголовок').fill('Параллельный черновик');
  await other.getByLabel('Текст', {exact: true}).fill('Отдельная запись');
  await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
  await page.getByRole('button', {name: 'Редактировать'}).click();
  await page.getByLabel('Текст', {exact: true}).fill('Параллельная редакция');
  await page.getByRole('button', {name: 'Проверить изменения'}).click();
  await Promise.all([
    other.getByRole('button', {name: 'Сохранить черновик'}).click(),
    page.getByRole('button', {name: 'Отправить изменения'}).click(),
  ]);
  await expect(page.getByRole('heading', {name: 'На проверке'})).toBeVisible();
  await expect(other.getByRole('button', {name: /Параллельный черновик/})).toBeVisible();
  await page.getByRole('button', {name: 'К публикациям'}).click();
  await page.reload();
  await expect(page.getByRole('button', {name: /Встречайте командные квесты/})).toContainText('Изменения на проверке');
  await expect(page.getByRole('button', {name: /Параллельный черновик/})).toBeVisible();
});

for (const format of ['container', 'records'] as const) {
  test(`keeps editor input and entire account for unknown ${format} format`, async ({page}) => {
    await page.goto('/#/owner/bots/telegram-1001/publications/new');
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.getByLabel('Заголовок').fill('Ранее сохранённый');
    await page.getByLabel('Текст', {exact: true}).fill('Старый текст');
    await page.getByRole('button', {name: 'Сохранить черновик'}).click();
    await expect(page.getByRole('button', {name: /Ранее сохранённый/})).toBeVisible();
    const before = await page.evaluate((kind) => {
      const key = 'botx.demo.v2';
      const account = JSON.parse(localStorage.getItem(key)!);
      account.revision += 1;
      if (kind === 'container') account.extras.publications = 'future';
      else account.extras.publications.records = {future: true};
      localStorage.setItem(key, JSON.stringify(account));
      return localStorage.getItem(key);
    }, format);
    await page.goto('/#/owner/bots/telegram-1001/publications/new');
    await page.getByLabel('Заголовок').fill('Ввод пользователя');
    await page.getByLabel('Текст', {exact: true}).fill('Этот текст должен остаться');
    await page.getByRole('button', {name: 'Сохранить черновик'}).click();
    await expect(page.getByRole('heading', {name: 'Не удалось сохранить'})).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBe(before);
    await page.getByRole('button', {name: 'К редактору'}).click();
    await expect(page.getByLabel('Заголовок')).toHaveValue('Ввод пользователя');
    await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Этот текст должен остаться');
  });
}

test('waits for the locked draft write before reading the saved account', async ({page}) => {
  await page.goto('/#/owner/bots');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: 'Написать публикацию'}).click();
  await page.getByLabel('Заголовок').fill('Проверка сохранения');
  await page.getByLabel('Текст', {exact: true}).fill('Текст черновика');
  await page.evaluate(async () => {
    await new Promise<void>((held) => {
      void navigator.locks.request('botx.demo.v2', async () => {
        held();
        await new Promise<void>((release) => { (window as Window & {releaseDraftLock?: () => void}).releaseDraftLock = release; });
      });
    });
  });
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByRole('button', {name: 'Сохранить черновик'})).toBeDisabled();
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBeNull();
  await page.evaluate(() => (window as typeof window & {releaseDraftLock: () => void}).releaseDraftLock());
  await expect(page.getByRole('button', {name: /Проверка сохранения/})).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('botx.demo.v2'))).not.toBeNull();
});

test('locks editor input and navigation while a draft save is pending', async ({page}) => {
  await page.goto('/#/owner/bots');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: 'Написать публикацию'}).click();
  await page.getByLabel('Заголовок').fill('Черновик под блокировкой');
  await page.getByLabel('Текст', {exact: true}).fill('Текст до сохранения');
  await page.evaluate(async () => {
    await new Promise<void>((held) => {
      void navigator.locks.request('botx.demo.v2', async () => {
        held();
        await new Promise<void>((release) => { (window as Window & {releaseDraftLock?: () => void}).releaseDraftLock = release; });
      });
    });
  });

  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByLabel('Заголовок')).toBeDisabled();
  await expect(page.getByLabel('Текст', {exact: true})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Обновление'})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Предпросмотр'})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Сохранить черновик'})).toBeDisabled();

  await page.evaluate(() => new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), {once: true});
    history.back();
  }));
  await expect(page.getByRole('heading', {name: 'Новая публикация'})).toBeVisible();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Текст до сохранения');
  await expect(page.getByLabel('Текст', {exact: true})).toBeDisabled();

  await page.evaluate(() => (window as typeof window & {releaseDraftLock: () => void}).releaseDraftLock());
  await expect(page.getByRole('button', {name: /Черновик под блокировкой/})).toBeVisible();
  await page.getByRole('button', {name: /Черновик под блокировкой/}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Текст до сохранения');
  await page.getByLabel('Текст', {exact: true}).fill('Изменение, ожидающее сохранения');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('button', {name: 'Выйти без сохранения'})).toBeVisible();
  await page.evaluate(async () => {
    await new Promise<void>((held) => {
      void navigator.locks.request('botx.demo.v2', async () => {
        held();
        await new Promise<void>((release) => { (window as Window & {releaseDraftLock?: () => void}).releaseDraftLock = release; });
      });
    });
  });

  await page.getByRole('button', {name: 'Сохранить и выйти'}).click();
  await expect(page.getByRole('button', {name: 'Сохранить и выйти'})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Продолжить писать'})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Выйти без сохранения'})).toBeDisabled();

  await page.evaluate(() => (window as typeof window & {releaseDraftLock: () => void}).releaseDraftLock());
  await expect(page.getByRole('heading', {name: 'Мои публикации'})).toBeVisible();
  await page.getByRole('button', {name: /Черновик под блокировкой/}).click();
  await expect(page.getByLabel('Текст', {exact: true})).toHaveValue('Изменение, ожидающее сохранения');
});
