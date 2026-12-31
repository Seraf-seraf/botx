import {expect, test} from '@playwright/test';

test('approves the pending revision and publishes it in the news feed', async ({page}) => {
  await page.goto('/?scenario=admin-publication-moderation&session=approve-ui#/admin/publications');
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await page.getByRole('button', {name: 'Одобрить', exact: true}).click();
  await page.getByLabel('Причина').fill('Материал соответствует правилам');
  await page.getByRole('button', {name: 'Подтвердить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Публикация одобрена'})).toBeVisible();
  await page.getByRole('button', {name: /Открыть публикацию/}).click();
  await expect(page.getByText('Версия 2.5')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Новые маршруты декабря'})).toBeVisible();
  await page.goto('/?scenario=admin-publication-moderation&session=approve-ui#/news');
  await expect(page.getByRole('heading', {name: 'Новые маршруты декабря'})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Встречайте командные квесты'})).toBeVisible();
});

for (const [action, confirm, result, authorResult] of [['Вернуть на доработку', 'Подтвердить возврат', 'Отправлено на доработку', 'Нужны изменения'], ['Отклонить', 'Подтвердить отказ', 'Публикация отклонена', 'Публикация отклонена']] as const) {
  test(`${action} is visible to the author after reload`, async ({page}) => {
  await page.goto(`/?scenario=admin-publication-moderation&session=${encodeURIComponent(action)}#/admin/publications`);
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await page.getByRole('button', {name: action, exact: true}).click();
  await page.getByLabel('Причина').fill('Уточните детали');
  await page.getByRole('button', {name: confirm, exact: true}).click();
  await expect(page.getByRole('heading', {name: result})).toBeVisible();
  await page.goto(`/?scenario=admin-publication-moderation&session=${encodeURIComponent(action)}#/owner/bots/telegram-1001/publications/owner-quest-december/decision`);
  await expect(page.getByRole('heading', {name: authorResult})).toBeVisible();
  await expect(page.getByText('Уточните детали')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Уточните детали')).toBeVisible();
  });
}

test('opens the existing public article, its two revisions and system news', async ({page}) => {
  await page.goto('/?scenario=admin-publication-moderation&session=all-ui#/admin/publications');
  await page.getByRole('button', {name: /Все публикации ботов/}).click();
  await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
  await expect(page.getByText('2.4', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: /История изменений/}).click();
  await expect(page.getByRole('heading', {name: 'История изменений'})).toBeVisible();
  await expect(page.getByText('Версия', {exact: true})).toHaveCount(2);
  await page.goto('/?scenario=admin-publication-moderation&session=all-ui#/admin/publications/botx');
  await expect(page.getByRole('button', {name: /История операций стала удобнее/})).toBeVisible();
  await expect(page.getByRole('button', {name: /Короткое обслуживание ночью/})).toBeVisible();
});

test('keeps reason on validation and conflict and uses the selected revision', async ({page}) => {
  await page.goto('/?scenario=admin-publication-moderation&session=conflict-ui#/admin/publications');
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await page.getByRole('button', {name: 'Одобрить', exact: true}).click();
  await page.getByRole('button', {name: 'Подтвердить', exact: true}).click();
  await expect(page.getByRole('alert')).toHaveText('Укажите причину решения.');
  await page.getByLabel('Причина').fill('Проверено');
  await page.evaluate(() => {
    const item = {publicationId: 'owner-quest-december', botId: 'telegram-1001', authorId: 'owner-1', draft: {category: 'patchnote', title: 'Новые маршруты декабря', body: 'Три зимних маршрута откроются 1 декабря.', version: '2.5'}, revision: 2, status: 'review', updatedAt: Date.now()};
    sessionStorage.setItem('botx.scenario.conflict-ui', JSON.stringify({version: 2, revision: 1, balance: 0, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin-1', permissions: ['listings']}, auditEvents: []}, publications: {publications: [item], records: []}}}));
  });
  await page.getByRole('button', {name: 'Подтвердить', exact: true}).click();
  await expect(page.getByRole('alert')).toContainText('Публикация изменилась');
  await expect(page.getByLabel('Причина')).toHaveValue('Проверено');
});

test('supports keyboard navigation and back to the selected publication', async ({page}) => {
  await page.goto('/?scenario=admin-publication-moderation&session=keyboard#/admin/publications');
  await page.getByRole('button', {name: /Новые маршруты декабря/}).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', {name: 'Вернуть на доработку'}).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Причина').focus();
  await page.keyboard.type('Уточните детали');
  await expect(page.getByLabel('Причина')).toHaveValue('Уточните детали');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Новые маршруты декабря'})).toBeVisible();
});

for (const [action, confirm, outcome, versions] of [
  ['Отклонить', 'Подтвердить отказ', 'Редакция отклонена', 2],
  ['Вернуть на доработку', 'Подтвердить возврат', 'Нужны изменения', 2],
  ['Одобрить', 'Подтвердить', 'Публикация доступна', 3],
] as const) {
  test(`${action} a published article revision preserves the public article and shows the decision`, async ({page}) => {
    const session = `published-${versions}-${action}`;
    const prefix = `/?scenario=publication-revision-review&session=${encodeURIComponent(session)}`;
    await page.goto(`${prefix}#/admin/publications`);
    await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
    await page.getByRole('button', {name: action, exact: true}).click();
    await page.getByLabel('Причина').fill('Решение по редакции');
    await page.getByRole('button', {name: confirm, exact: true}).click();
    await page.goto(`${prefix}#/owner/bots/telegram-1001/publications/quest-team/decision`);
    await expect(page.getByRole('heading', {name: outcome})).toBeVisible();
    await expect(page.getByText('Решение по редакции')).toBeVisible();
    await expect(page.getByText(/публикац.*доступн|материал.*виден/i).first()).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', {name: outcome})).toBeVisible();
    await expect(page.getByText('Решение по редакции')).toBeVisible();
    if (action === 'Одобрить') {
      await page.getByRole('button', {name: /История изменений/}).click();
      await expect(page.getByText('Версия', {exact: true})).toHaveCount(3);
    } else {
      await page.getByRole('button', {name: 'Открыть публикацию'}).click();
      await expect(page.getByText('Версия 2.4')).toBeVisible();
    }
    await page.goto(`${prefix}#/news`);
    await page.getByRole('heading', {name: 'Встречайте командные квесты'}).click();
    await expect(page.getByText('Версия 2.4')).toBeVisible();
    await expect(page.getByText('История изменений')).toHaveCount(0);
    await page.goto(`${prefix}#/admin/publications`);
    await page.getByRole('button', {name: /Все публикации ботов/}).click();
    await page.getByRole('button', {name: /Встречайте командные квесты/}).click();
    await page.getByRole('button', {name: /История изменений/}).click();
    await expect(page.getByText('Версия', {exact: true})).toHaveCount(versions);
  });
}
