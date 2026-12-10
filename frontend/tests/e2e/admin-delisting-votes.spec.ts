import {expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => { await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''})); });

test('starts sell-only and prevents finalization while shares are held', async ({page}) => {
  await page.goto('/?scenario=admin-delist-holders&session=delist-holders#/admin/markets/QST');
  await page.getByRole('link', {name: 'Делистинг'}).click();
  await page.getByLabel('Причина').fill('Прекращение поддержки');
  await page.getByRole('button', {name: 'Оставить только продажи'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await expect(page.getByRole('heading', {name: 'Изменение сохранено'})).toBeVisible();
  await page.getByRole('link', {name: 'К рынку'}).click();
  await expect(page.getByText('Только продажи', {exact: true})).toBeVisible();
  await expect(page.getByText('Завершить делистинг можно после продажи всех акций держателями.')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Завершить делистинг'})).toBeDisabled();
  await page.reload();
  await expect(page.getByText('Только продажи', {exact: true})).toBeVisible();
  await page.goto('/?scenario=admin-delist-holders&session=delist-holders#/admin/markets/QST/delist');
  await expect(page.getByRole('heading', {name: 'Делистинг недоступен'})).toBeVisible();
  await expect(page.getByText('У держателей остались акции.')).toBeVisible();
  await page.getByRole('link', {name: 'К рынку'}).click();
  await expect(page.getByRole('button', {name: 'Завершить делистинг'})).toBeDisabled();
});

test('finalizes a market with no held shares', async ({page}) => {
  await page.goto('/?scenario=admin-delist-ready&session=delist-ready#/admin/markets/QST/delist');
  await expect(page.getByText('0 QST', {exact: true})).toBeVisible();
  await page.getByLabel('Причина').fill('Остатков нет');
  await page.getByRole('button', {name: 'Исключить из листинга'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await expect(page.getByRole('heading', {name: 'Бот исключён'})).toBeVisible();
  await page.getByRole('link', {name: 'История операций'}).click();
  await expect(page.getByRole('heading', {name: 'Мои сделки · QST'})).toBeVisible();
  await expect(page.getByText('Покупка · 744 BC')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Покупка · 744 BC')).toBeVisible();
  await page.getByRole('link', {name: /Покупка · 744 BC/}).click();
  await expect(page.getByRole('heading', {name: 'Куплено 3 акции'})).toBeVisible();
  await page.goBack();
  await page.getByRole('link', {name: 'Назад'}).click();
  await expect(page.getByText('Исключён', {exact: true})).toBeVisible();
});

test('moderates a deleted account vote but offers no exclusion for a valid player', async ({page}) => {
  await page.goto('/?scenario=admin-votes&session=moderation#/admin/votes');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('link', {name: /@alex/}).click();
  await expect(page.getByRole('button', {name: 'Исключить голос'})).toHaveCount(0);
  await page.getByRole('button', {name: 'Назад'}).last().click();
  await page.getByRole('link', {name: /Удалённый аккаунт/}).click();
  await page.getByRole('button', {name: 'Исключить голос'}).click();
  await page.getByLabel('Причина').fill('Аккаунт удалён');
  await page.getByRole('button', {name: 'Исключить', exact: true}).click();
  await page.getByRole('button', {name: 'Исключить голос'}).click();
  await expect(page.getByRole('heading', {name: 'Голос исключён'})).toBeVisible();
  await page.getByRole('button', {name: 'К голосам'}).click();
  await expect(page.getByRole('link', {name: /Удалённый аккаунт/})).toContainText('Исключён');
  await page.reload();
  await expect(page.getByRole('link', {name: /Удалённый аккаунт/})).toContainText('Исключён');
});

test('restores an uncertain delisting result after reload', async ({page}) => {
  await page.goto('/?scenario=admin-delist-unknown&session=delist-unknown#/admin/markets/QST/delist');
  await page.getByLabel('Причина').fill('Проверка');
  await page.getByRole('button', {name: 'Оставить только продажи'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем результат'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Проверяем результат'})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Изменение сохранено'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('Только продажи', {exact: true})).toBeVisible();
});

test('restores an uncertain final delisting after reload and verifies it', async ({page}) => {
  await page.goto('/?scenario=admin-delist-unknown&session=delist-final-unknown#/admin/markets/QST/delist');
  await page.getByLabel('Причина').fill('Прекращение поддержки');
  await page.getByRole('button', {name: 'Оставить только продажи'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Изменение сохранено'})).toBeVisible();
  await page.evaluate(() => {
    const key = 'botx.scenario.delist-final-unknown';
    const account = JSON.parse(sessionStorage.getItem(key)!);
    delete account.holdings.QST;
    account.extras.shareReserves = {...account.extras.shareReserves, QST: {issuedShares: 10000, reserveShares: 10000, externalHeldShares: 0}};
    sessionStorage.setItem(key, JSON.stringify(account));
  });
  await page.goto('/?scenario=admin-delist-unknown&session=delist-final-unknown#/admin/markets/QST/delist');
  await page.reload();
  await page.getByLabel('Причина').fill('Остатков нет');
  await page.getByRole('button', {name: 'Исключить из листинга'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем делистинг'})).toBeVisible();
  await expect(page.getByText('Результат операции ещё не известен.')).toBeVisible();
  await page.getByRole('button', {name: 'Назад', exact: true}).click();
  await expect(page).toHaveURL(/#\/admin\/markets$/);
  await page.goto('/?scenario=admin-delist-unknown&session=delist-final-unknown#/admin/markets/QST/delist');
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Проверяем делистинг'})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Бот исключён'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад', exact: true}).click();
  await expect(page).toHaveURL(/#\/admin\/markets$/);
});

test('shows an empty rating and empty list for a market without votes', async ({page}) => {
  await page.goto('/?scenario=admin-votes-empty&session=moderation-empty#/admin/votes');
  await expect(page.getByText('Нет оценок для модерации.')).toBeVisible();
  await expect(page.getByRole('link', {name: /QuestBot/})).toHaveCount(0);
  await page.goto('/?scenario=admin-votes-empty&session=moderation-empty#/admin/votes/QST');
  await expect(page.getByText('Оценок пока нет')).toBeVisible();
  await expect(page.getByText('0', {exact: true})).toBeVisible();
  await expect(page.getByText('—', {exact: true})).toBeVisible();
});

test('offers to inspect the vote after a failed exclusion', async ({page}) => {
  await page.goto('/?scenario=admin-vote-error&session=moderation-error#/admin/votes/QST');
  await page.getByRole('link', {name: /Удалённый аккаунт/}).click();
  await page.getByRole('button', {name: 'Исключить голос'}).click();
  await page.getByLabel('Причина').fill('Аккаунт удалён');
  await page.getByRole('button', {name: 'Исключить', exact: true}).click();
  await page.getByRole('button', {name: 'Исключить голос'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось исключить голос'})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить голос'}).click();
  await expect(page.getByRole('heading', {name: 'Оценка', exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Исключить голос'})).toBeVisible();
});

test('offers market navigation after a failed final delisting', async ({page}) => {
  await page.goto('/?scenario=admin-delist-error&session=delist-error#/admin/markets/QST/delist');
  await page.getByLabel('Причина').fill('Остатков нет');
  await page.getByRole('button', {name: 'Исключить из листинга'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось исключить бота'})).toBeVisible();
  await page.getByRole('link', {name: 'К рынку', exact: true}).click();
  await expect(page.getByText('Только продажи', {exact: true})).toBeVisible();
});
