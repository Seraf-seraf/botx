import {expect, test} from '@playwright/test';

test('Telegram Back closes payment confirmation before leaving the payment page', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({contentType: 'application/javascript', body: `
    const handlers = new Set();
    const state = {visible: false};
    window.backState = state;
    window.pressBack = () => [...handlers].forEach((handler) => handler());
    window.Telegram = {WebApp: {platform: 'android', isVersionAtLeast: () => true, BackButton: {
      show() { state.visible = true; }, hide() { state.visible = false; },
      onClick(handler) { handlers.add(handler); }, offClick(handler) { handlers.delete(handler); },
    }}};
  `}));
  await page.goto('/?scenario=payment-open#/payments/study-bot');
  const payment = page.getByRole('button', {name: 'Оплатить 100,50 BC'});
  await payment.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').locator('> header')).toHaveCount(0);
  await page.evaluate(() => (window as typeof window & {pressBack: () => void}).pressBack());
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(payment).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as typeof window & {backState: {visible: boolean}}).backState.visible)).toBe(true);
  await payment.click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as typeof window & {backState: {visible: boolean}}).backState.visible)).toBe(true);
});

test('works outside Telegram when the SDK request fails', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.abort());
  const crashes: string[] = [];
  page.on('pageerror', (error) => crashes.push(error.message));
  await page.goto('/#/profile');
  await expect(page.getByText('@username')).toBeVisible();
  await expect(page.locator('[data-app-shell] > header')).toHaveText('BOTX');
  await page.getByRole('link', {name: 'Биржа', exact: true}).click();
  await page.getByRole('link', {name: /QuestBot/}).click();
  await expect(page.getByRole('heading', {name: 'QuestBot'})).toBeVisible();
  expect(crashes).toEqual([]);
});

