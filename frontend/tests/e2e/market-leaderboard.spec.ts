import {expect, test} from '@playwright/test';

test('sort, search and return preserve market query', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?session=leaderboard#/');
  const list = page.getByRole('region', {name: 'Акции ботов'});
  await expect(list.locator('li').first()).toContainText('NekoBot');
  await page.getByRole('button', {name: /Сортировка/}).click();
  await expect(list.locator('li').first()).toContainText('Muse AI');
  await page.getByRole('button', {name: 'Сделки'}).click();
  await page.getByRole('button', {name: /Сортировка/}).click();
  await expect(list.locator('li').first()).toContainText('QuestBot');
  await page.getByRole('button', {name: 'Голоса'}).click();
  await expect(list.locator('li').first()).toContainText('QuestBot');
  await page.getByRole('searchbox').fill('Quest');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('link', {name: /Показатели акции/}).click();
  await expect(page.getByRole('region', {name: 'Рынок'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('searchbox')).toHaveValue('Quest');
  await expect(page.getByRole('button', {name: 'Голоса'})).toHaveAttribute('aria-pressed', 'true');
});

test('vote errors do not block price and trade tops', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?scenario=market-votes-error&session=leaderboard-error#/');
  await expect(page.getByRole('link', {name: /QuestBot/})).toBeVisible();
  await page.getByRole('button', {name: 'Голоса'}).click();
  await expect(page.getByRole('heading', {name: 'Не удалось загрузить оценки'})).toBeVisible();
  await page.getByRole('button', {name: 'Сделки'}).click();
  await expect(page.getByRole('link', {name: /QuestBot/})).toBeVisible();
  await page.getByRole('button', {name: 'Голоса'}).click();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByRole('link', {name: /QuestBot/})).toBeVisible();
});

test('shows the empty rating when no bot has enough votes', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?scenario=market-votes-empty&session=leaderboard-empty#/?sort=votes');
  const list = page.getByRole('region', {name: 'Акции ботов'});
  await expect(list.getByRole('link', {name: /QuestBot/})).toBeVisible();
  await expect(list.getByRole('link', {name: /QuestBot/})).toContainText('—');
  await page.getByRole('button', {name: 'Цена'}).click();
  await expect(page.getByRole('link', {name: /QuestBot/})).toBeVisible();
});
