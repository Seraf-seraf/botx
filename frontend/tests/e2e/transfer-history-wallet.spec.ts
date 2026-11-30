import {expect, test} from '@playwright/test';

test('history distinguishes empty state and filter and restores the selected filter', async ({page}) => {
  await page.goto('/?scenario=wallet-history-empty&session=history-empty#/wallet/history');
  await expect(page.getByText('Сегодня операций нет')).toBeVisible();
  await page.goto('/?scenario=wallet-after-transfer&session=history-filter#/wallet/history');
  await expect(page.getByText(/Марии.*251,25 BC/)).toBeVisible();
  await page.getByRole('button', {name: 'Награды'}).click();
  await expect(page.getByText('Наград пока нет')).toBeVisible();
  await page.getByRole('button', {name: 'Показать все операции'}).click();
  await page.getByRole('button', {name: /Марии.*251,25 BC/}).click();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText(/Марии.*251,25 BC/)).toBeVisible();
});

test('unknown stays unconfirmed through history, reload and direct form until checked', async ({page}) => {
  await page.goto('/?scenario=wallet-transfer-unknown&session=history-unknown#/wallet');
  await expect(page.getByText('Последний подтверждённый баланс')).toBeVisible();
  await expect(page.getByText('3 280 BC')).toBeVisible();
  await page.getByRole('button', {name: /История операций/}).click();
  await expect(page.getByText('Проверяем результат · BX-T-1048')).toBeVisible();
  await expect(page.getByText(/−251,25/)).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', {name: /Марии/}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await page.getByRole('button', {name: 'К истории'}).click();
  await page.goto('/?scenario=wallet-transfer-unknown&session=history-unknown#/transfers/new');
  await expect(page.getByText('Результат ещё неизвестен')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await expect(page.getByText('3 028,75 BC')).toBeVisible();
});

test('reward and transfer history lead to receipts and a fresh form', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=history-reward#/wallet');
  await expect(page.getByText('3 078,75 BC')).toBeVisible();
  await page.getByRole('button', {name: /История операций/}).click();
  await expect(page.getByRole('button', {name: /Награда от QuestBot.*50 BC/})).toBeVisible();
  await expect(page.getByRole('button', {name: /Марии.*251,25 BC/})).toBeVisible();
  await page.getByRole('button', {name: 'Награды', exact: true}).click();
  await page.getByRole('button', {name: /Награда от QuestBot/}).click();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('button', {name: 'Награды', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await expect(page.getByRole('heading', {name: 'Новый перевод'})).toBeVisible();
  await expect(page.getByText('3 078,75 BC')).toBeVisible();
  await expect(page.getByLabel('Username или ID')).toHaveValue('');
  await expect(page.getByLabel('Получатель получит')).toHaveValue('');
});

test('repriced receipt retains its original commission', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reprice&session=history-reprice#/wallet');
  await expect(page.getByText('3 027,50 BC')).toBeVisible();
  await page.getByRole('button', {name: /История операций/}).click();
  await page.getByRole('button', {name: /Марии.*252,50 BC/}).click();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await expect(page.getByText('2,50 BC', {exact: true})).toBeVisible();
});


test('fresh transfer accepts new input and sends a new operation', async ({page}) => {
  await page.goto('/?scenario=wallet-after-transfer&session=history-next#/wallet');
  await page.getByRole('button', {name: 'Новый перевод'}).click();
  await page.getByLabel('Username или ID').fill('maria');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByLabel('Сообщение · необязательно').fill('новый перевод');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести 10,05 BC/}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1049')).toBeVisible();
  await expect(page.getByText('3 018,70 BC')).toBeVisible();
});

test('history supports keyboard focus and forward/back motion with reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=wallet-after-transfer&session=history-motion#/wallet');
  await page.getByRole('button', {name: /История операций/}).focus();
  await expect(page.getByRole('button', {name: /История операций/})).toBeFocused();
  await page.keyboard.press('Enter');
  const main = page.locator('main');
  await expect(main).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(main).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await expect(main).toHaveCSS('animation-name', 'none');
});

test('returns to the original balance through either receipt with the filter intact', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=history-origin#/balance');
  await page.getByRole('button', {name: 'Переводы и награды'}).click();
  await page.getByRole('button', {name: 'Награды', exact: true}).click();
  await page.getByRole('button', {name: /Награда от QuestBot/}).click();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('button', {name: 'Награды', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', {name: 'Все', exact: true}).click();
  await page.getByRole('button', {name: /Марии/}).click();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});
