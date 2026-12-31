import {expect, test} from '@playwright/test';

test('transfers to QuestBot and follows the receipt and history after reload', async ({page}) => {
  await page.goto('/?scenario=transfer-to-bot&session=bot-transfer-e2e#/wallet');
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByLabel('Username или ID').fill('quest_bot');
  await page.getByRole('button', {name: /QuestBot.*Бот/}).click();
  await expect(page.getByRole('heading', {name: 'Перевод BC'})).toBeVisible();
  await expect(page.getByText('QuestBot', {exact: true})).toBeVisible();
  await expect(page.getByText('Бот @quest_bot', {exact: true})).toBeVisible();
  await page.getByLabel('Получатель получит').fill('250');
  await page.getByLabel('Сообщение · необязательно').fill('Пополнение кошелька');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText('QuestBot · @quest_bot').first()).toBeVisible();
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Отправляем перевод'})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await expect(page.getByText('BX-T-1050')).toBeVisible();
  await expect(page.getByText('QuestBot · @quest_bot').first()).toBeVisible();
  await page.reload();
  await expect(page.getByText('BX-T-1050')).toBeVisible();
  await expect(page.getByText('QuestBot · @quest_bot').first()).toBeVisible();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await expect(page.getByText('QuestBot получил 250 BC.')).toBeVisible();
  await page.getByRole('button', {name: /История операций/}).click();
  await page.getByRole('button', {name: /QuestBot.*251,25 BC/}).click();
  await expect(page.getByText('BX-T-1050')).toBeVisible();
  await page.goto('/?scenario=transfer-to-bot&session=bot-transfer-e2e#/owner/bots/telegram-1001/rewards');
  await expect(page.getByText('12 750 BC')).toBeVisible();
  await expect(page.getByText('450 BC')).toBeVisible();
  await expect(page.getByText(/лимит наград/i)).toHaveCount(0);
});

test('bot transfer supports back, focus and responsive layouts', async ({page}) => {
  const testInfo = test.info();
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=transfer-to-bot&session=bot-layout-e2e#/transfers/new');
  await page.getByLabel('Username или ID').fill('QuestBot');
  await page.getByRole('button', {name: /QuestBot.*Бот/}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await page.getByLabel('Сообщение · необязательно').fill('Пополнение кошелька');
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({width, height: 844});
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await page.screenshot({animations: 'disabled', path: testInfo.outputPath(`bot-transfer-form-${width}.png`)});
  }
  await page.getByRole('button', {name: 'Продолжить'}).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', {name: 'Подтверди перевод'})).toBeVisible();
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({width, height: 844});
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await page.screenshot({animations: 'disabled', path: testInfo.outputPath(`bot-transfer-confirmation-${width}.png`)});
  }
  await page.getByRole('button', {name: 'Отменить'}).click();
  await expect(page.getByLabel('Получатель получит')).toHaveValue('250');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Отправляем перевод'})).toBeVisible();
  await page.screenshot({animations: 'disabled', path: testInfo.outputPath('bot-transfer-pending-1440.png')});
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({width, height: 844});
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await page.screenshot({animations: 'disabled', path: testInfo.outputPath(`bot-transfer-receipt-${width}.png`)});
  }
  await page.getByRole('button', {name: 'К балансу'}).click();
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({width, height: 844});
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await page.screenshot({animations: 'disabled', path: testInfo.outputPath(`bot-transfer-wallet-${width}.png`)});
  }
  await page.getByRole('button', {name: /История операций/}).click();
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({width, height: 844});
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await page.screenshot({animations: 'disabled', path: testInfo.outputPath(`bot-transfer-history-${width}.png`)});
  }
  await page.emulateMedia({reducedMotion: 'reduce'});
  await expect(page.locator('main')).toHaveCSS('animation-name', 'none');
});

test('processing layout fits both phone widths', async ({page}) => {
  const testInfo = test.info();
  for (const width of [320, 390]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=transfer-to-bot&session=bot-pending-${width}#/transfers/new`);
    await page.getByLabel('Username или ID').fill('QuestBot');
    await page.getByRole('button', {name: /QuestBot.*Бот/}).click();
    await page.getByLabel('Получатель получит').fill('250');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
    await expect(page.getByRole('heading', {name: 'Отправляем перевод'})).toBeVisible();
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await page.screenshot({animations: 'disabled', path: testInfo.outputPath(`bot-transfer-pending-${width}.png`)});
    await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  }
});
