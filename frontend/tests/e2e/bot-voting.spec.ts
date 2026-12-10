import {expect, test} from '@playwright/test';

test('vote is saved, replaced and restored after reload', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?session=vote-cycle#/asset/QST/vote');
  const submit = page.getByRole('button', {name: 'Оценить'});
  await expect(submit).toBeDisabled();
  await page.getByRole('button', {name: '5', exact: true}).click();
  await submit.click();
  await expect(page.getByRole('button', {name: 'Сохраняем…'})).toBeDisabled();
  await expect(page.getByRole('heading', {name: 'Оценка сохранена'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', {name: '5', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', {name: '4', exact: true}).click();
  await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Оценка сохранена'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', {name: '4', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(/20 оценок/)).toBeVisible();
});

test('save error leaves the previous vote unchanged', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?scenario=vote-save-error&session=vote-error#/asset/QST/vote');
  await page.getByRole('button', {name: '5', exact: true}).click();
  await page.getByRole('button', {name: 'Оценить'}).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', {name: 'Повторить'}).click();
  await expect(page.getByRole('heading', {name: 'Оценка сохранена'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', {name: '5', exact: true})).toHaveAttribute('aria-pressed', 'true');
});

test('low count has no published score and pending fixture retains the saved choice', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: ''}));
  await page.goto('/?scenario=vote-low-count&session=vote-low#/asset/QST/vote');
  await expect(page.getByText('—', {exact: true})).toBeVisible();
  await expect(page.getByText('2 оценки')).toBeVisible();
  await page.goto('/?scenario=vote-pending&session=vote-pending#/asset/QST/vote');
  await expect(page.getByRole('button', {name: '5', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('20 оценок')).toBeVisible();
});
