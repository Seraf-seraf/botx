import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {APIResponse, Browser, Page, Response, Route} from '@playwright/test';
import type {Policy, Session, Wallet} from '../../src/shared/data/economy-client';
import type {ListingRecord} from '../../src/shared/data/listing-contracts';
import type {BotBalance, BotPermissions, Invoice, InvoiceResult, RewardPage, WalletReceipt} from '../../src/shared/data/wallet-contracts';

const checkpoint = process.env.BOTX_E2E_PAYMENTS!;
const username = 'lingua_payments_bot';
const purpose = 'Урок английского языка';
const botPath = '/owner/bots/';
const ownerTelegramId = 200;
const playerTelegramId = 300;

interface Account {
  page: Page;
  session: Session;
}

interface SavedPayment {
  invoice: Invoice;
  command: {requestId: string; expectedRevision: string; confirmation: string; confirmed: boolean};
  receipt: WalletReceipt;
}

interface Checkpoint extends SavedPayment {
  botId: string;
  market: string;
  journal: string;
  playerBalance: string;
  systemBalance: string;
  rewardOperation: string;
}

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

function marketState(): string {
  // A new clock tick may publish a quote. Trades, demand inputs, positions
  // and rating votes must not change as a result of a wallet transaction.
  return query(`SELECT
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY id) FROM markets m),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY market_id) FROM trading_markets t),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY market_id,player_id) FROM positions p),
    (SELECT jsonb_agg(to_jsonb(f) ORDER BY event_id) FROM market_fills f),
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY market_id) FROM rating_state s),
    (SELECT count(*) FROM vote_events),
    (SELECT sum(available_minor+locked_minor) FROM wallets)`);
}

function ledger(): string {
  return query(`SELECT
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM wallets w),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY operation_id,wallet_id) FROM postings p),
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY operation_id) FROM transfer_receipts r),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM transfer_permissions p),
    (SELECT count(*) FROM operations WHERE status='confirmed')`);
}

function systemBalance(): string {
  return query("SELECT available_minor FROM wallets WHERE kind='system'");
}

function response(page: Page, path: string, method: string): Promise<Response> {
  return page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1' + path) && reply.request().method() === method);
}

function initData(id: number): string {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: randomUUID(), user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...fields].map(([name, value]: [string, string]): string => name + '=' + value).join('\n');
  fields.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return fields.toString();
}

async function heading(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('heading', {name, exact: true})).toBeVisible();
}

async function click(page: Page, name: string): Promise<void> {
  await page.getByRole('button', {name, exact: true}).click();
}

async function open(browser: Browser, id: number): Promise<Account> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  await page.route('https://telegram.org/**', (route: Route): Promise<void> => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram = ' + JSON.stringify({WebApp: {initData: initData(id), platform: 'web'}}),
  }));
  const login = response(page, '/auth/telegram', 'POST');
  await page.goto('/#/balance');
  await heading(page, 'Баланс');
  return {page, session: await (await login).json()};
}

async function api<T>({page, session}: Account, path: string, data?: object, method = data ? 'POST' : 'GET'): Promise<T> {
  const reply = await page.request.fetch('/api/v1' + path, {
    method, headers: {authorization: 'Bearer ' + session.accessToken}, ...(data && {data}),
  });
  expect(reply.status(), path).toBe(200);
  return reply.json();
}

const capture = mobileScreens('payments-');

async function configure(admin: Account): Promise<void> {
  const path = '/admin/economy/settings';
  const policy = await api<Policy>(admin, path);
  const values = {transferEnabled: 'true', paymentEnabled: 'true', rewardEnabled: 'true',
    transferRate: '0.5', paymentRate: '0.5', rewardRate: '0'};
  const clear = ['transferLimitMinor', 'transferBudgetMinor', 'transferPeriodSeconds'];
  expect(await api(admin, path, {values, clear, reason: 'Настройка переводов, услуг и наград', confirmed: true,
    expectedRevision: policy.revision, requestId: randomUUID()}, 'PATCH')).toMatchObject({status: 'confirmed'});
  const next = await api<Policy>(admin, path);
  expect(next.values).toMatchObject(values);
  for (const field of [...clear, 'rewardLimitMinor', 'rewardBudgetMinor', 'rewardPeriodSeconds']) {
    expect(next.values).not.toHaveProperty(field);
  }
}

