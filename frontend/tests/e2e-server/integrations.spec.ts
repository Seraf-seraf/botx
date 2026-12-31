import {execFileSync} from 'node:child_process';
import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {expect, test} from '@playwright/test';
import type {Browser, Page, Request, Response, Route} from '@playwright/test';
import type {ExecutionQuote, PersonalReceipt, TradeResult} from '../../src/shared/data/contracts';
import type {BotDividendSettings} from '../../src/shared/data/dividends-client';
import type {Session} from '../../src/shared/data/economy-client';
import type {AgentIntent, BotConnection} from '../../src/shared/data/integrations-client';
import type {RegisteredBot} from '../../src/shared/data/owner-contracts';
import type {Invoice, InvoiceResult, WalletReceipt} from '../../src/shared/data/wallet-contracts';
import type {NewsArticle, NewsPage, NewsReceipt, PublicationRecord} from '../../src/shared/data/news-contracts';
import {mobileScreens} from './mobile-layout';

const capture = mobileScreens('integrations-');
const playerTelegramId = 300;
const quoteLifetimeMs = 3_000;

const checkpoint = process.env.BOTX_E2E_INTEGRATIONS!;
const issuer = 'http://127.0.0.1:4176';
const mcp = '/#/integrations/mcp';
const intents = '/me/agent-intents';
const reason = 'Возврат ошибочного начисления';
type Audience = 'client' | 'admin' | 'bot';

interface Account {page: Page; session: Session}
interface Agent {audience: Audience; token: string}
interface Proposal {requestId: string; intentId: string; status: string}
interface QuotedProposal extends Proposal {quote: ExecutionQuote}
interface Checkpoint {
  botId: string;
  mask: string;
  playerConnection: string;
  trade: QuotedProposal;
  decisionId: string;
  receiptId: string;
  pendingId: string;
  adjustment: Proposal;
  paymentId: string;
  paymentOperation: string;
  operations: string;
}

function launch(id: number): string {
  const values = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: randomUUID(), user: JSON.stringify({id}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...values].map(([k, v]: [string, string]): string => k + '=' + v).join('\n');
  values.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return values.toString();
}

function response(page: Page, path: string, method = 'POST'): Promise<Response> {
  return page.waitForResponse((res: Response): boolean =>
    res.url().endsWith('/api/v1' + path) && res.request().method() === method);
}

async function click(page: Page, name: string): Promise<void> {
  await page.getByRole('button', {name, exact: true}).click();
}

async function open(browser: Browser, id: number): Promise<Account> {
  const page = await browser.newPage({viewport: {width: 320, height: 640}});
  await page.route('https://telegram.org/**', (route: Route): Promise<void> => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram = ' + JSON.stringify({WebApp: {initData: launch(id), platform: 'web'}}),
  }));
  const login = response(page, '/auth/telegram');
  await page.goto('/#/balance');
  await expect(page.getByRole('heading', {name: 'Баланс', exact: true})).toBeVisible();
  return {page, session: await (await login).json()};
}

async function api<T>({page, session}: Account, path: string, data?: object, status = 200): Promise<T> {
  const res = await page.request.fetch('/api/v1' + path, {
    method: data ? 'POST' : 'GET', headers: {authorization: 'Bearer ' + session.accessToken}, ...(data && {data}),
  });
  expect(res.status(), path).toBe(status);
  return res.json();
}

