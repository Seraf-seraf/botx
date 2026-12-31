import {pressTelegramBack} from './telegram-back';
import {expect, test} from '@playwright/test';

test.use({timezoneId: 'Europe/Moscow'});

test('issues a reward and continues with current balances', async ({page}) => {
  await page.goto('/?scenario=reward-success&session=reward-success-test#/owner/bots/telegram-1001/rewards/new');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Подтверди награду'})).toBeVisible();
  await page.getByRole('button', {name: 'Выдать 50 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.getByRole('button', {name: 'К наградам'}).click();
  await expect(page.getByText('12 450 BC')).toBeVisible();
  await expect(page.getByText('500 BC', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Выдать награду'}).click();
  await expect(page.getByLabel('За что')).toHaveValue('');
});

test('recovers unknown reward from wallet and history after reload', async ({page}) => {
  await page.goto('/?scenario=reward-unknown&session=reward-unknown-test#/owner/bots/telegram-1001/rewards');
  await expect(page.getByText('12 500 BC')).toBeVisible();
  await page.getByRole('button', {name: /История наград/}).click();
  await expect(page.getByText(/Результат уточняется · BX-R-208/)).toBeVisible();
  await page.reload();
  await page.getByRole('button', {name: /Seraf · 50 BC/}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем награду'})).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.goto('/?scenario=reward-unknown&session=reward-unknown-test#/wallet');
  await expect(page.getByText('3 078,75 BC')).toBeVisible();
  await page.getByRole('button', {name: /Квитанция награды/}).click();
  await expect(page.getByRole('heading', {name: 'Награда получена'})).toBeVisible();
  await expect(page.getByText('BX-R-208')).toBeVisible();
});

for (const width of [320, 390, 1440]) {
  test(`reward views fit ${width}px and recipient sheet returns focus`, async ({page}) => {
    const testInfo = test.info();
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=reward-next&session=reward-viewport-${width}#/owner/bots/telegram-1001/rewards/new`);
    await expect(page.getByRole('heading', {name: 'Новая награда'})).toBeVisible();
    await expect(page.getByText('12 450 BC', {exact: true})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const picker = page.getByRole('button', {name: 'Выбрать получателя'});
    await picker.focus();
    await picker.click();
    await expect(page.getByRole('heading', {name: 'Выбрать получателя'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', {name: 'Выбрать получателя'})).toHaveCount(0);
    await expect(picker).toBeFocused();
    await page.screenshot({path: testInfo.outputPath(`reward-form-${width}.png`)});
  });
}

test('shows processing until the command completes and Telegram Back returns from confirmation', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram={WebApp:{platform:'android',ready(){},expand(){},onEvent(){},offEvent(){},BackButton:{show(){},hide(){},onClick(fn){window.backClick=fn},offClick(){}}}};`}));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', {value: {request: (_name: string, callback: () => unknown) => new Promise((resolve) => { (window as Window & {releaseReward?: () => void}).releaseReward = () => resolve(callback()); })}});
  });
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/#/owner/bots/telegram-1001/rewards/new');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Подтверди награду'})).toBeVisible();
  await pressTelegramBack(page);
  await expect(page.getByRole('heading', {name: 'Награда от QuestBot'})).toBeVisible();
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выдать 50 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Подготавливаем награду'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Отправляем…'})).toBeDisabled();
  await page.evaluate(() => (window as typeof window & {releaseReward: () => void}).releaseReward());
  await expect(page.getByRole('heading', {name: 'Выдаём награду'})).toBeVisible();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
});

test('uses the forward transition and respects reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=reward-success&session=reward-motion#/owner/bots/telegram-1001/rewards/new');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  const view = page.getByRole('heading', {name: 'Подтверди награду'}).locator('..');
  await expect(view).toHaveCSS('animation-duration', '0.22s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await expect(view).toHaveCSS('animation-name', 'none');
});

test('shows the latest reward after another issuance on both sides', async ({page}) => {
  await page.goto('/?scenario=reward-received&session=reward-second#/owner/bots/telegram-1001/rewards/new');
  await page.getByRole('button', {name: 'Выбрать получателя'}).click();
  await page.getByRole('button', {name: /Seraf · @seraf/}).click();
  await page.getByLabel('Сумма награды').fill('10');
  await page.getByLabel('За что').fill('Новый квест');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выдать 10 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  await page.getByRole('button', {name: 'К наградам'}).click();
  await expect(page.getByRole('button', {name: /Seraf получил 10 BC/})).toBeVisible();
  await page.goto('/?scenario=reward-received&session=reward-second#/wallet');
  await expect(page.getByRole('button', {name: /Квитанция награды/})).toContainText('+10 BC');
  await page.getByRole('button', {name: /Квитанция награды/}).click();
  await expect(page.getByText('BX-R-209')).toBeVisible();
});

test('returns from the uncertain bot wallet to the same reward', async ({page}) => {
  await page.goto('/?scenario=reward-unknown&session=reward-back#/owner/bots/telegram-1001/rewards/reward-208');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Последний подтверждённый баланс')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем награду'})).toBeVisible();
  await expect(page.getByText('BX-R-208')).toBeVisible();
});

test('wallet actions are available and back returns to profile', async ({page}) => {
  await page.goto('/?scenario=reward-received&session=reward-wallet-back#/wallet');
  await expect(page.getByRole('button', {name: /История операций/})).toBeEnabled();
  await expect(page.getByRole('button', {name: 'Перевести BC'})).toBeEnabled();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/profile$/);
});

test('shows the reward time and previous daily total in history', async ({page}) => {
  await page.goto('/?scenario=reward-received&session=reward-history-details#/owner/bots/telegram-1001/rewards/history');
  await expect(page.getByRole('button', {name: /Seraf · 50 BC/})).toContainText('11:05');
  await expect(page.getByText('До этой награды выдано 450 BC.')).toBeVisible();
});

test('shows the latest reward time in the bot budget', async ({page}) => {
  await page.goto('/?scenario=reward-received&session=reward-time-bot#/owner/bots/telegram-1001/rewards');
  await expect(page.getByRole('button', {name: /Seraf получил 50 BC/})).toContainText('Последняя награда · 11:05');
});

test('shows the reward date and time in the recipient wallet', async ({page}) => {
  await page.goto('/?scenario=reward-received&session=reward-time-user#/wallet');
  await expect(page.getByRole('button', {name: /Квитанция награды/})).toContainText('+50 BC · Сегодня, 11:05');
});

test('identifies the bot on the next reward form', async ({page}) => {
  await page.goto('/?scenario=reward-next&session=reward-next-bot#/owner/bots/telegram-1001/rewards/new');
  await expect(page.getByRole('heading', {name: 'Новая награда'})).toBeVisible();
  await expect(page.getByText('QuestBot', {exact: true})).toBeVisible();
});
