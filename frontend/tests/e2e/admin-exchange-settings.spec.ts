import {expect, test} from '@playwright/test';

test('saves a global trade limit through settings and restores it after reload', async ({page}) => {
  await page.goto('/?session=global-limit-flow#/admin');
  await page.getByRole('link', {name: /Настройки биржи/}).click();
  await page.getByRole('link', {name: /Торговые ограничения/}).click();
  await page.getByLabel('Максимум одной сделки').fill('10000');
  await page.getByLabel('Причина').fill('Обновление лимита сделок');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Изменить лимит'})).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: 'Лимит сохранён'})).toBeVisible();
  await page.getByRole('button', {name: 'К настройкам'}).click();
  await page.reload();
  await expect(page.getByRole('link', {name: /10 000 BC/})).toBeVisible();
  await page.getByRole('link', {name: /Торговые ограничения/}).click();
  await expect(page.getByLabel('Максимум одной сделки')).toHaveValue('10000');
});

test('creates the initial reserve and restores it after reload', async ({page}) => {
  await page.goto('/?scenario=admin-reserve-unconfigured&session=reserve-flow#/admin/settings/reserve');
  await page.getByLabel('Сумма').fill('250000');
  await page.getByLabel('Причина').fill('Первоначальный резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Создать резерв'}).click();
  await expect(page.getByRole('heading', {name: 'Резерв создан'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('250 000 BC', {exact: true}).first()).toBeVisible();
});

test('reconciles an unknown reserve operation after reload', async ({page}) => {
  await page.goto('/?scenario=admin-reserve-unknown&session=reserve-unknown-flow#/admin/settings/reserve');
  await page.getByLabel('Сумма').fill('250000');
  await page.getByLabel('Причина').fill('Первоначальный резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Создать резерв'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем резерв'})).toBeVisible();
  await page.reload();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Резерв создан'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('250 000 BC', {exact: true}).first()).toBeVisible();
});

test('shows a rejected reserve operation without changing the account', async ({page}) => {
  await page.goto('/?scenario=admin-reserve-error&session=reserve-error-flow#/admin/settings/reserve');
  await page.getByLabel('Сумма').fill('250000');
  await page.getByLabel('Причина').fill('Первоначальный резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Создать резерв'}).click();
  await expect(page.getByRole('heading', {name: 'Резерв не создан'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('Не настроен', {exact: true})).toBeVisible();
});


test('shows the configured reserve and a shortage based on the initial grant', async ({page}) => {
  await page.goto('/?scenario=admin-reserve-low&session=reserve-low-flow#/admin/settings/reserve');
  await expect(page.getByRole('heading', {name: '3 000 BC'})).toBeVisible();
  await expect(page.getByRole('status')).toContainText('47 000 BC');
  await expect(page.getByRole('link', {name: /Пополнить резерв/})).toBeVisible();
  await expect(page.getByRole('link', {name: /Корректировка/})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: '3 000 BC'})).toBeVisible();
});


test('requires a refresh when another administrator changes the global limit', async ({page}) => {
  const key = 'botx.scenario.global-limit-conflict';
  await page.goto('/?scenario=admin-global-limit-conflict&session=global-limit-conflict#/admin/settings/limits');
  await expect(page.getByLabel('Максимум одной сделки')).toHaveValue('5000');
  await page.getByLabel('Максимум одной сделки').fill('6000');
  await page.getByLabel('Причина').fill('Первое изменение');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await page.getByRole('button', {name: 'К настройкам'}).click();
  await page.getByRole('link', {name: /Торговые ограничения/}).click();
  await page.getByLabel('Максимум одной сделки').fill('10000');
  await page.getByLabel('Причина').fill('Обновление ограничений');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate((storageKey) => {
    const stored = JSON.parse(sessionStorage.getItem(storageKey)!);
    stored.revision += 1;
    stored.extras.admin.globalTradeLimit = {amountMinor: 750_000, revision: 3};
    sessionStorage.setItem(storageKey, JSON.stringify(stored));
  }, key);
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: 'Данные изменились'})).toBeVisible();
  await page.getByRole('button', {name: 'Обновить'}).click();
  await expect(page.getByLabel('Максимум одной сделки')).toHaveValue('7500');
});

test('returns to exchange settings from existing settings pages', async ({page}) => {
  await page.goto('/?scenario=admin-exchange-settings&session=settings-back#/admin/settings');
  for (const name of ['Стартовый баланс', 'Комиссии', 'Источники и лимиты', 'История изменений']) {
    await page.getByRole('link', {name: new RegExp(name)}).click();
    await page.getByRole('banner').getByRole('button', {name: 'Назад'}).click();
    await expect(page.getByRole('heading', {name: 'Настройки биржи'})).toBeVisible();
  }
});

test('supports keyboard and Back on narrow and wide layouts', async ({page}) => {
  for (const width of [320, 768]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=admin-reserve-unconfigured&session=responsive-reserve-${width}#/admin/settings/reserve`);
    await page.getByLabel('Сумма').fill('250000');
    await page.getByLabel('Причина').fill('Подготовка');
    await page.getByRole('button', {name: 'Продолжить'}).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', {name: 'Создать резерв'})).toBeVisible();
    await page.getByRole('banner').getByRole('button', {name: 'Назад'}).click();
    await expect(page.getByLabel('Сумма')).toHaveValue('250000');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

test('returns to the reserve from its existing action pages', async ({page}) => {
  await page.goto('/?scenario=admin-exchange-settings&session=reserve-back#/admin/settings/reserve');
  for (const name of ['Пополнить резерв', 'Корректировка', 'История резерва']) {
    await page.getByRole('link', {name: new RegExp(name)}).click();
    await page.getByRole('banner').getByRole('button', {name: 'Назад'}).click();
    await expect(page.getByRole('heading', {name: 'Системный резерв'})).toBeVisible();
  }
});

test('shows the current and requested limit when saving fails', async ({page}) => {
  await page.goto('/?scenario=admin-global-limit-conflict&session=global-limit-error#/admin/settings/limits');
  await page.getByLabel('Максимум одной сделки').fill('10000');
  await page.getByLabel('Причина').fill('Изменение лимита');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('quota'); }; });
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось сохранить'})).toBeVisible();
  await expect(page.getByText('5 000 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('10 000 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить настройки'}).click();
  await expect(page.getByLabel('Максимум одной сделки')).toHaveValue('5000');
});

test('shows the existing wallet without inventing its initial reserve', async ({page}) => {
  await page.goto('/#/admin/settings/reserve');
  await expect(page.getByRole('heading', {name: '250 000 BC'})).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Начальный резерв неизвестен');
  await expect(page.getByRole('link', {name: /Пополнить резерв/})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Создать резерв'})).toHaveCount(0);
});
