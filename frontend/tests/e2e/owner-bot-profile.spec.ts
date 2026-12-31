import {expect, test} from '@playwright/test';

test('keeps QuestBot editing context, submits and reloads pending metadata', async ({page}) => {
  await page.goto('/?scenario=owner-bot-active&session=profile-edit#/owner/bots');
  await page.getByRole('link', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: 'Изменить сведения'}).click();
  await page.getByLabel('Описание').fill('Новая версия описания');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('button', {name: 'Выйти без сохранения'})).toBeVisible();
  await page.getByRole('button', {name: 'Продолжить редактирование'}).click();
  await expect(page.getByLabel('Описание')).toHaveValue('Новая версия описания');
  await page.getByRole('button', {name: 'Отправить изменения'}).click();
  await expect(page.getByText('Изменения отправлены')).toBeVisible();
  await page.getByRole('button', {name: 'К боту'}).click();
  await expect(page.getByText('Сведения на проверке')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Сведения на проверке')).toBeVisible();
});

test('shows paused history and archive without delisting actions', async ({page}) => {
  await page.goto('/?scenario=owner-bot-paused&session=profile-paused#/owner/bots/telegram-1001');
  await expect(page.getByText('Торги приостановлены')).toBeVisible();
  await page.getByRole('button', {name: /История выпуска/}).click();
  await expect(page.getByText('Первичное размещение')).toBeVisible();
  await page.goto('/?scenario=owner-bot-archived&session=profile-archived#/owner/bots/telegram-archive');
  await expect(page.getByText('Исключён из листинга')).toBeVisible();
  await expect(page.getByText('ARCH', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: /Исключить|Делистинг/})).toHaveCount(0);
  await page.getByRole('button', {name: 'История операций'}).click();
  await expect(page.getByRole('heading', {name: 'История операций бота'})).toBeVisible();
  await expect(page.getByText('Операций пока нет')).toBeVisible();
  await page.reload();
  await page.getByRole('link', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Архив бота'})).toBeVisible();
});

