import {expect, test} from '@playwright/test';

test('search selection, calculation, and correction preserve input', async ({page}) => {
  await page.goto('/?scenario=transfer-ready&session=transfer-test#/wallet');
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByLabel('Username или ID').fill('Мария');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await page.getByLabel('Сообщение · необязательно').fill('За квест');
  await expect(page.getByText('1,25 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('251,25 BC')).toBeVisible();
  await expect(page.getByText('3 028,75 BC')).toBeVisible();
  await page.getByLabel('Получатель получит').fill('4000');
  await expect(page.getByText(/не хватает 740 BC/)).toBeVisible();
  await expect(page.getByText('Комиссия · 0,5%')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Продолжить'})).toHaveCount(0);
  await page.getByRole('button', {name: 'Изменить сумму'}).click();
  await expect(page.getByLabel('Получатель получит')).toBeFocused();
  await page.getByLabel('Получатель получит').fill('0');
  await expect(page.getByText('Комиссия будет показана до подтверждения.')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await page.getByRole('button', {name: 'Изменить сумму'}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await expect(page.getByLabel('Сообщение · необязательно')).toHaveValue('За квест');
  await page.getByLabel('Получатель получит').fill('4000');
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByLabel('Username или ID').fill('никого');
  await expect(page.getByText('Получатель не найден')).toBeVisible();
  await page.getByLabel('Username или ID').fill('Мария');
  await page.getByRole('button', {name: /Мария/}).click();
  await expect(page.getByLabel('Получатель получит')).toHaveValue('4000');
  await page.getByLabel('Получатель получит').fill('250');
  await expect(page.getByLabel('Сообщение · необязательно')).toHaveValue('За квест');
});

test('unavailable recipient and wallet read error allow recovery', async ({page}) => {
  await page.goto('/?scenario=transfer-recipient-unavailable&session=transfer-unavailable#/transfers/new');
  await page.getByRole('button', {name: /Мария/}).click();
  await expect(page.getByText('Получатель недоступен')).toBeVisible();
  await page.getByRole('button', {name: 'Выбрать другого'}).click();
  await expect(page.getByRole('button', {name: /QuestBot/})).toBeVisible();
  await page.goto('/?scenario=transfer-wallet-error&session=transfer-error#/wallet');
  await expect(page.getByText('Баланс не загрузился')).toBeVisible();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByText('3 280 BC')).toBeVisible();
});

test('denied actor cannot proceed', async ({page}) => {
  await page.goto('/?scenario=transfer-denied&session=transfer-denied#/transfers/new');
  await expect(page.getByText('Разрешение отозвано')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Продолжить'})).toHaveCount(0);
  await page.getByRole('button', {name: 'К балансу'}).click();
  await expect(page.getByRole('heading', {name: 'Баланс'})).toBeVisible();
});

test('Telegram Back returns to recipient search without discarding the amount', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=transfer-ready&session=transfer-back#/transfers/new');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
  await expect(page.getByLabel('Username или ID')).toBeVisible();
  await page.getByRole('button', {name: /Мария/}).click();
  await expect(page.getByLabel('Получатель получит')).toHaveValue('250');
});

test('distinguishes zero from invalid precision and restores the form after correction', async ({page}) => {
  await page.goto('/?scenario=transfer-ready&session=transfer-precision#/transfers/new');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Сообщение · необязательно').fill('Сохранить');
  const amount = page.getByLabel('Получатель получит');
  await amount.fill('0');
  await expect(page.getByRole('alert')).toHaveText('Введи сумму больше нуля');
  await amount.fill('1.234');
  await expect(page.getByRole('alert')).toHaveText('Введи сумму с не более чем двумя знаками после запятой');
  await expect(amount).toHaveValue('1.234');
  await amount.fill('1.23');
  await expect(page.getByLabel('Сообщение · необязательно')).toHaveValue('Сохранить');
  await expect(page.getByText('1,24 BC', {exact: true})).toBeVisible();
});
