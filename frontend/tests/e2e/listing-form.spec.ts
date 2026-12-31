import {expect, test} from '@playwright/test';

test('saves, reopens and reloads a draft without losing the fields', async ({page}) => {
  await page.goto('/?scenario=listing-draft-empty&session=save-flow#/owner/bots');
  await page.getByRole('button', {name: 'Добавить бота'}).click();
  await page.getByLabel('Telegram username').fill('@study_helper_bot');
  await page.getByLabel('Название', {exact: true}).fill('StudyBot');
  await page.getByLabel('Описание').fill('Помогает учиться');
  await page.getByLabel('Категория').selectOption('Образование');
  await page.getByLabel('Ссылка', {exact: false}).fill('t.me/study_helper_bot');
  await page.getByLabel('Контакт для связи').fill('@alexey');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByRole('heading', {name: 'Черновик сохранён'})).toBeVisible();
  await page.getByRole('button', {name: 'К моим ботам'}).click();
  await page.getByRole('link', {name: /StudyBot/}).click();
  const url = page.url();
  await page.reload();
  expect(page.url()).toBe(url);
  await expect(page.getByLabel('Описание')).toHaveValue('Помогает учиться');
  await expect(page.getByLabel('Контакт для связи')).toHaveValue('@alexey');
});

test('field errors clear independently while an incomplete draft can be saved', async ({page}) => {
  await page.goto('/?scenario=listing-draft-invalid&session=validation#/owner/applications/new');
  await expect(page.getByText('Укажи username без пробелов')).toBeVisible();
  await page.getByLabel('Telegram username').fill('@табакошка');
  await page.getByLabel('Telegram username').blur();
  await expect(page.getByText('Только латинские буквы, цифры и _')).toBeVisible();
  await expect(page.getByText('Укажи username без пробелов')).toHaveCount(0);
  await expect(page.getByText('Расскажи, что умеет бот.')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await page.getByLabel('Telegram username').fill('@someone_bot');
  await expect(page.getByText('Только латинские буквы, цифры и _')).toHaveCount(0);
  await expect(page.getByText('Расскажи, что умеет бот.')).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByRole('heading', {name: 'Черновик сохранён'})).toBeVisible();
});

test('reports a duplicate and returns to the entered values', async ({page}) => {
  await page.goto('/?scenario=listing-duplicate&session=duplicate#/owner/applications/new');
  await page.getByLabel('Telegram username').fill('@quest_new_bot');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByText('6812345678')).toBeVisible();
  await page.getByRole('button', {name: 'Вернуться к заявке'}).click();
  await expect(page.getByLabel('Telegram username')).toHaveValue('@quest_new_bot');
});

test('retains input on save failure and discards unsaved edits', async ({page}) => {
  await page.goto('/?scenario=listing-draft-save-error&session=error-flow#/owner/applications/new');
  await page.getByLabel('Описание').fill('Первоначальное описание');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось сохранить'})).toBeVisible();
  await page.getByRole('button', {name: 'Вернуться к заявке'}).click();
  await expect(page.getByLabel('Описание')).toHaveValue('Первоначальное описание');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await page.getByRole('button', {name: 'Продолжить заполнение'}).click();
  await page.getByLabel('Описание').fill('Несохранённое изменение');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.getByRole('button', {name: 'Выйти без сохранения'}).click();
  await page.getByRole('link', {name: /StudyBot/}).click();
  await expect(page.getByLabel('Описание')).toHaveValue('Первоначальное описание');
});

test('supports responsive layout and back with reduced motion', async ({page}) => {
  await page.setViewportSize({width: 320, height: 844});
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=listing-draft-empty&session=responsive#/owner/applications/new');
  await page.getByLabel('Название', {exact: true}).fill('Новый бот');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await expect(page.getByLabel('Название', {exact: true})).toHaveValue('Новый бот');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.setViewportSize({width: 1440, height: 844});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('saves an empty draft and uses Telegram Back without losing edits', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=listing-draft-empty&session=empty-back#/owner/applications/new');
  await page.getByRole('button', {name: 'Сохранить черновик'}).click();
  await page.getByRole('button', {name: 'К моим ботам'}).click();
  await page.getByRole('link', {name: /Новый бот/}).click();
  await page.getByLabel('Название', {exact: true}).fill('Работа');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await expect(page.getByLabel('Название', {exact: true})).toHaveValue('Работа');
});

for (const fail of [false, true]) {
  test(`waits for the account lock without losing input${fail ? ' when saving fails' : ''}`, async ({page}) => {
    await page.goto('/#/owner/applications/new');
    await page.evaluate(async () => {
      let acquired!: () => void;
      const ready = new Promise<void>((resolve) => { acquired = resolve; });
      void navigator.locks.request('botx.demo.v2', async () => {
        acquired();
        await new Promise<void>((resolve) => { (window as unknown as {releaseAccount: () => void}).releaseAccount = resolve; });
      });
      await ready;
    });
    await page.getByLabel('Название', {exact: true}).fill('Ожидающая запись');
    await page.getByRole('button', {name: 'Сохранить черновик'}).click();
    await expect(page.getByLabel('Название', {exact: true})).toBeDisabled();
    await expect(page.getByRole('button', {name: 'Назад'})).toBeDisabled();
    await expect(page.getByRole('heading', {name: 'Добавить бота'})).toBeVisible();
    if (fail) await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      (window as unknown as {restoreStorage: () => void}).restoreStorage = () => { Storage.prototype.setItem = original; };
      Storage.prototype.setItem = function(): void { throw new Error('storage unavailable'); };
    });
    await page.evaluate(() => (window as unknown as {releaseAccount: () => void}).releaseAccount());
    if (fail) {
      await expect(page.getByRole('heading', {name: 'Не удалось сохранить'})).toBeVisible();
      await page.evaluate(() => (window as unknown as {restoreStorage: () => void}).restoreStorage());
      await page.getByRole('button', {name: 'Вернуться к заявке'}).click();
      await expect(page.getByLabel('Название', {exact: true})).toHaveValue('Ожидающая запись');
      await expect(page.getByLabel('Название', {exact: true})).toBeEnabled();
    } else await expect(page.getByRole('heading', {name: 'Черновик сохранён'})).toBeVisible();
  });
}

