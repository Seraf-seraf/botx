import {expect, test} from '@playwright/test';

test('profile, QuestBot filter, article and history retain context', async ({page}) => {
  await page.goto('/?scenario=expansion-publication-cycle&session=news-journey#/profile');
  await page.getByRole('link', {name: 'Новости'}).click();
  await page.getByRole('button', {name: /Все боты/}).click();
  await page.getByRole('dialog').getByLabel('Поиск').fill('Quest');
  await page.getByRole('dialog').getByRole('button', {name: /QuestBot/}).click();
  await page.getByRole('button', {name: 'Патчноуты'}).click();
  await page.getByRole('heading', {name: 'Встречайте командные квесты'}).click();
  await expect(page.getByText('Версия 2.4')).toBeVisible();
  await page.getByRole('button', {name: /История изменений/}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByText('Версия 2.4')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Отписаться от QuestBot'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page.getByRole('button', {name: 'Патчноуты'})).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.getByRole('button', {name: 'Патчноуты'})).toHaveAttribute('aria-pressed', 'true');
  expect(new URL(page.url()).searchParams.get('session')).toBe('news-journey');
});

test('owner creates StudyBot and resubmits the same application after return', async ({page}) => {
  await page.goto('/?scenario=expansion-owner-cycle&session=owner-journey#/profile');
  await page.getByRole('link', {name: 'Мои боты'}).click();
  await page.getByRole('button', {name: 'Добавить бота'}).click();
  await page.getByLabel('Telegram username').fill('@study_helper_bot');
  await page.getByLabel('Название', {exact: true}).fill('StudyBot');
  await page.getByLabel('Описание').fill('Помогает учиться');
  await page.getByLabel('Категория').selectOption('Образование');
  await page.getByLabel('Ссылка', {exact: false}).fill('t.me/study_helper_bot');
  await page.getByLabel('Контакт для связи').fill('@alexey_m');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await page.getByRole('button', {name: 'Запросить проверку'}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await page.getByRole('button', {name: 'Проверить заявку'}).click();
  const applicationId = page.url().match(/applications\/([^/]+)\/review/)?.[1];
  expect(applicationId).toBeTruthy();
  await page.getByRole('button', {name: 'Отправить заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
  await page.goto(`/?scenario=expansion-owner-cycle&session=owner-journey#/admin/listings/${applicationId}`);
  await page.getByRole('button', {name: 'Вернуть на доработку'}).click();
  await page.getByLabel('Причина').fill('Уточните возможности бота');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Вернуть заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка возвращена'})).toBeVisible();
  await page.goto(`/?scenario=expansion-owner-cycle&session=owner-journey#/owner/applications/${applicationId}/status`);
  await expect(page.getByText('Уточните возможности бота')).toBeVisible();
  await page.getByRole('button', {name: 'Исправить заявку'}).click();
  await page.getByLabel('Описание').fill('Исправленное описание');
  await page.getByRole('button', {name: 'Продолжить', exact: true}).click();
  await page.getByRole('button', {name: 'Отправить заявку'}).click();
  await expect(page.getByRole('heading', {name: 'Заявка отправлена'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('На рассмотрении', {exact: true})).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`applications/${applicationId}/status`));
});

test('owner creates December publication and admin approves it in same session', async ({page}) => {
  await page.goto('/?scenario=expansion-publication-cycle&session=publication-journey#/owner/bots/telegram-1001');
  await page.getByRole('button', {name: /Публикации/}).click();
  await page.getByRole('button', {name: 'Написать публикацию'}).click();
  await page.getByRole('button', {name: 'Обновление'}).click();
  await page.getByRole('button', {name: /Патчноут/}).click();
  await page.getByLabel('Заголовок').fill('Новые маршруты декабря');
  await page.getByLabel('Текст', {exact: true}).fill('Три зимних маршрута откроются 1 декабря.');
  await page.getByLabel('Версия').fill('2.5');
  await page.getByRole('button', {name: 'Предпросмотр'}).click();
  await page.getByRole('button', {name: 'Отправить на проверку'}).click();
  await expect(page.getByRole('heading', {name: 'На проверке'})).toBeVisible();
  await page.goto('/?scenario=expansion-publication-cycle&session=publication-journey#/admin/publications');
  await page.getByRole('button', {name: /Новые маршруты декабря/}).click();
  await page.getByRole('button', {name: 'Одобрить', exact: true}).click();
  await page.getByLabel('Причина').fill('Материал соответствует правилам');
  await page.getByRole('button', {name: 'Подтвердить', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Публикация одобрена'})).toBeVisible();
  await page.getByRole('button', {name: /Открыть публикацию/}).click();
  await expect(page.getByText('Версия 2.5')).toBeVisible();
  await page.goto('/?scenario=expansion-publication-cycle&session=publication-journey#/news');
  await page.getByRole('heading', {name: 'Встречайте командные квесты'}).click();
  await expect(page.getByText('Версия 2.4')).toBeVisible();
  await page.getByRole('button', {name: /История изменений/}).click();
  await expect(page.getByText('Версия', {exact: true})).toHaveCount(2);
});

test('transfer and reward share balances, history and a fresh transfer form', async ({page}) => {
  await page.goto('/?scenario=expansion-wallet-cycle&session=wallet-journey#/wallet');
  await expect(page.getByText('3 280 BC')).toBeVisible();
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('250');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Перевести 251,25 BC'}).click();
  await expect(page.getByText('3 028,75 BC')).toBeVisible();
  await page.goto('/?scenario=expansion-wallet-cycle&session=wallet-journey#/owner/bots/telegram-1001/rewards/new');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выдать 50 BC'}).click();
  await expect(page.getByRole('heading', {name: 'Награда выдана'})).toBeVisible();
  await page.goto('/?scenario=expansion-wallet-cycle&session=wallet-journey#/wallet');
  await expect(page.getByText('3 078,75 BC')).toBeVisible();
  await page.reload();
  await expect(page.getByText('3 078,75 BC')).toBeVisible();
  await page.getByRole('button', {name: /История операций/}).click();
  await expect(page.getByRole('button', {name: /Марии.*251,25 BC/})).toBeVisible();
  await expect(page.getByRole('button', {name: /Награда от QuestBot.*50 BC/})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: /Новый перевод|Перевести BC/}).click();
  await expect(page.getByLabel('Получатель получит')).toHaveValue('');
  await expect(page.getByText('3 078,75 BC')).toBeVisible();
});

test('market pause and resume apply to the user while preserving account history', async ({page}) => {
  await page.goto('/?scenario=expansion-wallet-cycle&session=market-journey#/admin/markets/QST');
  await page.getByRole('button', {name: 'Приостановить торги'}).click();
  await page.getByLabel('Причина').fill('Проверка рыночных условий');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Приостановить', exact: true}).click();
  await page.goto('/?scenario=expansion-wallet-cycle&session=market-journey#/asset/QST/buy');
  await expect(page.getByText('Торги приостановлены')).toBeVisible();
  await page.goto('/?scenario=expansion-wallet-cycle&session=market-journey#/admin/markets/QST');
  await page.getByRole('button', {name: 'Возобновить торги'}).click();
  await page.getByLabel('Причина').fill('Проверка завершена');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Возобновить', exact: true}).click();
  await page.goto('/?scenario=expansion-wallet-cycle&session=market-journey#/asset/QST/buy');
  await expect(page.getByText('Торги приостановлены')).toHaveCount(0);
  await page.goto('/?scenario=expansion-wallet-cycle&session=market-journey#/balance');
  await expect(page.getByText('3 280 BC').first()).toBeVisible();
});

test('connected news supports keyboard, Telegram Back and required widths', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram={WebApp:{platform:'android',ready(){},expand(){},onEvent(){},offEvent(){},BackButton:{show(){},hide(){},onClick(fn){window.backClick=fn},offClick(){}}}};`}));
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await page.emulateMedia({reducedMotion: width === 390 ? 'no-preference' : 'reduce'});
    await page.goto(`/?scenario=expansion-publication-cycle&session=layout-${width}#/news/bots/QST?category=patchnotes`);
    const article = page.getByRole('link', {name: /Встречайте командные квесты/});
    await article.focus();
    await expect(article).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Версия 2.4')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('button', {name: /История изменений/}).click();
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
    await expect(page.getByText('Версия 2.4')).toBeVisible();
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
    await expect(page.getByRole('button', {name: 'Патчноуты'})).toHaveAttribute('aria-pressed', 'true');
  }
});

test('profile and balance expose the existing admin and wallet entries', async ({page}) => {
  await page.goto('/?scenario=expansion-wallet-cycle&session=entry-journey#/profile');
  await page.getByRole('link', {name: 'Администрирование'}).click();
  await expect(page).toHaveURL(/#\/admin$/);
  await page.goto('/?scenario=expansion-wallet-cycle&session=entry-journey#/balance');
  await page.getByRole('button', {name: 'Переводы и награды'}).click();
  await expect(page).toHaveURL(/#\/wallet\/history/);
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

test('wallet Back returns to balance after reload with and without a reward', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `
    const BackButton = {
      isVisible: false,
      show() { this.isVisible = true; },
      hide() { this.isVisible = false; },
      onClick(handler) { window.backClick = handler; },
      offClick(handler) { if (window.backClick === handler) delete window.backClick; },
    };
    window.Telegram = {WebApp: {platform: 'android', BackButton}};
  `}));
  const pressTelegramBack = async (): Promise<void> => {
    await expect.poll(() => page.evaluate(() => (
      (window as Window & {Telegram?: {WebApp: {BackButton: {isVisible: boolean}}}})
        .Telegram?.WebApp.BackButton.isVisible
    ))).toBe(true);
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
  };
  for (const scenario of ['wallet-after-reward', 'wallet-history-empty']) {
    await page.goto(`/?scenario=${scenario}&session=wallet-origin-${scenario}#/balance`);
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await expect(page).toHaveURL(/#\/wallet$/);
    await page.reload();
    await pressTelegramBack();
    await expect(page).toHaveURL(/#\/balance$/);
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await expect(page).toHaveURL(/#\/wallet$/);
    await pressTelegramBack();
    await expect(page).toHaveURL(/#\/balance$/);
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await expect(page).toHaveURL(/#\/wallet$/);
    await page.goBack();
    await expect(page).toHaveURL(/#\/balance$/);
  }
});

test('direct wallet entry keeps its existing fallback for rewarded and ordinary accounts', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=direct-reward#/wallet');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/profile$/);
  await page.goto('/?scenario=wallet-history-empty&session=direct-empty#/wallet');
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

test('wallet history and receipt retain balance origin across reload and Telegram Back', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `window.Telegram={WebApp:{platform:'android',ready(){},expand(){},onEvent(){},offEvent(){},BackButton:{show(){},hide(){},onClick(fn){window.backClick=fn},offClick(){}}}};`}));
  for (const [scenario, receipt] of [['wallet-after-reward', /Награда от QuestBot/], ['wallet-after-transfer', /Марии/]] as const) {
    await page.goto(`/?scenario=${scenario}&session=nested-${scenario}#/balance`);
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await page.getByRole('button', {name: /История операций/}).click();
    await page.getByRole('button', {name: receipt}).click();
    await page.reload();
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
    await expect(page).toHaveURL(/#\/wallet\/history/);
    await expect(page.getByRole('heading', {name: 'История операций'})).toBeVisible();
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
    await expect(page).toHaveURL(/#\/wallet$/);
    await page.reload();
    await page.evaluate(() => (window as Window & {backClick: () => void}).backClick());
    await expect(page).toHaveURL(/#\/balance$/);
  }
});

test('empty history retains wallet origin and a direct wallet keeps its fallback', async ({page}) => {
  await page.goto('/?scenario=wallet-history-empty&session=empty-nested#/balance');
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByRole('button', {name: /История операций/}).click();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
  await page.goto('/?scenario=wallet-after-reward&session=direct-nested#/wallet');
  await page.getByRole('button', {name: /История операций/}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/profile$/);
});

test('direct wallet receipts preserve balance origin across reload', async ({page}) => {
  for (const [scenario, label] of [['wallet-after-reward', /Квитанция награды/], ['wallet-after-transfer', /Последняя операция/]] as const) {
    await page.goto(`/?scenario=${scenario}&session=receipt-origin-${scenario}#/balance`);
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await page.getByRole('button', {name: label}).click();
    await page.reload();
    await page.getByRole('button', {name: 'Назад'}).click();
    await expect(page).toHaveURL(/#\/wallet$/);
    await page.getByRole('button', {name: 'Назад'}).click();
    await expect(page).toHaveURL(/#\/balance$/);
  }
});

test('wallet origin survives a new transfer, result and reload', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=transfer-origin#/balance');
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByLabel('Username или ID').fill('maria');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести 10,05 BC/}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await page.reload();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

test('wallet origin survives cancelling transfer and receipt action', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=cancel-origin#/balance');
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.reload();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: /Квитанция награды/}).click();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

for (const scenario of ['transfer-unknown', 'transfer-fee-changed', 'transfer-rejected'] as const) {
  test(`wallet origin survives ${scenario} continuation`, async ({page}) => {
    const session = `continuation-${scenario}`;
    await page.goto(`/?scenario=${scenario}&session=${session}#/balance`);
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await page.getByRole('button', {name: 'Перевести BC'}).click();
    await page.getByLabel('Username или ID').fill('maria');
    await page.getByRole('button', {name: /Мария/}).click();
    await page.getByLabel('Получатель получит').fill('10');
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByRole('button', {name: /Перевести 10,05 BC/}).click();
    if (scenario === 'transfer-unknown') {
      await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
      await page.reload();
      await page.getByRole('button', {name: 'Проверить статус'}).click();
    } else if (scenario === 'transfer-fee-changed') {
      await expect(page.getByRole('heading', {name: 'Комиссия изменилась'})).toBeVisible();
      await page.getByRole('button', {name: 'Проверить перевод'}).click();
      await page.getByRole('button', {name: /Перевести 10,10 BC/}).click();
    } else {
      await expect(page.getByRole('heading', {name: 'Перевод не выполнен'})).toBeVisible();
      await page.getByRole('button', {name: 'Изменить перевод'}).click();
      await page.getByRole('button', {name: 'Продолжить'}).click();
      await page.getByRole('button', {name: /Перевести 10,05 BC/}).click();
    }
    await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
    await page.getByRole('button', {name: 'К балансу'}).click();
    await page.getByRole('button', {name: 'Назад'}).click();
    await expect(page).toHaveURL(/#\/balance$/);
  });
}

test('balance history receipt action retains balance origin', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=balance-history-action#/balance');
  await page.getByRole('button', {name: 'Переводы и награды'}).click();
  await page.getByRole('button', {name: /Награда от QuestBot/}).click();
  await page.reload();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

test('latest wallet transfer replaces earlier reward and retains both receipts after reload', async ({page}) => {
  await page.goto('/?scenario=wallet-after-reward&session=latest-transfer-review#/balance');
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByLabel('Username или ID').fill('maria');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести 10,05 BC/}).click();
  await expect(page.getByText('BX-T-1049')).toBeVisible();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await page.reload();
  await expect(page.getByText(/3\s*068,70? BC/)).toBeVisible();
  await page.getByRole('button', {name: /Последняя операция/}).click();
  await expect(page.getByText('BX-T-1049')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: /История операций/}).click();
  await page.getByRole('button', {name: /Награда от QuestBot/}).click();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

test('latest wallet reward replaces earlier transfer and retains both receipts', async ({page}) => {
  const session = 'latest-reward-review';
  await page.goto(`/?scenario=wallet-after-transfer&session=${session}#/owner/bots/telegram-1001/rewards/new`);
  await page.getByLabel('Сумма награды').fill('10');
  await page.getByLabel('За что').fill('Новый квест');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: 'Выдать 10 BC'}).click();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.goto(`/?scenario=wallet-after-transfer&session=${session}#/balance`);
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.reload();
  await page.getByRole('button', {name: /Квитанция награды/}).click();
  await expect(page.getByText('BX-R-208')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: /История операций/}).click();
  await page.getByRole('button', {name: /Марии/}).click();
  await expect(page.getByText('BX-T-1048')).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});

test('unknown transfer remains actionable in wallet with earlier reward', async ({page}) => {
  const session = 'unknown-after-reward';
  await page.goto(`/?scenario=wallet-after-reward&session=${session}#/news/posts/quest-team`);
  await page.getByRole('button', {name: 'Отписаться от QuestBot'}).click();
  await page.goto(`/?scenario=transfer-unknown&session=${session}#/balance`);
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByRole('button', {name: 'Перевести BC'}).click();
  await page.getByLabel('Username или ID').fill('maria');
  await page.getByRole('button', {name: /Мария/}).click();
  await page.getByLabel('Получатель получит').fill('10');
  await page.getByRole('button', {name: 'Продолжить'}).click();
  await page.getByRole('button', {name: /Перевести 10,05 BC/}).click();
  await expect(page.getByRole('heading', {name: 'Проверяем перевод'})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await page.reload();
  await expect(page.getByText('Результат ещё неизвестен')).toBeVisible();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await page.getByRole('button', {name: 'Проверить статус'}).click();
  await expect(page.getByRole('heading', {name: 'Перевод выполнен'})).toBeVisible();
  await page.getByRole('button', {name: 'К балансу'}).click();
  await expect(page.getByRole('button', {name: /Последняя операция/})).toBeVisible();
  await page.getByRole('button', {name: 'Назад'}).click();
  await expect(page).toHaveURL(/#\/balance$/);
});