test('connections preserve bot identity and return to its connections', async ({page}) => {
  await page.goto('/?scenario=owner-bot-active&session=connections#/owner/bots/telegram-1001/connections');
  await page.getByRole('button', {name: /HTTP API/}).click();
  await expect(page.getByText('QuestBot', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Подключения'})).toBeVisible();
  await page.getByRole('button', {name: /MCP/}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('heading', {name: 'Подключения'})).toBeVisible();
});

test('owner history shows operations of the selected bot wallet after reload', async ({page}) => {
  await page.goto('/?scenario=admin-activity&session=owner-history#/owner/bots/telegram-1001/history');
  await expect(page.getByRole('heading', {name: 'История операций бота'})).toBeVisible();
  await expect(page.getByText('Награда · 100 BC')).toBeVisible();
  await expect(page.getByText('Отправлено').first()).toBeVisible();
  await page.reload();
  await expect(page.getByText('Награда · 100 BC')).toBeVisible();
  await page.goto('/?scenario=admin-activity&session=owner-history#/owner/bots/not-owned/history');
  await expect(page.getByRole('alert')).toHaveText('История не найдена');
});

test('public card keeps published description after submitting metadata', async ({page}) => {
  await page.goto('/?scenario=owner-bot-active&session=public#/owner/bots/telegram-1001/edit');
  await page.getByLabel('Описание').fill('Новое описание на проверке');
  await page.getByRole('button', {name: 'Отправить изменения'}).click();
  await expect(page.getByText('Изменения отправлены')).toBeVisible();
  await page.goto('/?scenario=owner-bot-active&session=public#/asset/QST');
  await expect(page.getByText('Квесты и приключения в Telegram.', {exact: false})).toBeVisible();
  await expect(page.getByText('Новое описание на проверке')).toHaveCount(0);
});

test('supports responsive layout, keyboard and Telegram Back with both motion settings', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram = {WebApp: {platform:'android', ready(){}, expand(){}, onEvent(){}, offEvent(){}, BackButton:{show(){}, hide(){}, onClick(fn){window.backClick=fn}, offClick(){}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.emulateMedia({reducedMotion: width === 390 ? 'no-preference' : 'reduce'});
    await page.goto(`/?scenario=owner-bot-active&session=responsive-${width}#/owner/bots/telegram-1001`);
    const edit = page.getByRole('button', {name: 'Изменить сведения'});
    await edit.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', {name: 'Сведения о боте'})).toBeVisible();
    await page.getByLabel('Описание').fill('Изменённый текст');
    await page.evaluate(() => (window as unknown as {backClick: () => void}).backClick());
    await expect(page.getByRole('button', {name: 'Выйти без сохранения'})).toBeVisible();
    await page.getByRole('button', {name: 'Продолжить редактирование'}).click();
    await expect(page.getByLabel('Описание')).toHaveValue('Изменённый текст');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    if (width !== 390) expect(await page.locator('main').evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  }
});

test('cancel exits directly even after editing while Back asks to preserve changes', async ({page}) => {
  await page.goto('/?scenario=owner-bot-active&session=cancel-review#/owner/bots/telegram-1001/edit');
  await page.getByLabel('Описание').fill('Изменение');
  await page.getByRole('button', {name: 'Отменить'}).click();
  await expect(page.getByRole('heading', {name: 'QuestBot'})).toBeVisible();
  await page.getByRole('button', {name: 'Изменить сведения'}).click();
  await expect(page.getByLabel('Описание')).not.toHaveValue('Изменение');
});

test('newly listed StudyBot retains submitted metadata and original issuance', async ({page}) => {
  await page.goto('/?scenario=listing-review-ready&session=study-listed#/owner/applications/study-bot/review');
  await page.getByRole('button', {name: 'Отправить заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
  await page.goto('/?scenario=listing-review-ready&session=study-listed#/admin/listings/study-bot');
  await page.getByLabel('Начальная цена акции').fill('123');
  await page.getByLabel('Количество акций').fill('456');
  await page.getByRole('button', {name: 'Одобрить листинг'}).click();
  await page.getByRole('button', {name: 'Разместить акции'}).click();
  await page.goto('/?scenario=listing-review-ready&session=study-listed#/owner/bots/telegram-1002');
  await page.getByRole('button', {name: 'Параметры листинга'}).click();
  await expect(page.getByText('123 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('456 акций').first()).toBeVisible();
  await expect(page.getByText('STUDY', {exact: true})).toBeVisible();
  await expect(page.getByText('56 088 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('Первичное размещение')).toBeVisible();
  await page.reload();
  await expect(page.getByText('56 088 BC', {exact: true})).toBeVisible();
  await expect(page.getByText('STUDY', {exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Изменить сведения'}).click();
  await expect(page.getByLabel('Описание')).toHaveValue(/Помогает готовиться/);
  await page.reload();
  await expect(page.getByLabel('Название')).toHaveValue('StudyBot');
});

test('owner bot profile transitions follow navigation direction and honour reduced motion', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.goto('/?scenario=owner-bot-active&session=motion-review#/owner/bots/telegram-1001');
  await page.getByRole('button', {name: 'Изменить сведения'}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.18s');
  await page.getByLabel('Описание').fill('Изменение');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.18s');
  await page.getByRole('button', {name: 'Продолжить редактирование'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'Отправить изменения'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-duration', '0.22s');
  await page.getByRole('button', {name: 'К боту'}).click();
  await page.getByRole('button', {name: /Параметры листинга/}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
  await expect(page.locator('main')).toHaveCSS('animation-duration', '0.18s');
  await page.getByRole('button', {name: /Подключения/}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main')).toHaveAttribute('data-transition', 'back');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.getByRole('button', {name: 'Статус изменений'}).click();
  await expect(page.locator('main')).toHaveCSS('animation-name', 'none');
  await page.goto('/?scenario=owner-bot-active&session=motion-reduced#/owner/bots/telegram-1001/edit');
  await page.getByLabel('Описание').fill('Изменение');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.locator('main > section')).toHaveCSS('animation-name', 'none');
});

test('shows the owner that a market is restricted to sales', async ({page}) => {
  await page.goto('/?scenario=admin-delist-holders&session=owner-sell-only#/admin/markets/QST/delist');
  await page.getByLabel('Причина').fill('Прекращение поддержки');
  await page.getByRole('button', {name: 'Оставить только продажи'}).click();
  await page.getByRole('button', {name: 'Подтвердить'}).click();
  await expect(page.getByRole('heading', {name: 'Изменение сохранено'})).toBeVisible();
  await page.goto('/?scenario=admin-delist-holders&session=owner-sell-only#/owner/bots/telegram-1001');
  await expect(page.getByText('Только продажа', {exact: true})).toBeVisible();
  await expect(page.getByText('Торги открыты', {exact: true})).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Только продажа', {exact: true})).toBeVisible();
});
