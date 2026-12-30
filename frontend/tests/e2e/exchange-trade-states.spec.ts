import {expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => { await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''})); });

test('blocks a sale above the holding and shows the available shares', async ({page}) => {
  await page.goto('/?session=sell-too-many#/asset/QST/sell');
  await page.getByLabel('Количество акций').fill('21');
  await expect(page.getByText('Недостаточно акций для продажи.')).toBeVisible();
  await expect(page.getByText('В портфеле: 20 QST')).toBeVisible();
  await expect(page.getByRole('button', {name: /Продать 21/})).toBeDisabled();
});

for (const [scenario, side, message] of [
  ['trade-reserve-shares', 'buy', 'В резерве недостаточно акций.'],
  ['trade-limit', 'buy', 'Превышен лимит стоимости сделки. Уменьшите количество акций.'],
] as const) {
  test(`${scenario} refuses without executing`, async ({page}) => {
    await page.goto(`/?scenario=${scenario}&session=${scenario}#/asset/QST/${side}`);
    await expect(page.getByRole('button', {name: side === 'buy' ? 'Купить 3 акции' : 'Продать 3 акции'})).toBeDisabled();
    await expect(page.getByText(message)).toBeVisible();
    if (scenario === 'trade-reserve-shares') await expect(page.getByText('Доступно к покупке: 2 QST')).toBeVisible();
    if (scenario === 'trade-limit') await expect(page.getByText('Лимит одной сделки: 500 BC')).toBeVisible();
  });
}

test('reports an unsuccessful sale when the exchange reserve cannot pay', async ({page}) => {
  await page.goto('/?scenario=trade-reserve-bc&session=sale-refused#/asset/QST/sell');
  await expect(page.getByText('В системном резерве недостаточно BC.')).toBeVisible();
  await page.getByRole('button', {name: 'Продать 3 акции'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось продать'})).toBeVisible();
  await expect(page.getByText('Биржа временно не может выкупить акции.')).toBeVisible();
  await expect(page.getByText('669,60 BC')).toBeVisible();
  await expect(page.getByText('0 QST')).toBeVisible();
  await page.getByRole('button', {name: 'К акции'}).click();
  await expect(page.getByText('20 шт.', {exact: false}).first()).toBeVisible();
});

test('sell-only and delisted markets retain portfolio access', async ({page}) => {
  await page.goto('/?scenario=market-sell-only&session=sell-only#/asset/QST');
  await expect(page.getByText('Доступна только продажа')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Купить', exact: true})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Продать', exact: true})).toBeEnabled();
  await page.goto('/?scenario=market-sell-only&session=sell-only#/asset/QST/buy');
  await expect(page.getByRole('button', {name: 'Купить', exact: true})).toBeDisabled();
  await page.goto('/?scenario=market-sell-only&session=sell-only#/portfolio');
  await expect(page.getByText(/только продажа/)).toBeVisible();
  await page.goto('/?scenario=market-delisted&session=delisted#/');
  await expect(page.getByRole('link', {name: /QuestBot/})).toHaveCount(0);
  await page.goto('/?scenario=market-delisted&session=delisted#/asset/QST');
  await expect(page.getByText(/Акция исключена из торгов/)).toBeVisible();
  await page.getByRole('link', {name: /История операций/}).click();
  await expect(page.getByRole('heading', {name: 'Мои сделки · QST'})).toBeVisible();
  await expect(page.getByRole('link', {name: /Покупка · 744 BC/})).toBeVisible();
  await page.getByRole('link', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'В портфель'}).click();
  await expect(page.getByRole('link', {name: /QuestBot/})).toBeVisible();
});

test('stale prices block trading until refreshed', async ({page}) => {
  await page.goto('/?scenario=market-stale&session=stale#/asset/QST');
  await expect(page.getByText('Торги временно недоступны.')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Купить', exact: true})).toBeDisabled();
  await page.getByRole('button', {name: 'Обновить'}).click();
  await expect(page.getByRole('button', {name: 'Купить', exact: true})).toBeEnabled();
});

test('initial grant waiting and granted states survive reload', async ({page}) => {
  await page.goto('/?scenario=initial-grant-pending&session=grant-pending#/balance');
  await expect(page.getByText('Стартовое начисление пока недоступно.')).toBeVisible();
  await expect(page.getByText('История пока пуста.')).toBeVisible();
  await expect(page.getByText(/Заблокировано/)).toHaveCount(0);
  await page.getByRole('button', {name: 'Проверить начисление'}).click();
  await expect(page.getByText('0 BC', {exact: true})).toBeVisible();
  await page.reload();
  await expect(page.getByText('Стартовое начисление пока недоступно.')).toBeVisible();
  await expect(page.getByText(/Заблокировано/)).toHaveCount(0);
  await page.goto('/?scenario=initial-grant-granted&session=grant-granted#/balance');
  await expect(page.getByText('50 000 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('Стартовое начисление')).toBeVisible();
  await expect(page.getByText(/Заблокировано/)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('50 000 BC', {exact: true})).toBeVisible();
  await expect(page.getByText(/Заблокировано/)).toHaveCount(0);
  await page.goto('/?session=grant-blocked-check#/balance');
  await expect(page.getByText('Заблокировано 120 BC')).toBeVisible();
});

test('sale requires a new confirmation after the execution price changes', async ({page}) => {
  await page.goto('/?scenario=sell-repriced&session=sell-repriced#/asset/QST/sell');
  await page.getByRole('button', {name: 'Продать 3 акции'}).click();
  await expect(page.getByText('Цена изменилась')).toBeVisible();
  await expect(page.getByText(/Было 248 BC, стало 240 BC/)).toBeVisible();
  await expect(page.getByText('648 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Подтвердить новую цену'}).click();
  await expect(page.getByRole('heading', {name: 'Продано 3 акции'})).toBeVisible();
});

test('initial grant shares the balance history with later operations and preserves the daily bonus', async ({page}) => {
  await page.goto('/?scenario=initial-grant-granted&session=grant-history#/balance');
  await expect(page.getByText('История операций', {exact: true})).toHaveCount(1);
  await expect(page.getByText('Стартовое начисление', {exact: true})).toBeVisible();
  await expect(page.getByText('История пока пуста.')).toHaveCount(0);
  await page.getByRole('button', {name: /Ежедневный бонус/}).click();
  await expect(page.getByRole('button', {name: /Бонус получен/})).toBeDisabled();
  await expect(page.getByRole('listitem').filter({hasText: 'Ежедневный бонус'})).toBeVisible();
  await expect(page.getByRole('listitem').filter({hasText: 'Стартовое начисление'})).toContainText('+50 000 BC');
  await page.reload();
  await expect(page.getByRole('listitem').filter({hasText: 'Ежедневный бонус'})).toBeVisible();
  await expect(page.getByRole('listitem').filter({hasText: 'Стартовое начисление'})).toHaveCount(1);
});