test('keeps back navigation in Telegram sessions without a native BackButton', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: "window.Telegram = {WebApp: {platform: 'android'}};",
  }));
  await page.goto('/#/profile');
  await page.getByRole('link', {name: 'Администрирование'}).click();
  await page.getByRole('link', {name: 'Заявки на листинг'}).click();
  await expect(page.getByRole('heading', {name: 'Листинг'})).toBeVisible();
  await expect(page.locator('[data-app-shell] > header')).toHaveCount(0);
  await page.getByRole('button', {name: 'Назад', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();

  await page.goto('/?scenario=market-sell-only#/asset/QST/buy');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', {name: 'Назад', exact: true}).click({timeout: 2000});
  await expect(page).toHaveURL(/#\/asset\/QST$/);

  await page.goto('/#/asset/QST/buy');
  const trade = page.getByRole('dialog');
  await expect(trade.locator('> header')).toHaveCount(0);
  await trade.getByRole('button', {name: 'Назад', exact: true}).click();
  await expect(page).toHaveURL(/#\/asset\/QST$/);
});

test('Telegram bridge uses WebApp viewport, theme, BackButton and activation', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `
      const events = new Map();
      const backHandlers = new Set();
      window.telegramCalls = {ready: 0, expand: 0};
      const WebApp = {
        platform: 'android', colorScheme: 'dark', viewportStableHeight: 750,
        safeAreaInset: {top: 21, bottom: 12}, contentSafeAreaInset: {top: 16},
        isActive: true, initDataUnsafe: {user: {username: 'test_trader'}},
        isVersionAtLeast: () => true,
        ready() { telegramCalls.ready++; },
        expand() { telegramCalls.expand++; },
        onEvent(name, handler) { events.set(name, handler); },
        offEvent(name, handler) { if (events.get(name) === handler) events.delete(name); },
        BackButton: {
          show() {}, hide() {},
          onClick(handler) { backHandlers.add(handler); },
          offClick(handler) { backHandlers.delete(handler); },
        },
      };
      window.Telegram = {WebApp};
      window.emitHost = (event, update = {}) => {
        Object.assign(WebApp, update);
        if (event === 'back') backHandlers.forEach((handler) => handler());
        else events.get(event)?.();
      };
      Math.random = () => 0.95;
    `,
  }));
  await page.clock.install();
  await page.goto('/#/');
  const app = page.locator('[data-app-shell]');
  await expect(app).toHaveCSS('height', '750px');
  await expect(app.locator('> header')).toHaveCount(0);
  await expect(app).toHaveCSS('padding-top', '37px');
  const calls = await page.evaluate(() => (window as Window & {telegramCalls?: unknown}).telegramCalls);
  expect(calls).toEqual({ready: 1, expand: 1});

  const emit = async (event: string, update?: object): Promise<void> => {
    await page.evaluate(([name, data]) => {
      (window as Window & {emitHost?: (name: string, data?: object) => void}).emitHost?.(name, data);
    }, [event, update] as const);
  };
  await emit('themeChanged', {colorScheme: 'light'});
  await expect(app).toHaveAttribute('data-telegram-theme', 'light');
  await expect(app).toHaveCSS('background-color', 'rgb(11, 16, 32)');
  await emit('viewportChanged', {viewportStableHeight: 690});
  await expect(app).toHaveCSS('height', '690px');
  await emit('contentSafeAreaChanged', {contentSafeAreaInset: {top: 24}});
  await expect(app).toHaveCSS('padding-top', '45px');

  const quote = page.getByRole('link', {name: /QuestBot/});
  await expect(quote).toContainText('248 BC');
  await emit('deactivated', {isActive: false});
  await page.clock.runFor(36_000);
  await expect(quote).toContainText('248 BC');
  await emit('activated', {isActive: true});
  await page.clock.runFor(12_000);
  await expect(quote).not.toContainText('248 BC');

  await quote.click();
  await page.getByRole('button', {name: 'Купить', exact: true}).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').locator('> header')).toHaveCount(0);
  await emit('back');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', {name: 'QuestBot'})).toBeVisible();
  await emit('back');
  await expect(page.getByRole('heading', {name: 'Биржа'})).toBeVisible();
  await page.getByRole('link', {name: 'Профиль'}).click();
  await expect(page.getByText('@test_trader')).toBeVisible();
  await expect(app.locator('> header')).toHaveCount(0);
  await expect(app).toHaveCSS('padding-top', '45px');
  await expect(page.getByRole('navigation')).toBeVisible();

  await page.getByRole('link', {name: 'Администрирование'}).click();
  await page.getByRole('link', {name: 'Заявки на листинг'}).click();
  await expect(page.getByRole('heading', {name: 'Листинг'})).toBeVisible();
  await expect(app.locator('> header')).toHaveCount(0);
  await emit('back');
  await expect(page.getByRole('heading', {name: 'Администрирование'})).toBeVisible();
});

