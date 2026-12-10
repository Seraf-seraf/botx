import {expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => { await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''})); });

for (const [scenario, message, value] of [
  ['admin-quotes-fresh', 'Доступен', '+3,50%'],
  ['admin-quotes-stale', 'Не удалось обновить данные.', '+3,50%'],
  ['admin-quotes-unavailable', 'Данные Bybit пока недоступны.', '—'],
] as const) {
  test(`${scenario}: external quote state and navigation`, async ({page}) => {
    const bybitRequests: string[] = [];
    page.on('request', (request) => { if (new URL(request.url()).hostname.endsWith('bybit.com')) bybitRequests.push(request.url()); });
    await page.goto(`/?scenario=${scenario}&session=${scenario}#/admin/settings/quotes`);
    await expect(page.getByRole('heading', {name: 'Криптокотировки'})).toBeVisible();
    await expect(page.getByText(message, {exact: true})).toBeVisible();
    await expect(page.getByText(value, {exact: true}).first()).toBeVisible();
    await expect(page.getByText('1,0000', {exact: true})).toBeVisible();
    await expect(page.getByText('GRAM / USDT', {exact: true})).toBeVisible();
    await page.getByRole('button', {name: 'К настройкам'}).click();
    await expect(page.getByRole('heading', {name: 'Настройки биржи'})).toBeVisible();
    await page.getByRole('link', {name: /Криптокотировки/}).click();
    await expect(page.getByRole('heading', {name: 'Криптокотировки'})).toBeVisible();
    expect(bybitRequests).toEqual([]);
  });
}

test('market metrics use the same issuance and reserve as the market', async ({page}) => {
  await page.goto('/?scenario=admin-quotes-fresh&session=metrics#/admin/markets/QST');
  await page.getByRole('link', {name: /Показатели рынка/}).click();
  await expect(page.getByRole('heading', {name: 'QuestBot · QST'})).toBeVisible();
  await expect(page.getByText('140 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('2 500 QST', {exact: true})).toBeVisible();
  await expect(page.getByText('7 500 QST', {exact: true})).toBeVisible();
  await page.getByRole('link', {name: 'Расчёт котировки'}).click();
  await expect(page.getByRole('heading', {name: 'Расчёт котировки'})).toBeVisible();
  await expect(page.getByText('0,5806', {exact: true})).toBeVisible();
  await expect(page.getByText('1,0440', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('link', {name: /Показатели рынка/}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: /QST/})).toBeVisible();
  await page.getByRole('link', {name: /Резерв акций/}).click();
  await expect(page.getByRole('heading', {name: 'Резервы QuestBot'})).toBeVisible();
  await expect(page.getByText('2 500 QST', {exact: true})).toBeVisible();
  await expect(page.getByText('7 500 QST', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: /QST/})).toBeVisible();
});

test('reserve detail is available only for the QST fixture', async ({page}) => {
  await page.goto('/?scenario=admin-quotes-fresh&session=reserve-other#/admin/markets/NEKO');
  await expect(page.getByRole('link', {name: /Резерв акций/})).toHaveCount(0);
  await page.goto('/?scenario=admin-quotes-fresh&session=reserve-other#/admin/markets/NEKO/reserve');
  await expect(page.getByRole('alert')).toHaveText('Показатели недоступны');
});