async function consent(page: Page, audience: 'client' | 'admin'): Promise<Agent> {
  const external = await page.context().browser()!.newPage({viewport: {width: 320, height: 640}});
  await external.route('https://telegram.org/**', (route: Route): Promise<void> => route.abort());
  const callback = process.env.BOTX_E2E_CALLBACK!;
  const verifier = randomBytes(32).toString('base64url');
  const state = randomUUID();
  const dynamic = audience === 'client';
  let client = 'integrations-' + audience;
  if (dynamic) {
    const meta = await (await external.request.get('/.well-known/oauth-authorization-server')).json();
    expect(meta.registration_endpoint).toBe(issuer + '/oauth/register');
    const registration = await external.request.post(meta.registration_endpoint, {
      data: {client_name: 'Тест MCP', redirect_uris: [callback], token_endpoint_auth_method: 'none'},
    });
    expect(registration.status()).toBe(201);
    client = (await registration.json()).client_id;
  }
  const resource = issuer + '/mcp/' + audience;
  const params = new URLSearchParams({response_type: 'code', client_id: client, redirect_uri: callback, resource, state, ui_locales: 'en-US',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')});
  await external.goto('/oauth/authorize?' + params);
  await expect(external.getByRole('heading', {name: 'Откройте BOTX в Telegram'})).toBeVisible();
  await expect(external.getByRole('button', {name: 'Выдать доступ'})).toHaveCount(0);
  const handle = await external.getByLabel('Код подключения').inputValue();
  expect(/^[A-Z2-7]{26,}$/.test(handle)).toBe(true);
  if (dynamic) await capture(external, 'browser');
  await page.goto('/#/balance');
  await page.getByRole('link', {name: 'Профиль', exact: true}).click();
  await page.getByRole('link', {name: /Доступ агента/}).click();
  await page.getByRole('button', {name: /Подключить агента|Выдать доступ заново/}).click();
  await expect(page.getByLabel('Client MCP')).toHaveValue(issuer + '/mcp/client');
  if (dynamic) await capture(page, 'connect');
  await page.getByLabel('Код подключения').fill(handle);
  await click(page, 'Проверить запрос');
  await expect(page.getByRole('heading', {name: 'Выдать доступ?'})).toBeVisible();
  await expect(page.getByText(dynamic ? /^Тест MCP · / : client, {exact: true})).toBeVisible();
  await expect(page.getByText(audience === 'client' ? 'Client MCP' : 'Administrative MCP', {exact: true})).toBeVisible();
  await expect(page.getByText(callback, {exact: true})).toBeVisible();
  if (dynamic) await capture(page, 'consent');
  expect((await external.request.get('/api/v1/me/agent-connections')).status()).toBe(401);
  await click(page, 'Выдать доступ');
  const destination = dynamic ? external : page;
  await destination.waitForURL((url: URL): boolean => url.origin + url.pathname === callback);
  if (dynamic) await expect(page.getByText(/Вернитесь в браузер/)).toBeVisible();
  const query = new URL(destination.url()).searchParams;
  expect(query.get('state')).toBe(state);
  const res = await external.request.post('/oauth/token', {form: {
    client_id: client, redirect_uri: callback, code_verifier: verifier, resource,
    code: query.get('code')!, grant_type: 'authorization_code',
  }});
  expect(res.status()).toBe(200);
  const first = await res.json();
  expect(typeof first.refresh_token).toBe('string');
  const refreshed = await external.request.post('/oauth/token', {form: {
    grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client, resource,
  }});
  expect(refreshed.status()).toBe(200);
  const next = await refreshed.json();
  expect(Boolean(next.refresh_token && next.refresh_token !== first.refresh_token)).toBe(true);
  expect(next.scope).toBe(audience);
  const token: string = next.access_token;
  expect(new URL((dynamic ? page : external).url()).searchParams.has('code')).toBe(false);
  await external.close();
  await page.goto('/#/balance');
  await expect(page.getByRole('link', {name: 'Профиль', exact: true})).toBeVisible();
  return {audience, token};
}

async function merchant(page: Page): Promise<Agent> {
  const basic = Buffer.from('integrations-merchant:' + process.env.BOTX_CLIENT_E2E).toString('base64');
  const res = await page.request.post('/oauth/token', {
    headers: {authorization: 'Basic ' + basic}, form: {grant_type: 'client_credentials', resource: issuer + '/mcp/bot'},
  });
  expect(res.status()).toBe(200);
  return {audience: 'bot', token: (await res.json()).access_token};
}

// Only the process running the official Go client sees the bearer. stdout starts
// with its structured result, followed by the Go test runner's PASS line.
function tool<T>(agent: Agent, name: string, args: object = {}): T {
  const output = execFileSync(process.env.BOTX_E2E_MCP!, ['-test.run', '^TestIntegrationsAgent$', '-test.timeout=10s'], {
    input: JSON.stringify({...agent, tool: name, args}), encoding: 'utf8',
  });
  return JSON.parse(output.split('\n')[0]!);
}

function operations(): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', `
    SELECT (SELECT count(*) FROM operations WHERE status='confirmed'),
           (SELECT count(*) FROM postings), (SELECT count(*) FROM market_fills),
           (SELECT count(*) FROM payment_events WHERE status='paid'),
           (SELECT jsonb_agg(available_minor ORDER BY id) FROM wallets)`], {encoding: 'utf8'}).trim();
}

async function connectBot(owner: Account, botId: string): Promise<{mask: string; key: string}> {
  const page = owner.page;
  await page.goto('/#/owner/bots/' + botId);
  await click(page, 'Подключения');
  await click(page, 'Создать ключ');
  await page.getByRole('checkbox', {name: /Запросы оплаты/}).check();
  await page.getByRole('checkbox', {name: /Своя история/}).check();
  await page.getByRole('checkbox', {name: /Публикации/}).check();
  const dividends = page.getByRole('checkbox', {name: /Управление дивидендами/});
  await expect(dividends).not.toBeChecked();
  await dividends.check();
  await capture(page, 'key-permissions');
  await click(page, 'Сохранить доступ');
  await expect(page.getByText('Управление дивидендами', {exact: true})).toBeVisible();
  const issued = response(page, '/owner/bots/' + botId + '/keys');
  await click(page, 'Подтвердить');
  const result: {connection: BotConnection; key: string} = await (await issued).json();
  expect(result.connection.botId).toBe(botId);
  expect(result.connection.scopes).toContain('dividends');
  expect(await page.locator('code').textContent() === result.key).toBe(true);
  const wallet = await page.request.get('/api/bot/v1/wallet', {headers: {authorization: 'Bearer ' + result.key}});
  expect(wallet.status()).toBe(200);
  expect((await wallet.json()).botId).toBe(botId);
  expect(tool<{botId: string}>({audience: 'bot', token: result.key}, 'get_bot_balance').botId).toBe(botId);
  await click(page, 'К интеграции');
  await expect(page.getByText(result.connection.mask, {exact: true})).toBeVisible();
  await expect(page.getByLabel('Bot2Bot MCP')).toHaveValue(issuer + '/mcp/bot');
  await capture(page, 'bot-mcp');
  await expect(page.locator('code')).toHaveCount(0);
  expect(await page.evaluate((): string => JSON.stringify(sessionStorage) + JSON.stringify(localStorage))
    .then((storage: string): boolean => storage.includes(result.key))).toBe(false);
  return {mask: result.connection.mask, key: result.key};
}

async function manageBotDividends(owner: Account, admin: Account, moderator: Agent, botId: string, key: string): Promise<void> {
  const bot: Agent = {audience: 'bot', token: key};
  const read = 'get_bot_dividend_settings';
  const write = 'set_bot_dividend_settings';
  const path = '/bots/' + botId + '/dividends/settings';
  const initial = tool<BotDividendSettings>(bot, read);
  expect(initial).toEqual(await api<BotDividendSettings>(owner, path));
  expect(initial).toMatchObject({botId, username: 'study_news_bot', revision: '0'});
  const values = {dividendBaseRate: '1.25', dividendMaxBonusRate: '5'};
  const saved = tool<{revision: string}>(bot, write, {
    requestId: randomUUID(), reason: 'Ставки StudyBot', values,
    expectedRevision: initial.revision, expectedDefaultRevision: initial.defaultRevision, expectedDividendDay: initial.effectiveDay,
  });
  expect(saved).toMatchObject({status: 'confirmed', botId});
  expect(saved.revision).not.toBe(initial.revision);
  const custom = tool<BotDividendSettings>(moderator, read, {botId});
  expect(custom).toEqual({...initial, revision: saved.revision, values});

  const requestId = randomUUID();
  const reason = 'Изменить базовую ставку и вернуть общий бонус';
  const proposal = tool<Proposal>(moderator, write, {
    botId, requestId, reason, values: {dividendBaseRate: '1.5'}, clear: ['dividendMaxBonusRate'],
    expectedRevision: custom.revision, expectedDefaultRevision: custom.defaultRevision, expectedDividendDay: custom.effectiveDay,
  });
  expect(proposal).toMatchObject({requestId, kind: write, status: 'pending_confirmation'});
  const page = admin.page;
  await page.goto(mcp);
  const title = 'Изменить дивиденды @study_news_bot';
  await page.getByRole('link', {name: title}).click();
  await expect(page.getByRole('heading', {name: title})).toBeVisible();
  await expect(page.getByText(reason, {exact: true})).toBeVisible();
  const start = page.getByRole('time');
  await expect(start).toHaveAttribute('datetime', custom.effectiveDay + 'T00:00:00Z');
  await expect(start).toBeVisible();
  await expect(page.getByText('1,25% → 1,5%')).toBeVisible();
  await expect(page.getByText('5% → 2% по умолчанию')).toBeVisible();
  await capture(page, 'bot-dividends');
  expect(await api<BotDividendSettings>(owner, path)).toEqual(custom);
  await click(page, 'Подтвердить');
  await expect(page.getByRole('heading', {name: 'Поручение выполнено'})).toBeVisible();
  const confirmed = tool<Proposal & {result: {revision: string}}>(moderator, 'get_operation', {requestId});
  expect(confirmed).toMatchObject({intentId: proposal.intentId, kind: write, status: 'confirmed'});
  expect(confirmed.result.revision).not.toBe(custom.revision);
  const updated = {...custom, revision: confirmed.result.revision, values: {dividendBaseRate: '1.5'}};
  expect(tool<BotDividendSettings>(bot, read)).toEqual(updated);
  expect(await api<BotDividendSettings>(owner, path)).toEqual(updated);
}

async function publishBotNews(owner: Account, reader: Account, admin: Account, moderator: Agent, botId: string, key: string): Promise<void> {
  const title = 'Публикация бота ' + randomUUID().slice(0, 8);
  const agent: Agent = {audience: 'bot', token: key};
  const path = '/owner/bots/' + botId + '/publications';
  const ownerList = '/#' + path;
  await owner.page.goto(ownerList);
  await click(owner.page, 'Написать публикацию');
  await owner.page.getByLabel('Категория').selectOption('announcement');
  await owner.page.getByLabel('Заголовок').fill(title);
  await owner.page.getByLabel('Текст').fill('Черновик владельца.');
  await click(owner.page, 'Назад');
  const saved = response(owner.page, path);
  await click(owner.page, 'Сохранить и выйти');
  const created: NewsReceipt = await (await saved).json();
  await expect(owner.page.getByRole('heading', {name: 'Мои публикации'})).toBeVisible();
  expect(created.status).toBe('confirmed');
  expect(created.publication).toMatchObject({status: 'draft', draft: {title}});
  const publicationId = created.publication!.publicationId;
  const opened = tool<PublicationRecord>(agent, 'get_publication', {publicationId});
  expect(opened).toMatchObject({publicationId, status: 'draft', draft: {title, body: 'Черновик владельца.'}});

  const editedText = 'Текст обновлён ботом.';
  const edited = tool<NewsReceipt>(agent, 'update_publication', {
    publicationId, requestId: randomUUID(), expectedRevision: created.publication!.revision,
    content: {...created.publication!.draft, body: editedText},
  });
  expect(edited.status).toBe('confirmed');
  expect(edited.publication).toMatchObject({publicationId, status: 'draft', draft: {title, body: editedText}});
  expect(tool<PublicationRecord>(agent, 'get_publication', {publicationId})).toMatchObject({
    publicationId, status: 'draft', draft: {title, body: editedText},
  });

  await owner.page.reload();
  const row = owner.page.getByRole('button', {name: new RegExp(title)});
  await expect(row).toContainText('StudyBot');
  await row.click();
  await expect(owner.page.getByText(editedText, {exact: true})).toBeVisible();
  const visibleToOwner = await api<PublicationRecord>(owner, '/owner/publications/' + publicationId);
  expect(visibleToOwner).toMatchObject({publicationId, status: 'draft', draft: {body: editedText}, authorName: 'StudyBot'});
  await api(reader, '/news/' + publicationId, undefined, 404);

  const submitted = tool<NewsReceipt>(agent, 'submit_publication', {
    publicationId, requestId: randomUUID(), expectedRevision: edited.publication!.revision,
  });
  expect(submitted.status).toBe('confirmed');
  expect(submitted.publication).toMatchObject({publicationId, status: 'in_review', draft: {title, body: editedText}});
  await owner.page.goto(ownerList);
  await expect(owner.page.getByRole('button', {name: new RegExp(title)})).toContainText('На проверке');
  await api(reader, '/news/' + publicationId, undefined, 404);

  const review = tool<PublicationRecord>(moderator, 'get_publication', {id: publicationId});
  const decision = tool<Proposal>(moderator, 'approve_publication', {
    id: publicationId, requestId: randomUUID(), reason: 'Проверил текст',
    expectedRevision: review.revision, reviewedRevision: review.latestRevision,
  });
  expect(decision.status).toBe('pending_confirmation');
  await api(reader, '/news/' + publicationId, undefined, 404);
  await admin.page.goto(mcp);
  await admin.page.getByRole('link', {name: new RegExp('Опубликовать.*' + title)}).click();
  await expect(admin.page.getByRole('heading', {name: title})).toBeVisible();
  await expect(admin.page.getByText('@study_news_bot', {exact: true})).toBeVisible();
  await expect(admin.page.getByText(editedText, {exact: true})).toBeVisible();
  await expect(admin.page.getByText('Проверил текст', {exact: true})).toBeVisible();
  await capture(admin.page, 'approve-publication');
  await click(admin.page, 'Опубликовать');
  await expect(admin.page.getByRole('heading', {name: 'Новость опубликована'})).toBeVisible();
  expect(tool<Proposal>(moderator, 'get_operation', {requestId: decision.requestId})).toMatchObject({
    intentId: decision.intentId, status: 'confirmed', result: {publicationId, publicationStatus: 'published'},
  });

  const article = await api<NewsArticle>(reader, '/news/' + publicationId);
  expect(article).toMatchObject({publicationId, source: 'bot', botId, botName: 'StudyBot',
    username: expect.any(String), authorName: 'StudyBot', content: {title, body: editedText}});
  const feed = await api<NewsPage<NewsArticle>>(reader, '/news?feed=all');
  expect(feed.items.filter((item: NewsArticle): boolean => item.publicationId === publicationId)).toHaveLength(1);
  await reader.page.goto('/#/news/posts/' + publicationId);
  await expect(reader.page.getByRole('heading', {name: title})).toBeVisible();
  await expect(reader.page.getByText('@study_news_bot', {exact: true})).toBeVisible();
  await expect(reader.page.getByText(editedText, {exact: true})).toBeVisible();
  await expect(reader.page.getByText('StudyBot', {exact: true})).toHaveCount(1);
  await capture(reader.page, 'bot-publication');
}

function order(agent: Agent, marketId: string, side: 'buy' | 'sell'): QuotedProposal {
  const quote = tool<ExecutionQuote>(agent, 'get_trade_quote', {requestId: randomUUID(), marketId, side, quantity: '1'});
  expect(quote).toMatchObject({ticker: 'ALTO', side, quantity: '1', state: 'active', quoteId: expect.any(String)});
  expect(Date.parse(quote.expiresAt!) - Date.parse(quote.issuedAt)).toBe(quoteLifetimeMs);
  const command = {requestId: randomUUID(), quoteId: quote.quoteId};
  const proposed = tool<Proposal>(agent, side + '_shares', command);
  expect(proposed).toMatchObject({...command, status: 'pending_confirmation'});
  return {...proposed, quote};
}

async function directTrade(account: Account, marketId: string, side: 'buy' | 'sell', quantity: string): Promise<TradeResult> {
  const quote = await api<ExecutionQuote>(account, '/trade/quotes', {
    requestId: randomUUID(), marketId, side, quantity,
  });
  expect(quote).toMatchObject({state: 'active', quoteId: expect.any(String)});
  expect(Date.parse(quote.expiresAt!) - Date.parse(quote.issuedAt)).toBe(quoteLifetimeMs);
  const result = await api<TradeResult>(account, '/trades', {
    requestId: randomUUID(), quoteId: quote.quoteId, allowSlippage: false,
  });
  expect(result).toMatchObject({status: 'confirmed', receipt: {quoteId: quote.quoteId, executionMode: 'fixed'}});
  return result;
}

async function expiredOrder(player: Account, agent: Agent, marketId: string): Promise<QuotedProposal> {
  const page = player.page;
  const before = operations();
  const trade = order(agent, marketId, 'buy');
  const path = intents + '/' + trade.intentId;
  const pending = await api<AgentIntent>(player, path);
  expect(pending).toMatchObject({status: 'pending', audience: 'client', kind: 'buy_shares', quoteId: trade.quote.quoteId});
  expect(Date.parse(pending.expiresAt)).toBe(Date.parse(trade.quote.expiresAt!));
  expect(operations()).toBe(before);
  await expect.poll(async (): Promise<string> => (await api<AgentIntent>(player, path)).status).toBe('expired');
  expect(await api<ExecutionQuote | null>(player, '/trade/quotes?marketId=' + marketId)).toBeNull();
  await page.getByRole('link', {name: 'Профиль', exact: true}).click();
  await page.getByRole('link', {name: /Доступ агента/}).click();
  await page.getByRole('link', {name: /Покупка ALTO/}).click();
  await expect(page.getByRole('heading', {name: 'Срок поручения истёк'})).toBeVisible();
  await expect(page.getByText('К списанию', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: /Подтвердить сделку|Исполнить по текущей цене/})).toHaveCount(0);
  expect(await page.locator('main').evaluate((main: HTMLElement): boolean => main.scrollWidth === main.clientWidth)).toBe(true);
  await capture(page, 'trade-expired');
  const denied = await api<AgentIntent>(player, path + '/confirm', {
    requestId: randomUUID(), expectedRevision: pending.revision, allowSlippage: true,
  }, 422);
  expect(denied).toMatchObject({id: trade.intentId, status: 'expired'});
  expect(operations()).toBe(before);
  return trade;
}

function expectFixedReceipt(receipt: PersonalReceipt, quote: ExecutionQuote): void {
  expect(receipt).toMatchObject({
    executionMode: 'fixed', quoteId: quote.quoteId, priceMinor: quote.priceMinor,
    grossMinor: quote.grossMinor, feeMinor: quote.feeMinor, netMinor: quote.netMinor,
    quotedGrossMinor: quote.grossMinor, quotedFeeMinor: quote.feeMinor, quotedNetMinor: quote.netMinor,
  });
  expect(Date.parse(receipt.executedAt)).toBeGreaterThanOrEqual(Date.parse(quote.issuedAt));
  expect(Date.parse(receipt.executedAt)).toBeLessThan(Date.parse(quote.expiresAt!));
}

async function tradeOnce(player: Account, mover: Account, agent: Agent, marketId: string): Promise<Pick<Checkpoint,
  'playerConnection' | 'trade' | 'decisionId' | 'receiptId' | 'pendingId'>> {
  const page = player.page;
  const access = tool<{connectionId: string; userId: string}>(agent, 'get_my_access');
  expect(access.userId).toBe(player.session.user.id);
  let browserQuoteRequests = 0;
  const countQuoteRequests = (request: Request): void => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/v1/trade/quotes') && request.method() === 'POST') browserQuoteRequests++;
  };
  page.on('request', countQuoteRequests);
  const expired = await expiredOrder(player, agent, marketId);
  const moved = await directTrade(mover, marketId, 'buy', '10');
  expect(moved.receipt?.executionMode).toBe('fixed');
  const beforePlayerTrade = operations();
  const attempts: string[] = [];
  await page.route('**/api/v1' + intents + '/*/confirm', async (route: Route): Promise<void> => {
    expect(new URL(route.request().url()).pathname).toBe('/api/v1' + intents + '/' + trade.intentId + '/confirm');
    const body = route.request().postDataJSON();
    expect(body).not.toHaveProperty('allowSlippage');
    attempts.push(body.requestId);
    // Drop the reply only after the actual transaction has committed.
    const committed = await route.fetch();
    const outcome: AgentIntent = await committed.json();
    expect(committed.status(), outcome.audience === 'client' ? outcome.result?.status ?? outcome.status : outcome.status).toBe(200);
    if (outcome.audience !== 'client' || !outcome.result?.receipt) throw Error('Trade intent did not return a receipt');
    expect(outcome).toMatchObject({id: trade.intentId, status: 'confirmed', result: {status: 'confirmed'}});
    expectFixedReceipt(outcome.result.receipt, trade.quote);
    await route.abort('failed');
  });
  const trade = order(agent, marketId, 'buy');
  await page.goto(mcp + '/intents/' + trade.intentId);
  await click(page, 'Подтвердить сделку');
  await expect(page.getByText('Результат операции пока неизвестен.')).toBeVisible();
  expect(trade.intentId).not.toBe(expired.intentId);
  expect(trade.quote.quoteId).not.toBe(expired.quote.quoteId);
  expect(trade.quote.grossMinor).not.toBe(expired.quote.grossMinor);
  expect(attempts).toHaveLength(1);
  expect(browserQuoteRequests).toBe(0);
  page.off('request', countQuoteRequests);
  const decisionId = attempts[0]!;
  await page.goto('/#/balance');
  await page.reload();
  const restored = response(page, intents + '?requestId=' + decisionId, 'GET');
  await click(page, 'Проверить результат подключения или поручения');
  await expect(page.getByRole('heading', {name: 'Покупка исполнена'})).toBeVisible();
  await capture(page, 'trade-recovered');
  const result: AgentIntent = await (await restored).json();
  expect(result).toMatchObject({id: trade.intentId, requestId: trade.requestId, status: 'confirmed'});
  const receipt = tool<{result: {receipt: PersonalReceipt}}>(agent, 'get_operation', {requestId: trade.requestId}).result.receipt;
  expectFixedReceipt(receipt, trade.quote);
  expect(result.result).toMatchObject({receipt});
  expect(attempts).toHaveLength(1);
  const after = operations();
  const [confirmedBefore, , fillsBefore] = beforePlayerTrade.split('|').map(Number);
  const [confirmedAfter, , fillsAfter] = after.split('|').map(Number);
  expect(confirmedAfter).toBe(confirmedBefore! + 1);
  expect(fillsAfter).toBe(fillsBefore! + 1);
  const pending = order(agent, marketId, 'sell');
  await click(page, 'К поручениям');
  await expect(page.getByRole('link', {name: /Продажа ALTO/})).toBeVisible();
  await click(page, 'Отозвать доступ');
  await click(page, 'Отозвать доступ');
  await expect(page.getByRole('heading', {name: 'Доступ отозван'})).toBeVisible();
  await capture(page, 'agent-access-revoked');
  const refused = await page.request.post('/mcp/client', {headers: {authorization: 'Bearer ' + agent.token}});
  expect(refused.status()).toBe(401);
  await api(player, intents + '/' + pending.intentId + '/confirm', {requestId: randomUUID(), expectedRevision: '1'}, 409);
  expect(operations()).toBe(after);
  return {playerConnection: access.connectionId, trade, decisionId, receiptId: receipt.id, pendingId: pending.intentId};
}

async function adjust(admin: Account, agent: Agent, playerId: string): Promise<Proposal> {
  const page = admin.page;
  const before = operations();
  const {revision} = tool<{revision: string}>(agent, 'get_economy');
  const proposed = tool<Proposal>(agent, 'adjust_bc', {requestId: randomUUID(), expectedRevision: revision, reason,
    target: 'user', ownerId: playerId, amountMinor: '-100'});
  expect(proposed.status).toBe('pending_confirmation');
  await page.goto(mcp);
  await page.getByRole('link', {name: /Скорректировать баланс/}).click();
  await expect(page.getByText(reason, {exact: true})).toBeVisible();
  await expect(page.getByText('Сумма: −1,00 BC', {exact: true})).toBeVisible();
  expect(operations()).toBe(before);
  await click(page, 'Подтвердить действие');
  await expect(page.getByRole('heading', {name: 'Поручение выполнено'})).toBeVisible();
  const result = tool<{result: {operationId: string}}>(agent, 'get_operation', {requestId: proposed.requestId});
  const audit = tool<{items: object[]}>(agent, 'list_audit_events', {operationId: result.result.operationId});
  expect(audit.items).toMatchObject([{actorId: admin.session.user.id, reason}]);
  return proposed;
}

async function charge(owner: Account, player: Account, botId: string): Promise<Pick<Checkpoint, 'paymentId' | 'paymentOperation'>> {
  const agent = await merchant(owner.page);
  const before = operations();
  const payer = {kind: 'user', telegramId: String(playerTelegramId)};
  const command = {payer, amountMinor: '10000', purpose: 'Занятие по произношению', requestId: randomUUID(),
    expiresAt: new Date(Date.now() + 600000).toISOString()};
  const {payment} = tool<InvoiceResult>(agent, 'create_payment_request', command);
  expect(payment).toMatchObject({providerBotId: botId, status: 'open', payer: {kind: 'user', id: player.session.user.id}});
  const page = player.page;
  const path = '/payments/' + payment.id;
  await page.goto('/#' + path);
  await click(page, 'Оплатить');
  expect(operations()).toBe(before);
  const paid = response(page, path + '/pay');
  await click(page, 'Подтвердить оплату');
  await expect(page.getByRole('heading', {name: 'Услуга оплачена'})).toBeVisible();
  const receipt: WalletReceipt = await (await paid).json();
  expect(receipt).toMatchObject({kind: 'payment', status: 'confirmed', quote: {paymentId: payment.id, totalMinor: '10050'}});
  const view = tool<Invoice>(agent, 'get_operation', {paymentId: payment.id});
  expect(view).toMatchObject({status: 'paid', operationId: receipt.operationId});
  expect(view.balanceAfterMinor).toBeUndefined();
  return {paymentId: payment.id, paymentOperation: receipt.operationId!};
}

test('integrations initial', async ({browser}: {browser: Browser}): Promise<void> => {
  const owner = await open(browser, 200);
  const player = await open(browser, playerTelegramId);
  const admin = await open(browser, 100);
  const bots = await api<{items: RegisteredBot[]}>(owner, '/owner/bots');
  const bot = bots.items.find((b: RegisteredBot): boolean => b.username === 'study_news_bot')!;
  expect(bot.issue).toBeUndefined();
  // The news test traded ZEN. Use the other open market so price decay from
  // that fill cannot change the approved terms during UI navigation.
  const market = bots.items.find((b: RegisteredBot): boolean => b.issue?.symbol === 'ALTO')!.issue!;
  const botConnection = await connectBot(owner, bot.botId);
  const moderator = await consent(admin.page, 'admin');
  await publishBotNews(owner, player, admin, moderator, bot.botId, botConnection.key);
  await manageBotDividends(owner, admin, moderator, bot.botId, botConnection.key);
  const agent = await consent(player.page, 'client');
  const before = operations().split('|').map(Number);
  const trade = await tradeOnce(player, owner, agent, market.marketId);
  const adjustment = await adjust(admin, moderator, player.session.user.id);
  const payment = await charge(owner, player, bot.botId);
  const after = operations();
  const [confirmed, , fills, payments] = after.split('|').map(Number);
  expect(confirmed).toBe(before[0]! + 4);
  expect(fills).toBe(before[2]! + 2);
  expect(payments).toBe(before[3]! + 1);
  const state: Checkpoint = {botId: bot.botId, mask: botConnection.mask, ...trade, adjustment, ...payment, operations: after};
  writeFileSync(checkpoint, JSON.stringify(state), {mode: 0o600});
});

test('integrations restart', async ({browser}: {browser: Browser}): Promise<void> => {
  const state: Checkpoint = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const player = await open(browser, playerTelegramId);
  const admin = await open(browser, 100);
  const owner = await open(browser, 200);
  await player.page.goto(mcp);
  await expect(player.page.getByText('Разрешения отозваны')).toBeVisible();
  await player.page.getByRole('link', {name: /Покупка ALTO/}).filter({hasText: '№' + state.trade.intentId + ' ·'}).click();
  await expect(player.page.getByText('Чек №' + state.receiptId, {exact: false})).toBeVisible();
  const exact = await api<AgentIntent>(player, intents + '/' + state.trade.intentId + '/confirm',
    {requestId: state.decisionId, expectedRevision: '1'});
  expect(exact).toMatchObject({status: 'confirmed', result: {receipt: {
    id: state.receiptId, executionMode: 'fixed', quoteId: state.trade.quote.quoteId,
  }}});
  await api(owner, intents + '/' + state.trade.intentId, undefined, 404);
  const fresh = await consent(player.page, 'client');
  expect(tool<{connectionId: string}>(fresh, 'get_my_access').connectionId).not.toBe(state.playerConnection);
  await player.page.goto(mcp + '/intents/' + state.pendingId);
  await expect(player.page.getByText('Поручение №' + state.pendingId, {exact: false})).toBeVisible();
  await expect(player.page.getByRole('button', {name: 'Подтвердить сделку'})).toHaveCount(0);
  await api(player, intents + '/' + state.pendingId + '/confirm', {requestId: randomUUID(), expectedRevision: '1'}, 409);
  await admin.page.goto(mcp + '/intents/' + state.adjustment.intentId);
  await expect(admin.page.getByRole('heading', {name: 'Поручение выполнено'})).toBeVisible();
  await expect(admin.page.getByText(reason)).toBeVisible();
  const bot = await merchant(owner.page);
  expect(tool<Invoice>(bot, 'get_operation', {paymentId: state.paymentId})).toMatchObject({
    status: 'paid', operationId: state.paymentOperation,
  });
  await owner.page.goto('/#/owner/bots/' + state.botId + '/connections');
  await expect(owner.page.getByText(state.mask, {exact: true})).toBeVisible();
  await expect(owner.page.locator('code')).toHaveCount(0);
  await click(owner.page, 'Отозвать ключ');
  await click(owner.page, 'Отозвать ключ');
  await expect(owner.page.getByRole('heading', {name: 'Ключ отозван'})).toBeVisible();
  await capture(owner.page, 'key-revoked');
  const denied = await owner.page.request.post('/mcp/bot', {headers: {authorization: 'Bearer ' + bot.token}});
  expect(denied.status()).toBe(401);
  expect(operations()).toBe(state.operations);
});