async function verifyBot(owner: Account, admin: Account): Promise<string> {
  const {page} = owner;
  const draft = {name: 'Лингва', username, description: 'Уроки и разговорная практика', category: 'Другое', links: ''};
  const {application} = await api<{application: ListingRecord}>(owner, '/owner/listings', {draft, requestId: randomUUID()});
  const path = '/listings/' + application.id + '/verification';
  const requested = await api<{application: ListingRecord}>(owner, '/owner' + path, {
    expectedRevision: application.revision, contact: '@lingua_owner', requestId: randomUUID(),
  });
  await page.goto('/#/owner/applications/' + application.id + '/verification');
  await heading(page, 'Проверяем управление');
  await expect(page.getByRole('button', {name: 'Открыть кошелёк бота'})).toHaveCount(0);
  const verified = await api<{application: ListingRecord}>(admin, '/admin' + path, {
    expectedRevision: requested.application.revision, requestId: randomUUID(), decision: 'verified', telegramBotId: '80801',
    username, reason: 'Управление подтверждено',
  });
  const botId = verified.application.botId!;
  expect(botId).toMatch(/^[1-9]\d*$/);
  expect(verified.application).toMatchObject({status: 'draft', verification: {status: 'verified'}});
  await click(page, 'Проверить статус');
  await heading(page, 'Управление подтверждено');
  await capture(page, 'verified');
  await click(page, 'Открыть кошелёк бота');
  await heading(page, 'Кошелёк бота');
  await expect(page.getByText('Доступно', {exact: true})).toBeVisible();
  expect(await api(owner, botPath + botId + '/wallet')).toMatchObject({botId, availableMinor: '0', lockedMinor: '0'});
  expect(query("SELECT count(*) FROM markets m JOIN bots b ON b.id=m.bot_id WHERE b.telegram_id=80801")).toBe('0');
  await capture(page, 'wallet');
  return botId;
}

async function choose(page: Page, userId?: string): Promise<void> {
  await page.getByLabel('Username или ID').fill(userId ?? '@' + username);
  await click(page, 'Найти');
  const label = userId ? 'Игрок №' + userId : '@' + username + ' · Бот';
  await page.getByRole('button', {name: label}).click();
}

