import {expect, test} from '@playwright/test';

test('validates and issues BC once, with audit and reload', async ({page}) => {
  await page.goto('/?scenario=admin-mint&session=mint-success#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('0');
  await page.getByLabel('Причина').fill('');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText('Сумма должна быть больше нуля')).toBeVisible();
  await expect(page.getByText('Укажи причину выпуска')).toBeVisible();
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Пополнение системного резерва');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText('Системный кошелёк: 260 000 BC. В обращении: 2 010 000 BC.')).toBeVisible();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
  await expect(page.getByText('BX-E-501')).toBeVisible();
  await page.reload();
  await expect(page.getByText('BX-E-501')).toBeVisible();
  await page.getByRole('button', {name: 'Событие аудита'}).click();
  await expect(page.getByText('2 010 000 BC')).toBeVisible();
});

test('cancels confirmation, preserves input and restores unknown operation by its original id', async ({page}) => {
  await page.goto('/?scenario=admin-mint-unknown&session=mint-unknown#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Отменить'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем выпуск BC'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('BX-E-501')).toBeVisible();
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('link', {name: /Экономика/}).click();
  await page.getByRole('link', {name: /Выпустить BC/}).click();
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Повтор');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByText('Сначала проверьте результат предыдущей операции.')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем выпуск BC'})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
  const account = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.mint-unknown')!));
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'emission')).toHaveLength(1);
  expect(account.extras.wallets.totalSupply).toBe(201_000_000);
  expect(account.extras.wallets.balances.system).toBe(26_000_000);
});

test('refuses without credit and retains the entered values', async ({page}) => {
  await page.goto('/?scenario=admin-mint-rejected&session=mint-rejected#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия не выполнена'})).toBeVisible();
  await page.getByRole('button', {name: 'Вернуться к форме'}).click();
  await expect(page.getByLabel('Причина')).toHaveValue('Резерв');
  await expect(page.getByText('250 000 BC')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('botx.scenario.mint-rejected'))).toBeNull();
});

test('navigates from the ordinary economy and preserves old audit', async ({page}) => {
  await page.goto('/#/admin/economy');
  await page.getByRole('link', {name: /Выпустить BC/}).click();
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('link', {name: /Аудит/}).click();
  await page.getByRole('link', {name: /BX-E-500/}).click();
  await expect(page.getByText('250 000 BC')).toBeVisible();
});

test('supports narrow and wide screens, keyboard and Telegram back', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=admin-mint&session=mint-visual-${width}#/admin/economy/mint`);
    await page.getByLabel('Сумма').fill('0');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByLabel('Сумма').fill('10000');
    await page.getByLabel('Причина').fill('Пополнение системного резерва');
    await page.getByRole('button', {name: 'Продолжить'}).focus();
    await page.keyboard.press('Enter');
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByLabel('Причина')).toHaveValue('Пополнение системного резерва');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: 'Выпустить BC'}).click();
    await expect(page.getByRole('heading', {name: 'Выпускаем BC'})).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
    await page.getByRole('button', {name: 'Событие аудита'}).click();
    const sizes = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(sizes.scroll).toBe(sizes.client);
    await page.goto(`/?scenario=admin-mint-unknown&session=mint-visual-unknown-${width}#/admin/economy/mint`);
    await page.getByLabel('Сумма').fill('10000');
    await page.getByLabel('Причина').fill('Резерв');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: 'Выпустить BC'}).click();
    await expect(page.getByRole('heading', {name: 'Проверяем выпуск BC'})).toBeVisible();
    await page.goto(`/?scenario=admin-mint-rejected&session=mint-visual-reject-${width}#/admin/economy/mint`);
    await page.getByLabel('Сумма').fill('10000');
    await page.getByLabel('Причина').fill('Резерв');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: 'Выпустить BC'}).click();
    await expect(page.getByRole('heading', {name: 'Эмиссия не выполнена'})).toBeVisible();
  }
});

test('leaving after a recorded submission retains exactly one operation', async ({page}) => {
  await page.goto('/?scenario=admin-mint&session=mint-abandon#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Выпускаем BC'})).toBeVisible();
  await page.evaluate(() => { window.location.hash = '#/admin/economy'; });
  await page.waitForTimeout(500);
  const account = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.mint-abandon')!));
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'emission')).toHaveLength(1);
  await expect(page.getByText('2 010 000 BC')).toBeVisible();
});

