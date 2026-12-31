import {expect, test} from '@playwright/test';

test.use({timezoneId: 'Europe/Moscow'});

test('transfers to the selected user and retains the receipt and audit after reload', async ({page}) => {
  await page.goto('/?scenario=admin-adjustment&session=adjust-success#/admin/users/U-104');
  await page.getByRole('button', {name: 'Корректировка баланса'}).click();
  await page.getByLabel('Сумма').fill('100');
  await page.getByLabel('Причина').fill('Исправление начисления');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText(/249\s900 BC/)).toBeVisible();
  await page.getByRole('button', {name: 'Перевести', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
  await expect(page.getByText('BX-C-104')).toBeVisible();
  await page.reload();
  await expect(page.getByText('3 380 BC')).toBeVisible();
  await expect(page.getByText('2 000 000 BC')).toBeVisible();
  await expect(page.getByText('29 ноября, 11:35')).toBeVisible();
  await page.getByRole('button', {name: 'Событие аудита'}).click();
  await expect(page.getByText('Исправление начисления')).toBeVisible();
  await page.getByRole('button', {name: 'К квитанции'}).click();
  await expect(page.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
  await page.getByRole('button', {name: 'К администрированию'}).click();
  await page.getByRole('link', {name: /Аудит/}).click();
  await page.getByRole('link', {name: /Корректировка баланса.*BX-C-104/}).click();
  await expect(page.getByText('Исправление начисления')).toBeVisible();
  await expect(page.getByText('U-104')).toBeVisible();
});

test('insufficient amount preserves input and never debits', async ({page}) => {
  await page.goto('/?scenario=admin-adjustment&session=adjust-funds#/admin/users/U-104/adjustment');
  await page.getByLabel('Сумма').fill('300000');
  await page.getByLabel('Причина').fill('Причина');
  await expect(page.getByText('Не хватает 50 000 BC')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  expect(await page.evaluate(() => sessionStorage.getItem('botx.scenario.adjust-funds'))).toBeNull();
});

test('checks unknown operation after reload without another transfer', async ({page}) => {
  await page.goto('/?scenario=admin-adjustment-unknown&session=adjust-unknown#/admin/users/U-104/adjustment');
  await page.getByLabel('Сумма').fill('100');
  await page.getByLabel('Причина').fill('Исправление начисления');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Перевести', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем корректировку'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('BX-C-104')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
  const account = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.adjust-unknown')!));
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'adjustment')).toHaveLength(1);
  expect(account.extras.wallets.balances.system).toBe(24_990_000);
  expect(account.extras.wallets.totalSupply).toBe(200_000_000);
});

test('shows a refusal if funds changed after confirmation and keeps the form', async ({page, context}) => {
  await page.goto('/#/admin/users/U-104/adjustment');
  await page.getByLabel('Сумма').fill('200000');
  await page.getByLabel('Причина').fill('Первая причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  const other = await context.newPage();
  await other.goto('/#/admin/users/U-104/adjustment');
  await other.getByLabel('Сумма').fill('100000');
  await other.getByLabel('Причина').fill('Другая операция');
  await other.getByRole('button', {name: 'Продолжить'}).click();
  await other.getByRole('button', {name: 'Перевести', exact: true}).click();
  await expect(other.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
  await page.getByRole('button', {name: 'Перевести', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Недостаточно средств'})).toBeVisible();
  await expect(page.getByText('На системном счёте не хватает 50 000 BC.')).toBeVisible();
  await page.getByRole('button', {name: 'Изменить сумму'}).click();
  await expect(page.getByLabel('Сумма')).toHaveValue('200000');
  await expect(page.getByLabel('Причина')).toHaveValue('Первая причина');
  const account = await page.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2')!));
  expect(account.operations.filter((item: {kind: string}) => item.kind === 'adjustment')).toHaveLength(1);
  await other.close();
});

test('supports narrow and wide screens, keyboard and Telegram back', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=admin-adjustment&session=adjust-visual-${width}#/admin/users/U-104/adjustment`);
    await page.getByLabel('Сумма').fill('100');
    await page.getByLabel('Причина').fill('Исправление начисления');
    await page.getByRole('button', {name: 'Продолжить'}).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', {name: 'Подтвердите перевод'})).toBeVisible();
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByLabel('Причина')).toHaveValue('Исправление начисления');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: 'Перевести', exact: true}).click();
    await expect(page.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
    await page.getByRole('button', {name: 'Событие аудита'}).click();
    const sizes = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(sizes.scroll).toBe(sizes.client);
  }
});

test('adjusts the selected owner wallet without changing the current player balance', async ({page}) => {
  await page.goto('/?scenario=admin-adjustment&session=adjust-owner#/admin/users/U-208');
  await page.getByRole('button', {name: 'Корректировка баланса'}).click();
  await expect(page.getByLabel('Получатель')).toHaveValue('Алексей Морозов');
  await expect(page.getByText('0 BC', {exact: true})).toBeVisible();
  await page.getByLabel('Сумма').fill('100');
  await page.getByLabel('Причина').fill('Корректировка Алексею');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText(/Алексей Морозов: 100 BC/)).toBeVisible();
  await page.getByRole('button', {name: 'Перевести', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
  await expect(page.getByText('Получатель: Алексей Морозов.')).toBeVisible();
  await page.reload();
  await page.getByRole('button', {name: 'Событие аудита'}).click();
  await expect(page.getByRole('heading', {name: 'Событие корректировки'})).toBeVisible();
  await expect(page.getByText('Алексей Морозов', {exact: true})).toBeVisible();
  await expect(page.getByText('Корректировка Алексею')).toBeVisible();
  const account = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.adjust-owner')!));
  expect(account.balance).toBe(328_000);
  expect(account.extras.wallets.balances['U-208']).toBe(10_000);
  expect(account.operations.find((operation: {kind: string}) => operation.kind === 'adjustment').destinationWalletId).toBe('U-208');
  await page.goto('/?scenario=admin-adjustment&session=adjust-owner#/admin/users/U-208');
  await expect(page.getByText('100 BC')).toBeVisible();
});

test('reports inconsistent audit after reload without overwriting the account', async ({page}) => {
  await page.goto('/?scenario=admin-adjustment&session=adjust-damaged#/admin/users/U-104/adjustment');
  await page.getByLabel('Сумма').fill('100');
  await page.getByLabel('Причина').fill('Исправление начисления');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Перевести', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Корректировка выполнена'})).toBeVisible();
  const operationUrl = page.url();
  const corrupted = await page.evaluate(() => {
    const key = 'botx.scenario.adjust-damaged';
    const account = JSON.parse(sessionStorage.getItem(key)!);
    account.extras.admin.auditEvents.find((event: {id: string}) => event.id === 'BX-C-104').subject = 'U-208';
    const raw = JSON.stringify(account);
    sessionStorage.setItem(key, raw);
    return raw;
  });
  await page.goto('/?scenario=admin-adjustment&session=adjust-damaged#/admin/audit/BX-C-104');
  await page.reload();
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить историю аудита');
  await expect(page.getByText('U-208')).toHaveCount(0);
  await page.goto('/?scenario=admin-adjustment&session=adjust-damaged#/admin/audit');
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить историю аудита');
  await page.goto(operationUrl);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Операция недоступна'})).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить операцию.');
  expect(await page.evaluate(() => sessionStorage.getItem('botx.scenario.adjust-damaged'))).toBe(corrupted);
});