async function checkPlayerWallet({page}: Account): Promise<void> {
  await page.goto('/#/wallet');
  await heading(page, 'Баланс');
  await expect(page.getByRole('button', {name: 'Перевести BC'})).toBeEnabled();
  await expect(page.getByText(/Заблокировано/)).toHaveCount(0);
  await expect(page).toHaveURL(/#\/wallet$/);
  await capture(page, 'player-balance');
  await click(page, 'История операций');
  await heading(page, 'История операций');
  await click(page, 'Переводы');
  await expect(page).toHaveURL(/#\/wallet\/history\?kind=transfer$/);
  await click(page, 'Назад');
  await expect(page).toHaveURL(/#\/wallet$/);
  await page.getByRole('button', {name: /^Разрешения ботам/}).click();
  await heading(page, 'Разрешения ботам');
  await click(page, 'Назад');
  await expect(page).toHaveURL(/#\/wallet$/);
  await click(page, 'Перевести BC');
  await heading(page, 'Новый перевод');
  await click(page, 'Назад');
  await expect(page).toHaveURL(/#\/wallet$/);
  await click(page, 'Назад');
  await heading(page, 'Профиль');
  await capture(page, 'profile');
  await click(page, 'Назад');
  await heading(page, 'Баланс');
  await expect(page).toHaveURL(/#\/balance$/);
}

async function fundBot({page}: Account, botId: string): Promise<void> {
  await click(page, 'Перевести BC');
  await choose(page);
  await page.getByLabel(/Сумма получателю/).fill('12100');
  const message = page.getByLabel('Сообщение');
  await message.fill('\u0085Поддержка языковой школы\u0085');
  await page.setViewportSize({width: 320, height: 480});
  await message.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', {name: 'Рассчитать'})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('12 160,50 BC', {exact: true})).toBeVisible();
  await capture(page, 'transfer', page.getByText('Сообщение', {exact: true}));
  // The transfer is committed but the browser receives neither the reply nor the first lookup.
  let posted: WalletReceipt | undefined;
  await page.route('**/api/v1/transfers', async (route: Route): Promise<void> => {
    const reply = await route.fetch();
    expect(reply.status()).toBe(200);
    posted = await reply.json();
    await route.abort('failed');
  }, {times: 1});
  await page.route('**/api/v1/requests/*', async (route: Route): Promise<void> => {
    const reply = await route.fetch();
    expect(await reply.json()).toEqual(posted);
    await route.abort('failed');
  }, {times: 1});
  await click(page, 'Подтвердить перевод');
  await heading(page, 'Проверяем перевод');
  await expect(page.getByText('12 160,50 BC', {exact: true})).toBeVisible();
  await capture(page, 'transfer-pending');
  await click(page, 'К балансу');
  await expect(page.getByText('Последний подтверждённый баланс')).toBeVisible();
  await expect(page.getByText('Доступно', {exact: true})).toHaveCount(0);
  await click(page, 'Проверить результат перевода или разрешения');
  await heading(page, 'Проверяем перевод');
  await click(page, 'История операций');
  await heading(page, 'История операций');
  await click(page, 'Назад');
  await expect(page).toHaveURL(/#\/wallet$/);
  await click(page, 'Назад');
  await heading(page, 'Проверяем перевод');
  await click(page, 'Назад');
  await expect(page.getByText('Последний подтверждённый баланс')).toBeVisible();
  await capture(page, 'balance-transfer-pending');
  await click(page, 'История операций');
  await expect(page.getByText('Проверяем перевод', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: /Перевод · №/})).toHaveCount(1);
  await capture(page, 'history-transfer-pending');
  await click(page, 'К проверке статуса');
  await heading(page, 'Проверяем перевод');
  const pending = response(page, '/requests/' + posted!.requestId, 'GET');
  await click(page, 'Проверить статус');
  const result: WalletReceipt = await (await pending).json();
  expect(result).toEqual(posted);
  expect(result).toMatchObject({kind: 'transfer', status: 'confirmed', quote: {
    recipient: {kind: 'bot', id: botId}, amountMinor: '1210000', feeMinor: '6050', totalMinor: '1216050',
    message: 'Поддержка языковой школы',
  }});
  await heading(page, 'Перевод выполнен');
  await click(page, 'К балансу');
}

async function manageGrant(player: Account, owner: Account, botId: string): Promise<void> {
  const {page} = player;
  await click(page, 'Разрешения ботам');
  await click(page, 'Выдать разрешение');
  await choose(page);
  await page.getByLabel(/За один перевод/).fill('250');
  await page.getByLabel(/Общий бюджет/).fill('800');
  await click(page, 'Продолжить');
  const automatic = page.getByRole('checkbox', {name: 'Разрешить автоматические списания'});
  await expect(automatic).not.toBeChecked();
  await expect(page.getByRole('button', {name: 'Подтвердить выдачу'})).toBeDisabled();
  await capture(page, 'grant-consent');
  await automatic.press('Space');
  await expect(automatic).toBeChecked();
  await click(page, 'Подтвердить выдачу');
  await heading(page, 'Разрешение выдано');
  await click(page, 'К разрешениям');
  await page.getByRole('button', {name: '@' + username}).click();
  await click(page, 'Изменить лимиты');
  await page.getByLabel(/За один перевод/).fill('300');
  await page.getByLabel(/Общий бюджет/).fill('1000');
  await expect(page.getByText('301,50 BC', {exact: true})).toBeVisible();
  await click(page, 'Продолжить');
  await capture(page, 'grant-review', page.getByText('1 000,00 BC', {exact: true}));
  await click(page, 'Подтвердить изменение');
  await heading(page, 'Лимиты изменены');
  const permissionsPath = '/me/transfer-permissions';
  const grants = await api<BotPermissions>(player, permissionsPath);
  expect(grants.items.find((item) => item.botId === botId)).toMatchObject({status: 'active', revision: '2'});
  await expect(page.getByText('Версия разрешения')).toHaveCount(0);
  const issued = await api<{key: string}>(owner, botPath + botId + '/keys', {
    requestId: randomUUID(), expectedRevision: '0', scopes: ['transfers'],
  });
  const headers = {authorization: 'Bearer ' + issued.key};
  const rates = await page.request.get('/api/bot/v1/rates', {headers});
  expect(rates.status()).toBe(200);
  const effective = await rates.json();
  expect(effective).toEqual({transfer: grants.transferRate});
  const transfer = {
    userTelegramId: String(playerTelegramId), expectedRate: effective.transfer,
    recipient: {kind: 'bot', id: botId}, amountMinor: '30000', message: 'Разговорный клуб',
  };
  const delegate = (requestId: string): Promise<APIResponse> =>
    page.request.post('/api/bot/v1/transfers', {headers, data: {...transfer, requestId}});
  const sent = await delegate('payments-granted');
  expect(sent.status()).toBe(200);
  expect(await sent.json()).toMatchObject({status: 'confirmed', quote: {totalMinor: '30150', feeMinor: '150'}});
  await click(page, 'К разрешениям');
  await page.getByRole('button', {name: '@' + username}).click();
  await expect(page.getByText('698,50 BC', {exact: true})).toBeVisible();
  await capture(page, 'grant-spent');
  await expect(automatic).toBeChecked();
  await automatic.press('Space');
  await expect(page.getByText('Приостановлено', {exact: true})).toBeVisible();
  await expect(automatic).not.toBeChecked();
  await expect(page.getByText('698,50 BC', {exact: true})).toBeVisible();
  await capture(page, 'grant-paused');
  const held = ledger();
  const pauseResponse = await delegate('payments-paused');
  expect(pauseResponse.status()).toBe(422);
  const refusal = await pauseResponse.json();
  expect(refusal).toMatchObject({status: 'rejected', code: 'permission_denied', requestId: 'payments-paused'});
  expect(refusal.quote).toBeUndefined();
  expect(ledger()).toBe(held);
  await page.getByText('Разрешить автоматические списания', {exact: true}).click();
  await expect(page.getByText('Действует', {exact: true})).toBeVisible();
  await expect(automatic).toBeChecked();
  await expect(page.getByText('698,50 BC', {exact: true})).toBeVisible();
  const resumed = ledger();
  const replay = await delegate('payments-paused');
  expect(replay.status()).toBe(422);
  expect(await replay.json()).toEqual(refusal);
  expect(ledger()).toBe(resumed);
  await click(page, 'Изменить лимиты');
  await page.getByLabel(/Общий бюджет/).fill('301,50');
  await expect(page.getByText(/Бюджет исчерпан/)).toBeVisible();
  await click(page, 'Продолжить');
  await capture(page, 'grant-exhausted', page.getByText(/Бюджет исчерпан/));
  await click(page, 'Отменить');
  await click(page, 'Назад');
  await click(page, 'Отозвать');
  await click(page, 'Подтвердить отзыв');
  await heading(page, 'Разрешение отозвано');
  const before = ledger();
  const denied = await delegate('payments-revoked');
  expect(denied.status()).toBe(422);
  const rejected = await denied.json();
  expect(rejected).toMatchObject({status: 'rejected', code: 'permission_denied'});
  expect(rejected.operationId).toBeUndefined();
  expect(ledger()).toBe(before);
  const permissions = await api<BotPermissions>(player, permissionsPath);
  expect(permissions).toMatchObject({active: '0', total: '1', items: [{botId, revision: '5', status: 'revoked',
    perTransferMinor: '30000', budgetMinor: '100000', spentMinor: '30150', remainingMinor: '69850'}]});
  await capture(page, 'grant-revoked');
  await click(page, 'К разрешениям');
  await click(page, 'Назад');
  await heading(page, 'Баланс');
}

async function createInvoice(owner: Account, player: Account, botId: string): Promise<string> {
  const {page} = owner;
  await click(page, 'Обновить баланс');
  await expect(page.getByText('12 400,00 BC', {exact: true})).toBeVisible();
  await click(page, 'Выставить счёт');
  await choose(page, player.session.user.id);
  await page.getByLabel('Назначение').fill('\u0085' + purpose + '\u0085');
  await page.getByLabel(/Сумма/).fill('100');
  await capture(page, 'invoice-form', page.getByText('BC', {exact: true}));
  const pending = response(page, botPath + botId + '/payment-requests', 'POST');
  await click(page, 'Создать счёт');
  const result: InvoiceResult = await (await pending).json();
  expect(result).toMatchObject({kind: 'payment_create', status: 'confirmed', payment: {
    status: 'open', purpose, amountMinor: '10000', payer: {kind: 'user', id: player.session.user.id}, providerBotId: botId,
  }});
  await heading(page, 'Счёт выставлен');
  const link = await page.getByLabel('Ссылка для плательщика').inputValue();
  expect(new URL(link).hash).toBe('#/payments/' + result.payment.id);
  await click(page, 'Открыть счёт');
  await expect(page.getByText('Ожидаем подтверждения плательщика.')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Оплатить'})).toHaveCount(0);
  await click(player.page, 'Открыть счёт');
  await player.page.getByLabel('Номер или ссылка на счёт').fill(link);
  await capture(player.page, 'invoice-entry');
  await click(player.page, 'Проверить счёт');
  await heading(player.page, 'Оплата услуги');
  await expect(player.page.getByText('100,50 BC', {exact: true})).toBeVisible();
  await expect(player.page.getByText('Списано')).toHaveCount(0);
  await capture(player.page, 'invoice-open');
  await player.page.goto('/?tgWebAppStartParam=pay_' + result.payment.id);
  await heading(player.page, 'Оплата услуги');
  await expect(player.page.getByRole('button', {name: 'Оплатить', exact: true})).toBeVisible();
  return result.payment.id;
}

async function payAndRestore(player: Account, paymentId: string): Promise<SavedPayment> {
  const {page} = player;
  const path = '/payments/' + paymentId;
  const attempts: SavedPayment['command'][] = [];
  let original: WalletReceipt | undefined;
  const lookups: string[] = [];
  // Lose both real responses after serve has processed them. Reload must
  // recover by the original reference, without access to the request body.
  await page.route('**/api/v1' + path + '/pay', async (route: Route): Promise<void> => {
    attempts.push(route.request().postDataJSON());
    const reply = await route.fetch();
    expect(reply.status()).toBe(200);
    original = await reply.json();
    await route.abort('failed');
  });
  await page.route('**/api/v1/requests/*', async (route: Route): Promise<void> => {
    lookups.push(route.request().url().split('/').at(-1)!);
    const reply = await route.fetch();
    expect(await reply.json()).toEqual(original);
    await route.abort('failed');
  }, {times: 1});
  await click(page, 'Оплатить');
  await heading(page, 'Проверьте оплату');
  await capture(page, 'payment-consent');
  expect(attempts).toHaveLength(0);
  await click(page, 'Подтвердить оплату');
  await heading(page, 'Проверяем платёж');
  await heading(page, 'Результат пока неизвестен');
  await expect(page.getByText(purpose, {exact: true})).toBeVisible();
  await expect(page.getByText('№' + paymentId, {exact: true})).toBeVisible();
  await expect(page.getByText('@' + username + ' · Бот №' + original!.quote.recipient.id, {exact: true})).toBeVisible();
  await expect(page.getByText('100,50 BC', {exact: true})).toBeVisible();
  expect(attempts).toHaveLength(1);
  const command = attempts[0]!;
  expect(lookups).toEqual([command.requestId]);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('botx.pending.payments')!))).toEqual({
    requestId: command.requestId, userId: player.session.user.id, kind: 'payment',
  });
  await capture(page, 'payment-unknown');
  await click(page, 'К балансу');
  await expect(page.getByText('Последний подтверждённый баланс')).toBeVisible();
  await expect(page.getByText('Доступно', {exact: true})).toHaveCount(0);
  const recovered = response(page, '/requests/' + command.requestId, 'GET');
  const login = response(page, '/auth/telegram', 'POST');
  await page.reload();
  player.session = await (await login).json();
  const receipt: WalletReceipt = await (await recovered).json();
  expect(receipt).toEqual(original);
  expect(receipt).toMatchObject({status: 'confirmed', kind: 'payment', requestId: command.requestId,
    quote: {paymentId, amountMinor: '10000', feeMinor: '50', totalMinor: '10050'}});
  await heading(page, 'Услуга оплачена');
  await expect(page.getByRole('button', {name: /оплат/i})).toHaveCount(0);
  expect(await page.evaluate((): string | null => sessionStorage.getItem('botx.pending.payments'))).toBeNull();
  expect(attempts).toHaveLength(1);
  await capture(page, 'payment-restored');
  await click(page, 'Открыть чек');
  await heading(page, 'Чек №' + receipt.operationId);
  await expect(page.getByText(purpose, {exact: true})).toBeVisible();
  const invoice = await api<Invoice>(player, path);
  expect(invoice).toMatchObject({status: 'paid', operationId: receipt.operationId, balanceAfterMinor: receipt.quote.afterMinor});
  return {invoice, command, receipt};
}

async function issueRewards(owner: Account, player: Account, botId: string): Promise<string> {
  const {page} = owner;
  await click(page, 'Обновить');
  await heading(page, 'Услуга оплачена');
  await expect(page.getByText('Остаток после операции')).toHaveCount(0);
  await click(page, 'К балансу');
  await click(page, 'Мои боты');
  await click(page, 'Кошелёк @' + username);
  await expect(page.getByText('12 500,00 BC', {exact: true})).toBeVisible();
  await click(page, 'Награды');
  let last = '';
  for (const [index, amount] of ['1245000', '1240000'].entries()) {
    await click(page, 'Выдать награду');
    await choose(page, player.session.user.id);
    await page.getByLabel(/Сумма награды/).fill('50');
    const reason = 'Практика №' + (index + 1);
    await page.getByLabel('За что').fill('\u0085' + reason + '\u0085');
    await click(page, 'Продолжить');
    await heading(page, 'Подтверждение награды');
    await expect(page.getByText(/квота|лимит/i)).toHaveCount(0);
    await expect(page.getByText(reason, {exact: true})).toBeVisible();
    if (index === 1) await capture(page, 'reward-confirm');
    const path = botPath + botId + '/rewards';
    let original: WalletReceipt | undefined;
    if (index === 0) {
      // The server posts the reward, then the browser loses the reply and the first status response.
      await page.route('**/api/v1' + path, async (route: Route): Promise<void> => {
        expect(route.request().postDataJSON().reason).toBe(reason);
        const reply = await route.fetch();
        expect(reply.status()).toBe(200);
        original = await reply.json();
        await route.abort('failed');
      }, {times: 1});
      await page.route('**/api/v1/requests/*', async (route: Route): Promise<void> => {
        expect(route.request().url()).toMatch('/api/v1/requests/' + original?.requestId);
        const reply = await route.fetch();
        expect(await reply.json()).toEqual(original);
        await route.abort('failed');
      }, {times: 1});
    }
    const pending = index === 0 ? page.waitForResponse((reply: Response): boolean =>
      !!original && reply.request().method() === 'GET' && reply.url().endsWith('/api/v1/requests/' + original.requestId)) :
      response(page, path, 'POST');
    await click(page, 'Подтвердить награду');
    if (index === 0) {
      await heading(page, 'Проверяем награду');
      await expect(page.getByText('Игрок №' + player.session.user.id, {exact: true})).toBeVisible();
      await capture(page, 'reward-pending');
      await click(page, 'История наград');
      await heading(page, 'История наград');
      await expect(page.getByText(/Результат уточняется/)).toBeVisible();
      await expect(page.getByText(reason, {exact: true})).toBeVisible();
      await capture(page, 'reward-history-pending');
      await click(page, 'Назад');
      await heading(page, 'Награды');
      await expect(page.getByRole('button', {name: 'К проверке статуса'})).toBeVisible();
      await expect(page.getByRole('button', {name: 'Выдать награду'})).toHaveCount(0);
      await capture(page, 'reward-status-pending');
      await click(page, 'К проверке статуса');
      await heading(page, 'Проверяем награду');
      await click(page, 'Проверить статус');
    }
    const receipt: WalletReceipt = await (await pending).json();
    if (index === 0) expect(receipt).toEqual(original);
    expect(receipt).toMatchObject({kind: 'reward', status: 'confirmed', quote: {
      sender: {kind: 'bot', id: botId}, recipient: {kind: 'user', id: player.session.user.id},
      amountMinor: '5000', totalMinor: '5000', feeMinor: '0', afterMinor: amount, message: reason,
    }});
    expect(receipt.operationId).not.toBe(last);
    last = receipt.operationId!;
    await heading(page, 'Награда выдана');
    expect(await page.evaluate((): string | null => sessionStorage.getItem('botx.pending.payments'))).toBeNull();
    if (index === 1) {
      await capture(page, 'reward-result');
      expect(await api(owner, botPath + botId + '/rewards', (await pending).request().postDataJSON())).toEqual(receipt);
    }
    await click(page, index === 0 ? 'Назад' : 'К наградам');
    await heading(page, 'Награды');
  }
  await expect(page.getByText('12 400,00 BC', {exact: true})).toBeVisible();
  await click(page, 'История наград');
  for (const id of [1, 2]) await expect(page.getByText('Практика №' + id, {exact: true})).toBeVisible();
  await capture(page, 'reward-history');
  await page.getByRole('button', {name: /Практика №2/}).click();
  await heading(page, 'Чек №' + last);
  await click(page, 'Назад');
  await heading(page, 'История наград');
  await expect(page.getByText('Практика №2', {exact: true})).toBeVisible();
  await click(player.page, 'К балансу');
  await click(player.page, 'История операций');
  await click(player.page, 'Награды');
  await click(player.page, 'Входящие');
  await expect(player.page.getByRole('button', {name: /Награда · №/})).toHaveCount(2);
  await capture(player.page, 'reward-incoming', player.page.getByRole('group').getByRole('button'));
  await player.page.getByRole('button', {name: 'Награда · №' + last}).click();
  await heading(player.page, 'Чек №' + last);
  await expect(player.page.getByText('Практика №2', {exact: true})).toBeVisible();
  return last;
}

async function checkBalances(owner: Account, player: Account, state: Checkpoint): Promise<void> {
  expect((await api<Wallet>(player, '/wallet')).availableMinor).toEqual(state.playerBalance);
  expect(systemBalance()).toEqual(state.systemBalance);
  const wallet = await api<BotBalance>(owner, botPath + state.botId + '/wallet');
  expect(wallet).toMatchObject({availableMinor: '1240000', lockedMinor: '0'});
  const rewards = await api<RewardPage>(owner, botPath + state.botId + '/rewards');
  expect(rewards.items).toHaveLength(2);
  expect(rewards.items[0]).toMatchObject({kind: 'reward', operationId: state.rewardOperation, amountMinor: '-5000'});
  expect(await api(player, '/operations/' + state.rewardOperation)).toMatchObject({kind: 'reward', amountMinor: '5000'});
  const operation = '/operations/' + state.receipt.operationId;
  expect(await api(player, operation)).toMatchObject({amountMinor: '-10050', afterMinor: state.invoice.balanceAfterMinor});
  expect(await api(owner, operation + '?botId=' + state.botId)).toMatchObject({amountMinor: '10000', afterMinor: '1250000'});
  const paid = await api<Invoice>(owner, '/payments/' + state.invoice.id);
  expect(paid).not.toHaveProperty('balanceAfterMinor');
  expect(paid).toMatchObject({status: 'paid', eventId: state.invoice.eventId, operationId: state.receipt.operationId});
  expect(query(`SELECT o.kind,w.kind,count(*),sum(p.delta_minor)
    FROM operations o JOIN postings p ON p.operation_id=o.id JOIN wallets w ON w.id=p.wallet_id
    WHERE o.kind IN ('payment','transfer','reward') GROUP BY o.kind,w.kind ORDER BY o.kind,w.kind`)).toEqual([
    'payment|bot|1|10000', 'payment|system|1|50', 'payment|user|1|-10050',
    'reward|bot|2|-10000', 'reward|user|2|10000',
    'transfer|bot|2|1240000', 'transfer|system|2|6200', 'transfer|user|2|-1246200',
  ].join('\n'));
  expect(query("SELECT string_agg(status,',' ORDER BY id) FROM payment_events")).toBe('open,paid');
  expect(query('SELECT count(*) FROM transfer_receipts WHERE permission_id IS NOT NULL')).toBe('1');
  expect(query("SELECT string_agg(kind,',' ORDER BY id) FROM transfer_permission_events"))
    .toBe('permission_grant,permission_update,permission_pause,permission_resume,permission_revoke');
  expect(await api(player, '/me/transfer-permissions')).toMatchObject({active: '0', total: '1',
    items: [{status: 'revoked', revision: '5', remainingMinor: '69850', spentMinor: '30150'}]});
  expect(marketState()).toEqual(state.market);
  expect(ledger()).toEqual(state.journal);
}

test('payments initial', async ({browser}: {browser: Browser}): Promise<void> => {
  const [admin, owner, player] = await Promise.all([
    open(browser, 100), open(browser, ownerTelegramId), open(browser, playerTelegramId),
  ]);
  await configure(admin);
  const market = marketState();
  const botId = await verifyBot(owner, admin);
  const initial = await api<Wallet>(player, '/wallet');
  const reserve = systemBalance();
  await checkPlayerWallet(player);
  await fundBot(player, botId);
  await manageGrant(player, owner, botId);
  const before = ledger();
  const paymentId = await createInvoice(owner, player, botId);
  expect(ledger()).toBe(before);
  const payment = await payAndRestore(player, paymentId);
  expect(BigInt(systemBalance()) - BigInt(reserve)).toBe(6250n);
  const rewardOperation = await issueRewards(owner, player, botId);
  const state: Checkpoint = {...payment, botId, market, rewardOperation, journal: ledger(),
    playerBalance: String(BigInt(initial.availableMinor) - 1246250n),
    systemBalance: String(BigInt(reserve) + 6250n)};
  await checkBalances(owner, player, state);
  writeFileSync(checkpoint, JSON.stringify(state), {mode: 0o600});
  await Promise.all([admin.page.close(), owner.page.close(), player.page.close()]);
});

test('payments restart', async ({browser}: {browser: Browser}): Promise<void> => {
  const state: Checkpoint = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const [owner, player] = await Promise.all([open(browser, ownerTelegramId), open(browser, playerTelegramId)]);
  const path = '/payments/' + state.invoice.id;
  await checkBalances(owner, player, state);
  expect(await api(player, '/requests/' + state.command.requestId)).toEqual(state.receipt);
  expect(await api(player, path + '/pay', state.command)).toEqual(state.receipt);
  expect(await api(player, path)).toEqual(state.invoice);
  await click(player.page, 'Открыть счёт');
  await player.page.getByLabel('Номер или ссылка на счёт').fill(state.invoice.id);
  await click(player.page, 'Проверить счёт');
  await heading(player.page, 'Услуга оплачена');
  await player.page.goto('/?tgWebAppStartParam=pay_' + state.invoice.id);
  await heading(player.page, 'Услуга оплачена');
  await expect(player.page.getByRole('button', {name: /оплат|отмен/i})).toHaveCount(0);
  await capture(player.page, 'invoice-paid');
  await checkBalances(owner, player, state);
  await Promise.all([owner.page.close(), player.page.close()]);
});