test('restores Telegram screens and scroll even if viewport events are missing', async ({page}) => {
  const full = {width: 390, height: 844};
  const minimizedHeightPx = 80;
  const keyboardHeightPx = 350;
  const partialHeightPx = 510;
  await page.setViewportSize(full);
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `
      const events = new Map();
      const WebApp = {
        platform: 'android', isActive: true, isExpanded: true,
        viewportHeight: innerHeight, viewportStableHeight: innerHeight,
        onEvent(name, handler) { events.set(name, handler); },
        offEvent(name) { events.delete(name); },
      };
      window.Telegram = {WebApp};
      window.emit = (name, update) => {
        Object.assign(WebApp, update);
        events.get(name)?.({isStateStable: update.viewportStableHeight !== undefined});
      };
    `,
  }));
  const emit = async (name: string, update: Record<string, number | boolean>): Promise<void> => {
    await page.evaluate(([event, fields]) => {
      (window as Window & {emit?: (event: string, fields: object) => void}).emit?.(event, fields);
    }, [name, update] as const);
  };
  await page.goto('/#/profile');
  const shell = page.locator('[data-app-shell]');
  const nav = page.getByRole('navigation', {name: 'Разделы BOTX'});
  const expectLayout = async (heightPx: number): Promise<void> => {
    await expect(shell).toHaveCSS('height', heightPx + 'px');
    await expect(page.getByRole('heading', {name: 'Профиль', exact: true})).toBeInViewport();
    await expect.poll(() => nav.evaluate((el) => el.getBoundingClientRect().bottom)).toBe(heightPx);
  };
  await expectLayout(full.height);
  // A chat keyboard resize can arrive before deactivation and be repeated
  // after Telegram has already restored the WebView.
  const minimized = {isExpanded: false, viewportHeight: minimizedHeightPx, viewportStableHeight: minimizedHeightPx};
  for (const resizeFirst of [false, true]) {
    if (resizeFirst) await emit('viewportChanged', minimized);
    await emit('deactivated', {isActive: false});
    await emit('viewportChanged', minimized);
    await page.setViewportSize({...full, height: full.height - keyboardHeightPx});
    await page.setViewportSize(full);
    await emit('activated', {isActive: true});
    await emit('viewportChanged', minimized);
    await expectLayout(full.height);
    await emit('viewportChanged', {isExpanded: true, viewportHeight: full.height, viewportStableHeight: full.height});
  }
  for (const activateFirst of [true, false]) {
    await emit('deactivated', {isActive: false});
    await emit('viewportChanged', minimized);
    await page.setViewportSize({...full, height: minimizedHeightPx});
    if (activateFirst) await emit('activated', {isActive: true});
    await page.setViewportSize(full);
    if (activateFirst) await expectLayout(full.height);
    await emit('viewportChanged', {isExpanded: true, viewportHeight: full.height});
    if (!activateFirst) await emit('activated', {isActive: true});
    await expectLayout(full.height);
    await emit('viewportChanged', {viewportStableHeight: full.height});
  }
  await page.setViewportSize({...full, height: full.height - keyboardHeightPx});
  await expectLayout(full.height - keyboardHeightPx);
  await page.setViewportSize(full);
  await emit('viewportChanged', {isExpanded: false, viewportHeight: partialHeightPx, viewportStableHeight: partialHeightPx});
  await expectLayout(partialHeightPx);
  await emit('deactivated', {isActive: false});
  await emit('viewportChanged', minimized);
  await emit('activated', {isActive: true});
  await expectLayout(partialHeightPx);
  await emit('viewportChanged', {...minimized, isExpanded: true});
  await expectLayout(partialHeightPx);

  await emit('viewportChanged', {isExpanded: true, viewportHeight: full.height, viewportStableHeight: full.height});
  await nav.getByRole('link', {name: 'Баланс'}).click();
  await expect(page.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  const main = page.getByRole('main');
  const scrollTop = await main.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(scrollTop).toBeGreaterThan(0);
  await emit('deactivated', {isActive: false});
  await emit('viewportChanged', minimized);
  await page.setViewportSize({...full, height: minimizedHeightPx});
  await expect(shell).toHaveCSS('height', minimizedHeightPx + 'px');
  await page.setViewportSize(full);
  await emit('activated', {isActive: true});
  await emit('viewportChanged', minimized);
  await expect(shell).toHaveCSS('height', full.height + 'px');
  await expect(main).toHaveJSProperty('scrollTop', scrollTop);
  await nav.getByRole('link', {name: 'Профиль'}).click();
  await expectLayout(full.height);
});

test('browser visibility stops the 12-second timer and restarts without catch-up', async ({page}) => {
  await page.route('https://telegram.org/js/**', (route) => route.fulfill({body: 'Math.random = () => 1;'}));
  await page.clock.install();
  await page.goto('/#/');
  const quote = page.getByRole('link', {name: /QuestBot/});
  await expect(quote).toContainText('248 BC');
  const visibility = async (hidden: boolean): Promise<void> => {
    await page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', {configurable: true, value});
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  };
  await visibility(true);
  await page.clock.runFor(48_000);
  await expect(quote).toContainText('248 BC');
  await visibility(false);
  await page.clock.runFor(12_000);
  await expect(quote).toContainText('252,96 BC');
});
