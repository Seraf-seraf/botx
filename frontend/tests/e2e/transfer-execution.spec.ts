import {expect, test} from '@playwright/test';

async function enter(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await page.getByLabel('Сообщение · необязательно').fill('за совместный квест');
  await page.getByRole('button', {name: 'Продолжить'}).click();
}

test('confirms once and shows the receipt', async ({page}) => {
  await page.goto('/?scenario=transfer-success&session=execution-success#/transfers/new');
  await enter(page);
  await expect(page.getByRole('heading', {name: 'Подтверди перевод'})).toBeVisible();
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).dblclick();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await expect(page.getByText('3 028,75 BC')).toBeVisible();
  await expect(page.getByText('Отправитель', {exact: true})).toBeVisible();
  await expect(page.getByText('Получатель', {exact: true})).toBeVisible();
});

test('requires renewed consent for changed terms', async ({page}) => {
  await page.goto('/?scenario=transfer-fee-changed&session=execution-fee#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Комиссия изменилась'})).toBeVisible();
  await expect(page.getByText('252,50 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить перевод'}).click();
  await expect(page.getByText('Новые условия')).toBeVisible();
  await page.getByRole('button', {name: 'Перевести 252,50 BC'}).click();
  await expect(page.getByText('BX-T-1049')).toBeVisible();
  await expect(page.getByText('3 027,50 BC')).toBeVisible();
  await expect(page.getByText('Отправитель', {exact: true})).toHaveCount(0);
  await expect(page.getByText('Получатель', {exact: true})).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Отправитель', {exact: true})).toHaveCount(0);
});

test('unknown survives reload until explicit check', async ({page}) => {
  await page.goto('/?scenario=transfer-unknown&session=execution-unknown#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  const resultUrl = page.url();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await expect(page).toHaveURL(resultUrl);
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
});

test('known rejection preserves input for correction', async ({page}) => {
  await page.goto('/?scenario=transfer-rejected&session=execution-rejected#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод не выполнен'})).toBeVisible();
  await expect(page.getByText('0 BC').first()).toBeVisible();
  await page.getByRole('button', {name: 'Изменить перевод'}).click();
  await expect(page.getByLabel('Получатель получит')).toHaveValue('250');
  await expect(page.getByLabel('Сообщение · необязательно')).toHaveValue('за совместный квест');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
});

test('pending blocks header and browser back while the result is being obtained', async ({page}) => {
  await page.goto('/?scenario=transfer-success&session=execution-pending#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Отправляем перевод'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Назад'})).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
});

test('back from renewed confirmation and changed terms retains the new quote and form', async ({page}) => {
  await page.goto('/?scenario=transfer-fee-changed&session=execution-fee-back#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await page.getByRole('button', {name: 'Проверить перевод'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Комиссия изменилась'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Текущие условия')).toBeVisible();
  await expect(page.getByLabel('Получатель получит')).toHaveValue('250');
  await expect(page.getByText('252,50 BC')).toBeVisible();
});

test('failed status check keeps the unknown transfer and allows checking again', async ({page}) => {
  await page.goto('/?scenario=transfer-unknown&session=execution-check-failure#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await page.evaluate(() => {
    const original = Storage.prototype.getItem;
    (window as Window & {restoreStorage?: () => void}).restoreStorage = () => { Storage.prototype.getItem = original; };
    Storage.prototype.getItem = function(): string | null { throw new Error('storage unavailable'); };
  });
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Не удалось проверить статус');
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await page.evaluate(() => (window as typeof window & {restoreStorage: () => void}).restoreStorage());
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
});

test('unknown transfer remains available through wallet and history until status check', async ({page}) => {
  await page.goto('/?scenario=transfer-unknown&session=execution-future#/transfers/new');
  await enter(page);
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await page.getByRole('button', {name: 'К истории'}).click();
  await expect(page.getByText('Проверяем результат · BX-T-1048')).toBeVisible();
  await page.getByRole('button', {name: /Марии/}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await expect(page.getByText('3 028,75 BC')).toBeVisible();
});