test('shows a stored operation number while processing with a blue busy button', async ({page}) => {
  await page.goto('/?scenario=admin-mint&session=mint-processing#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  const button = page.getByRole('button', {name: 'Выпускаем…'});
  await expect(button).toHaveCSS('background-color', 'rgb(94, 144, 255)');
  await expect(page.getByText(/Системный кошелёк · BX-E-501/)).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.mint-processing')!));
  expect(saved.extras.admin.mintRecords[0].result.receipt.number).toBe('BX-E-501');
});

test('uses the matching audit return direction', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-mint&session=mint-motion#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await page.getByRole('button', {name: 'Событие аудита'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.18s');
  await page.getByRole('button', {name: 'Событие аудита'}).click();
  await page.getByRole('button', {name: 'К квитанции'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.22s');
});

test('reports damaged records on direct receipt without rewriting the account', async ({page}) => {
  const key = 'botx.scenario.mint-corrupt';
  await page.goto('/?scenario=admin-mint&session=mint-corrupt#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
  const raw = await page.evaluate((key) => { const data = JSON.parse(sessionStorage.getItem(key)!); data.extras.admin.mintRecords = [null]; const saved = JSON.stringify(data); sessionStorage.setItem(key, saved); return saved; }, key);
  await page.reload();
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить операцию.');
  expect(await page.evaluate((key) => sessionStorage.getItem(key), key)).toBe(raw);
});

test('routes a fee-bearing unknown transfer to its own status check', async ({page}) => {
  const session = 'mint-transfer-blocker';
  await page.goto(`/?scenario=admin-mint&session=${session}#/transfers/new`);
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести/}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await page.goto(`/?scenario=transfer-unknown&session=${session}#/transfers/new`);
  await page.getByLabel('Username или ID').fill('maria');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести/}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  const transferUrl = page.url();
  await page.goto(`/?scenario=admin-mint&session=${session}#/admin/economy/mint`);
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  expect(new URL(page.url()).hash).toBe(new URL(transferUrl).hash);
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  const account = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)!), `botx.scenario.${session}`);
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'transfer')).toHaveLength(2);
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'emission')).toHaveLength(0);
});

test('reports damaged emission ledger on receipt reload without replacing stored data', async ({page}) => {
  const key = 'botx.scenario.mint-corrupt-ledger';
  await page.goto('/?scenario=admin-mint&session=mint-corrupt-ledger#/admin/economy/mint');
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
  const raw = await page.evaluate((key) => {
    const account = JSON.parse(sessionStorage.getItem(key)!);
    account.operations.find((item: {kind: string}) => item.kind === 'emission').amountMinor += 1;
    const saved = JSON.stringify(account);
    sessionStorage.setItem(key, saved);
    return saved;
  }, key);
  await page.reload();
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить операцию.');
  await expect(page.getByText('BX-E-501')).toHaveCount(0);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), key)).toBe(raw);
});

test('recovers a temporary account read failure without losing mint input or issuing twice', async ({page}) => {
  const session = 'mint-read-retry';
  const key = `botx.scenario.${session}`;
  await page.goto(`/?scenario=admin-mint&session=${session}#/transfers/new`);
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести/}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await page.goto(`/?scenario=admin-mint&session=${session}#/admin/economy/mint`);
  const raw = await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key);
  expect(raw).not.toBeNull();
  await page.getByLabel('Сумма').fill('10000');
  await page.getByLabel('Причина').fill('Резерв после сбоя');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate((storageKey) => {
    const original = Storage.prototype.getItem;
    (window as unknown as {restoreStorage: () => void}).restoreStorage = () => { Storage.prototype.getItem = original; };
    Storage.prototype.getItem = function (requestedKey) {
      if (requestedKey === storageKey) throw new Error('temporary read failure');
      return original.call(this, requestedKey);
    };
  }, key);
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось загрузить данные экономики');
  await expect(page.getByLabel('Сумма')).toHaveValue('10000', {timeout: 3000});
  await expect(page.getByLabel('Причина')).toHaveValue('Резерв после сбоя');
  await page.getByRole('button', {name: 'Повторить загрузку'}).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось загрузить данные экономики');
  await page.evaluate(() => (window as unknown as {restoreStorage: () => void}).restoreStorage());
  expect(await page.evaluate((storageKey) => sessionStorage.getItem(storageKey), key)).toBe(raw);
  await page.getByRole('button', {name: 'Повторить загрузку'}).click();
  await expect(page.getByLabel('Сумма')).toHaveValue('10000');
  await expect(page.getByLabel('Причина')).toHaveValue('Резерв после сбоя');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выпустить BC'}).click();
  await expect(page.getByRole('heading', {name: 'Эмиссия выполнена'})).toBeVisible();
  const account = await page.evaluate((storageKey) => JSON.parse(sessionStorage.getItem(storageKey)!), key);
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'emission')).toHaveLength(1);
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'transfer')).toHaveLength(1);
});
