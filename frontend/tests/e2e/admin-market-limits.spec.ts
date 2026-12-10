import {expect, test} from '@playwright/test';

test('edits a market limit, confirms it and preserves it after reload', async ({page}) => {
  await page.goto('/?scenario=admin-market-limits&session=limits-success#/admin/markets/QST');
  await page.getByRole('link', {name: /Торговые ограничения/}).click();
  await expect(page.getByText('5 000 BC')).toBeVisible();
  await page.getByLabel('Максимум сделки').fill('10000');
  await page.getByLabel('Причина').fill('Обновление торгового лимита');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('heading', {name: 'Подтвердите ограничения'})).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Событие BX-A-211')).toBeVisible();
  await page.reload();
  await expect(page.getByText('10 000 BC')).toBeVisible();
});

test('shows conflict and reloads the latest limit without losing the reason', async ({page}) => {
  await page.goto('/?scenario=admin-market-limits&session=limits-conflict#/admin/markets/QST/limits');
  await page.getByLabel('Максимум сделки').fill('10000');
  await page.getByLabel('Причина').fill('Обновление торгового лимита');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Событие BX-A-211')).toBeVisible();
  await page.reload();
  await page.getByLabel('Максимум сделки').fill('12000');
  await page.getByLabel('Причина').fill('Новая причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate(() => {
    const key = 'botx.scenario.limits-conflict';
    const account = JSON.parse(sessionStorage.getItem(key)!);
    account.revision += 1;
    const market = account.extras.admin.markets.find((item: {symbol: string}) => item.symbol === 'QST');
    market.revision += 1;
    market.maxOrderGrossMinor = 1_100_000;
    sessionStorage.setItem(key, JSON.stringify(account));
  });
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByRole('heading', {name: 'Данные изменились'})).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.limits-conflict')!).extras.admin.auditEvents.filter((event: {id: string}) => event.id === 'BX-A-212').length)).toBe(0);
  await page.getByRole('button', {name: 'Обновить'}).click();
  await expect(page.getByText('11 000 BC')).toBeVisible();
  await expect(page.getByLabel('Причина')).toHaveValue('Новая причина');
});

test('rejects a purchase above the saved gross limit without changing the balance', async ({page}) => {
  await page.goto('/?scenario=admin-market-limits&session=limits-trade#/admin/markets/QST/limits');
  await page.getByLabel('Максимум сделки').fill('10000');
  await page.getByLabel('Причина').fill('Обновление торгового лимита');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Событие BX-A-211')).toBeVisible();
  const balance = await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.limits-trade')!).balance);
  await page.goto('/?scenario=admin-market-limits&session=limits-trade#/asset/QST/buy');
  await page.getByRole('spinbutton').fill('41');
  await expect(page.getByRole('button', {name: /Купить 41/})).toBeDisabled();
  await expect(page.getByText('Превышен лимит стоимости сделки. Уменьшите количество акций.')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.scenario.limits-trade')!).balance)).toBe(balance);
});

test('supports keyboard, Telegram Back and narrow and wide layouts', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-market-limits&session=limits-controls#/admin/markets/QST/limits');
  await page.getByLabel('Максимум сделки').fill('10000');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Продолжить'}).focus();
  await page.keyboard.press('Enter');
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByLabel('Причина')).toHaveValue('Причина');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(size.scroll).toBe(size.client);
    await expect(page.getByRole('button', {name: 'Продолжить'})).toBeVisible();
  }
});

test('transitions in both directions and respects reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-market-limits&session=limits-motion#/admin/markets/QST/limits');
  await page.getByLabel('Максимум сделки').fill('10000');
  await page.getByLabel('Причина').fill('Причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Назад', exact: true}).last().click();
  await expect(page.locator('main section')).toHaveCSS('animation-duration', '0.18s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-name', 'none');
});

test('preserves hundredths at large safe integer amounts after saving and re-entry', async ({page}) => {
  await page.goto('/?scenario=admin-market-limits&session=limits-precision#/admin/markets/QST/limits');
  await page.getByLabel('Максимум сделки').fill('80000000000000.01');
  await page.getByLabel('Причина').fill('Точный лимит');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText(/80\s000\s000\s000\s000,01 BC/)).toBeVisible();
  await page.getByRole('button', {name: 'Сохранить'}).click();
  await expect(page.getByText('Ограничения сохранены')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Максимум сделки')).toHaveValue('80000000000000.01');
  await expect(page.getByText(/80\s000\s000\s000\s000,01 BC/)).toBeVisible();
});
