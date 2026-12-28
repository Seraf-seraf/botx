import {expect, test} from '@playwright/test';
import {slide} from './slide';

test('pauses and resumes the selected market while keeping the result across reload', async ({page}) => {
  await page.goto('/?scenario=admin-market-lifecycle&session=market-lifecycle#/admin');
  await page.getByRole('link', {name: /Рынки/}).click();
  await page.getByLabel('Поиск').fill('QuestBot');
  await page.getByRole('link', {name: /QuestBot · QST/}).click();
  await page.getByRole('button', {name: 'Приостановить торги'}).click();
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByText('Укажи причину приостановки')).toBeVisible();
  await page.getByLabel('Причина').fill('Проверка рыночных условий');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Приостановить', exact: true}).click();
  await expect(page.getByText('BX-A-210')).toBeVisible();
  await page.getByRole('button', {name: /QuestBot · QST/}).click();
  await expect(page.getByText('Активы и история держателей сохранены.')).toBeVisible();
  await page.goto('/?scenario=admin-market-lifecycle&session=market-lifecycle#/asset/QST/buy');
  await expect(page.getByText('Торги приостановлены')).toBeVisible();
  await page.goto('/?scenario=admin-market-lifecycle&session=market-lifecycle#/admin/markets/QST');
  await page.reload();
  await page.getByRole('button', {name: 'Возобновить торги'}).click();
  await page.getByLabel('Причина').fill('Проверка завершена');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Возобновить', exact: true}).click();
  await expect(page.getByText('BX-A-213')).toBeVisible();
  await page.goto('/?scenario=admin-market-lifecycle&session=market-lifecycle#/admin/audit');
  await page.getByRole('link', {name: /BX-A-210/}).click();
  await expect(page.getByText('Приостановлен', {exact: true})).toBeVisible();
  await page.goto('/?scenario=admin-market-lifecycle&session=market-lifecycle#/asset/QST/buy');
  await expect(page.getByText('Торги приостановлены')).toHaveCount(0);
});

test('supports keyboard, Telegram Back and narrow and wide layouts', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  await page.goto('/?scenario=admin-market-lifecycle&session=market-controls#/admin/markets/QST');
  await page.getByRole('button', {name: 'Приостановить торги'}).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Причина').fill('Тестовая причина');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
  await expect(page.getByLabel('Причина')).toHaveValue('Тестовая причина');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    const size = await page.locator('main').evaluate((element) => ({scroll: element.scrollWidth, client: element.clientWidth}));
    expect(size.scroll).toBe(size.client);
    await expect(page.getByRole('button', {name: 'Продолжить'})).toBeVisible();
  }
});

test('animates forward and back transitions and respects reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=admin-market-lifecycle&session=market-motion#/admin/markets/QST');
  const forward = await slide(page, 'main section', () => page.getByRole('button', {name: 'Приостановить торги'}).click());
  expect(forward.duration).toBeCloseTo(0.22);
  expect(forward.frames[0]).toBe('translate(16px)');
  const back = await slide(page, 'main section', () => page.getByRole('button', {name: 'Назад'}).click());
  expect(back.duration).toBeCloseTo(0.18);
  expect(back.frames[0]).toBe('translate(-16px)');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Приостановить торги'}).click();
  await expect(page.locator('main section')).toHaveCSS('animation-name', 'none');
});

test('returns to administration from both results and shows the resume confirmation and receipt in design order', async ({page}) => {
  await page.goto('/?scenario=admin-market-lifecycle&session=market-result-back#/admin/markets/QST');
  await page.getByRole('button', {name: 'Приостановить торги'}).click();
  await page.getByLabel('Причина').fill('Проверка');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Приостановить', exact: true}).click();
  await expect(page.getByText('BX-A-210')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
  await page.goto('/?scenario=admin-market-lifecycle&session=market-result-back#/admin/markets/QST');
  await page.getByRole('button', {name: 'Возобновить торги'}).click();
  await page.getByLabel('Причина').fill('Проверка завершена');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await expect(page.getByRole('button', {name: 'Назад'})).toHaveCount(1);
  await page.getByRole('button', {name: 'Возобновить', exact: true}).click();
  await expect(page.getByText('BX-A-213')).toBeVisible();
  const labels = page.locator('main section').getByText(/^(Администратор|Причина|Время)$/);
  await expect(labels).toHaveText(['Администратор', 'Причина', 'Время']);
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
});
