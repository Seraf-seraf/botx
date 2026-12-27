import {expect, test} from '@playwright/test';

test('navigates from the bot to reward budget and history', async ({page}) => {
  await page.goto('/?scenario=reward-ready&session=reward-ready#/owner/bots/telegram-1001');
  await page.getByRole('button', {name: /Награды/}).click();
  await expect(page.getByRole('heading', {name: 'Награды QuestBot'})).toBeVisible();
  await expect(page.getByText('12 500 BC')).toBeVisible();
  await page.getByRole('button', {name: /История наград/}).click();
  await expect(page.getByText('Завершён маршрут')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Выдать награду'}).click();
  await expect(page.getByLabel('Сумма награды')).toHaveValue('50');
});

test('keeps the bot, recipient and reason while correcting insufficient funds', async ({page}) => {
  await page.goto('/?scenario=reward-low-funds&session=reward-low#/owner/bots/telegram-1001/rewards/new');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Не хватает BC'})).toBeVisible();
  await expect(page.getByText('30 BC')).toBeVisible();
  await page.getByRole('button', {name: 'К кошельку бота'}).click();
  await expect(page.getByText('20 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Изменить сумму'}).click();
  await expect(page.getByLabel('За что')).toHaveValue('Завершён командный квест');
  await expect(page.getByText('Seraf · @seraf')).toBeVisible();
  await page.getByLabel('Сумма награды').fill('10');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Не хватает BC'})).toBeVisible();
  await expect(page.getByText('30 BC', {exact: true})).toBeVisible();
});

test('previews a large funded reward and preserves the draft on back', async ({page}) => {
  await page.goto('/?scenario=reward-ready&session=reward-large#/owner/bots/telegram-1001/rewards/new');
  await page.getByLabel('Сумма награды').fill('1600');
  await page.getByLabel('За что').fill('Проверка квеста');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Подтверди награду'})).toBeVisible();
  await expect(page.getByText('10 900 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByLabel('За что')).toHaveValue('Проверка квеста');
  await expect(page.getByLabel('Сумма награды')).toHaveValue('1600');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('12 500 BC', {exact: true})).toBeVisible();
});

test('denies rewards and returns to the same bot', async ({page}) => {
  await page.goto('/?scenario=reward-no-permission&session=reward-denied#/owner/bots/telegram-1001/rewards/new');
  await expect(page.getByRole('heading', {name: 'Выдача недоступна'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Продолжить'})).toHaveCount(0);
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'QuestBot', exact: true})).toBeVisible();
});

test('selects structured recipient and supports keyboard, reload and responsive sizes', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram={WebApp:{platform:'android',ready(){},expand(){},onEvent(){},offEvent(){},BackButton:{show(){},hide(){},onClick(fn){window.backClick=fn},offClick(){}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.emulateMedia({reducedMotion: width === 390 ? 'no-preference' : 'reduce'});
    await page.goto(`/?scenario=reward-ready&session=reward-responsive-${width}#/owner/bots/telegram-1001/rewards/new`);
    const animation = await page.locator('[data-motion]').last().evaluate((element) => getComputedStyle(element).animationName);
    expect(animation === 'none').toBe(width !== 390);
    const recipient = page.getByRole('button', {name: /Seraf · @seraf/});
    await recipient.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await recipient.click();
    await page.getByLabel('Имя или username').fill('maria');
    await page.getByRole('button', {name: /Мария Иванова · @maria_d/}).click();
    await expect(page.getByRole('button', {name: /Мария Иванова · @maria_d/})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Продолжить'})).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.reload();
    await expect(page.getByRole('heading', {name: 'Награда от QuestBot'})).toBeVisible();
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByRole('heading', {name: 'Награды QuestBot'})).toBeVisible();
  }
});

test('back from insufficient funds opens the correction form with the same context', async ({page}) => {
  await page.goto('/?scenario=reward-low-funds&session=reward-back-correction#/owner/bots/telegram-1001/rewards/new');
  await page.getByLabel('За что').fill('Командный маршрут');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Не хватает BC'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Награда от QuestBot'})).toBeVisible();
  await expect(page.getByLabel('Сумма награды')).toHaveValue('');
  await expect(page.getByLabel('За что')).toHaveValue('Командный маршрут');
  await expect(page.getByRole('button', {name: 'Seraf · @seraf'})).toBeVisible();
  await expect(page.getByText('20 BC', {exact: true})).toBeVisible();
  await expect(page.getByText(/лимит/i)).toHaveCount(0);
  const availableBeforeRecipient = await page.getByText('Доступно', {exact: true}).evaluate((element) => Boolean(element.compareDocumentPosition(document.querySelector('input[inputmode="decimal"]')!) & Node.DOCUMENT_POSITION_FOLLOWING));
  expect(availableBeforeRecipient).toBe(true);
});
