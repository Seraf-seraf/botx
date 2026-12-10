import {expect, test} from '@playwright/test';

test('a saved player vote is reflected in the administrator view after reload', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?session=v010-vote-journey#/asset/QST/vote');
  await page.getByRole('button', {name: '4', exact: true}).click();
  await page.getByRole('button', {name: 'Оценить'}).click();
  await expect(page.getByRole('heading', {name: 'Оценка сохранена'})).toBeVisible();
  await page.goto('/?session=v010-vote-journey#/admin/votes/QST');
  const ownVote = page.getByRole('link', {name: /@seraf/});
  await expect(ownVote).toContainText('4');
  await page.reload();
  await ownVote.click();
  await expect(page.getByText('4 из 5')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Исключить голос'})).toHaveCount(0);
});

test('history remains usable with Telegram Back and at supported widths', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({width, height: 844});
    await page.goto(`/?scenario=market-delisted&session=history-${width}#/asset/QST/history`);
    await expect(page.getByRole('heading', {name: 'Мои сделки · QST'})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByText(/Акция исключена из торгов/)).toBeVisible();
  }
});
