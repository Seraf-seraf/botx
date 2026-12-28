import {expect, test} from '@playwright/test';

test('wallet history shows operation direction and survives reload', async ({page}) => {
  await page.addInitScript(() => {
    const make = (requestId: string, kind: string, sourceWalletId: string, destinationWalletId: string, amountMinor: number, feeMinor: number) => {
      const parameters = {requestId, kind, initiatorId: 'user', sourceWalletId, destinationWalletId, amountMinor, feeMinor};
      return {id: requestId, date: 1_795_340_000_000, amount: amountMinor, ...parameters,
        debitMinor: amountMinor + feeMinor, createdAt: 1_795_340_000_000, status: 'confirmed', result: 'confirmed',
        fingerprint: JSON.stringify([kind, 'user', sourceWalletId, destinationWalletId, amountMinor, feeMinor]), parameters};
    };
    localStorage.setItem('botx.demo.v2', JSON.stringify({version: 2, revision: 3, balance: 328_000, holdings: {}, claimedOn: null,
      operations: [make('out', 'transfer', 'user', 'bot', 200, 10), make('in', 'reward', 'bot', 'user', 100, 0),
        make('emission', 'emission', 'system', 'user', 300, 0), make('adjustment', 'adjustment', 'user', 'bot', 400, 0)],
      extras: {wallets: {totalSupply: 500_000, balances: {bot: 1000, system: 500}}}}));
  });
  await page.goto('/#/balance');
  await expect(page.getByRole('listitem').filter({hasText: 'Перевод'})).toContainText('−2,1 BC');
  await expect(page.getByRole('listitem').filter({hasText: 'Награда'})).toContainText('+1 BC');
  await expect(page.getByRole('listitem').filter({hasText: 'Эмиссия'})).toContainText('+3 BC');
  await expect(page.getByRole('listitem').filter({hasText: 'Корректировка'})).toContainText('−4 BC');
  await page.reload();
  await expect(page.getByRole('listitem').filter({hasText: 'Перевод'})).toContainText('−2,1 BC');
  await expect(page.getByText('Продажа undefined')).toHaveCount(0);
});

test('without browser locks, shared account writes fail safely while scenarios remain usable', async ({browser}) => {
  const context = await browser.newContext();
  await context.addInitScript(() => { Object.defineProperty(navigator, 'locks', {configurable: true, value: undefined}); });
  const first = await context.newPage();
  const second = await context.newPage();
  await Promise.all([first.goto('/#/balance'), second.goto('/#/balance')]);
  await Promise.all([first.getByRole('button', {name: /Ежедневный бонус/}).click(), second.getByRole('button', {name: /Ежедневный бонус/}).click()]);
  await expect(first.getByText('Не удалось сохранить бонус. Попробуйте ещё раз.')).toBeVisible();
  await expect(second.getByText('Не удалось сохранить бонус. Попробуйте ещё раз.')).toBeVisible();
  expect(await first.evaluate(() => localStorage.getItem('botx.demo.v2'))).toBeNull();
  await first.goto('/?scenario=wallet-ledger-ready&session=lock-test#/balance');
  await first.getByRole('button', {name: /Ежедневный бонус/}).click();
  await expect(first.getByRole('button', {name: /Бонус получен/})).toBeDisabled();
  await context.close();
});

test('browser locks serialize simultaneous account writes across tabs', async ({browser}) => {
  const context = await browser.newContext();
  const first = await context.newPage();
  const second = await context.newPage();
  await Promise.all([first.goto('/#/balance'), second.goto('/#/balance')]);
  expect(await first.evaluate(() => Boolean(navigator.locks))).toBe(true);
  await first.evaluate(() => {
    const state = window as Window & {lockHeld?: boolean; releaseLock?: () => void};
    void navigator.locks.request('botx.demo.v2', async () => {
      state.lockHeld = true;
      await new Promise<void>((resolve) => { state.releaseLock = resolve; });
    });
  });
  await first.waitForFunction(() => (window as Window & {lockHeld?: boolean}).lockHeld === true);
  await Promise.all([first.getByRole('button', {name: /Ежедневный бонус/}).click(), second.getByRole('button', {name: /Ежедневный бонус/}).click()]);
  await expect.poll(async () => first.evaluate(async () => (await navigator.locks.query()).pending?.filter((lock) => lock.name === 'botx.demo.v2').length)).toBe(2);
  await first.evaluate(() => (window as typeof window & {releaseLock: () => void}).releaseLock());
  await expect.poll(async () => first.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2') ?? '{}').operations?.filter((item: {id: string}) => item.id.startsWith('bonus-')).length)).toBe(1);
  await expect(first.getByRole('button', {name: /Бонус получен/})).toBeDisabled();
  await expect(second.getByRole('button', {name: /Бонус получен/})).toBeDisabled();
  const saved = await first.evaluate(() => JSON.parse(localStorage.getItem('botx.demo.v2') ?? '{}').balance);
  expect(saved).toBe(338_000);
  await context.close();
});