test('keeps the unsaved confirmation open while save and exit waits for the lock', async ({page}) => {
  await page.goto('/#/owner/applications/new');
  await page.getByLabel('Название', {exact: true}).fill('Заявка');
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.evaluate(async () => {
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    void navigator.locks.request('botx.demo.v2', async () => {
      acquired();
      await new Promise<void>((resolve) => { (window as unknown as {releaseAccount: () => void}).releaseAccount = resolve; });
    });
    await ready;
  });
  await page.getByRole('button', {name: 'Сохранить и выйти'}).click();
  await expect(page.getByRole('button', {name: 'Выйти без сохранения'})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Продолжить', exact: true})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Назад'})).toBeDisabled();
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.evaluate(() => (window as unknown as {releaseAccount: () => void}).releaseAccount());
  await expect(page.getByRole('heading', {name: 'Черновик сохранён'})).toBeVisible();
});

test('uses the description typography and padding in all form states', async ({page}) => {
  for (const scenario of ['listing-draft-empty', 'listing-draft-filled', 'listing-draft-invalid']) {
    await page.goto(`/?scenario=${scenario}&session=description-${scenario}#/owner/applications/new`);
    const description = page.getByLabel('Описание');
    const metrics = await description.evaluate((element) => {
      const label = element.parentElement?.querySelector('span');
      const labelStyle = label && getComputedStyle(label);
      const fieldStyle = getComputedStyle(element);
      return {color: labelStyle?.color, weight: labelStyle?.fontWeight, size: labelStyle?.fontSize, padding: fieldStyle.padding};
    });
    expect(metrics).toEqual({color: 'rgb(143, 156, 178)', weight: '400', size: '13px', padding: '16px'});
  }
});

for (const fail of [false, true]) {
  test(`blocks browser Back during a pending draft save${fail ? ' and preserves the error' : ''}`, async ({page}) => {
    await page.goto('/#/owner/bots');
    await page.getByRole('button', {name: 'Добавить бота'}).click();
    await page.getByLabel('Название', {exact: true}).fill('Не потерять');
    await page.evaluate(async () => {
      let acquired!: () => void;
      const ready = new Promise<void>((resolve) => { acquired = resolve; });
      void navigator.locks.request('botx.demo.v2', async () => {
        acquired();
        await new Promise<void>((resolve) => { (window as unknown as {releaseAccount: () => void}).releaseAccount = resolve; });
      });
      await ready;
    });
    await page.getByRole('button', {name: 'Сохранить черновик'}).click();
    await expect(page.getByLabel('Название', {exact: true})).toBeDisabled();
    await page.goBack();
    await expect(page.getByLabel('Название', {exact: true})).toHaveValue('Не потерять');
    if (fail) await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      (window as unknown as {restoreStorage: () => void}).restoreStorage = () => { Storage.prototype.setItem = original; };
      Storage.prototype.setItem = function(): void { throw new Error('storage unavailable'); };
    });
    await page.evaluate(() => (window as unknown as {releaseAccount: () => void}).releaseAccount());
    if (fail) {
      await expect(page.getByRole('heading', {name: 'Не удалось сохранить'})).toBeVisible();
      await page.evaluate(() => (window as unknown as {restoreStorage: () => void}).restoreStorage());
      await page.getByRole('button', {name: 'Вернуться к заявке'}).click();
      await expect(page.getByLabel('Название', {exact: true})).toHaveValue('Не потерять');
      await page.getByRole('button', {name: 'Сохранить черновик'}).click();
      await expect(page.getByRole('heading', {name: 'Черновик сохранён'})).toBeVisible();
    } else await expect(page.getByRole('heading', {name: 'Черновик сохранён'})).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  });
}

test('browser Back asks before leaving unsaved input and allows continuing or discarding', async ({page}) => {
  await page.setViewportSize({width: 320, height: 568});
  await page.goto('/?scenario=owner-empty&session=browser-unsaved#/profile');
  await page.getByRole('link', {name: 'Мои боты'}).press('Enter');
  await page.getByRole('button', {name: 'Подать заявку'}).press('Enter');
  await page.getByLabel('Название', {exact: true}).fill('Несохранённое имя');
  await expect(page.getByRole('heading', {name: 'Добавить бота'})).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await expect(page.getByLabel('Название', {exact: true})).toHaveValue('Несохранённое имя');
  await page.goBack();
  await expect(page.getByRole('heading', {name: 'Сохранить изменения?'})).toBeVisible();
  await page.getByRole('button', {name: 'Выйти без сохранения'}).click();
  await expect(page.getByRole('heading', {name: 'Мои боты'})).toBeVisible();
  await expect(page.getByText('Несохранённое имя')).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('heading', {name: 'Профиль'})).toBeVisible();
});
