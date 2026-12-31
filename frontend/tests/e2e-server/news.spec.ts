import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {mobileScreens} from './mobile-layout';
import {expect, test} from '@playwright/test';
import type {Browser, Page, Response, Route} from '@playwright/test';
import type {ExecutionQuote, TradeResult} from '../../src/shared/data/contracts';
import type {Session} from '../../src/shared/data/economy-client';
import type {ListingRecord} from '../../src/shared/data/listing-contracts';
import type {NewsArticle, NewsPage, NewsReceipt, PublicationEvent, PublicationRecord} from '../../src/shared/data/news-contracts';
import type {RegisteredBot} from '../../src/shared/data/owner-contracts';

const checkpoint = process.env.BOTX_E2E_NEWS!;
const editor = 'study_editor';
const moderator = 'botx_moderator';
const username = 'study_news_bot';
const title = 'Произношение слов';
const first = 'В уроках появился звук. Выберите слово и нажмите на динамик.';
const latest = 'Теперь можно повторить фразу и сравнить своё произношение с образцом.';
const privateReason = 'Опишите, как включить звук';
const systemTitle = 'Новое в ленте BOTX';
const systemText = 'Новости ботов доступны без покупки акций.';
const systemReason = 'Объявление команды о запуске';
const marketTitle = 'Открытый урок ZEN';
const profileText = 'Карточки слов и тренировка произношения';
const ownerRoute = '/owner/bots/';
const publications = '/owner/publications/';
const queue = '/admin/publications/';
const publicationHistory = /История (изменений|модерации)/;

interface Account {
  page: Page;
  session: Session;
  rejectedGrant?: string;
}

interface State {
  botId: string;
  publicationId: string;
  originalRevision: string;
  activeRevision: string;
  systemId: string;
  portfolioId: string;
  balances: string;
}

function query(sql: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {encoding: 'utf8'}).trim();
}

function financialState(rejectedGrant?: string): string {
  const operations = query('SELECT request_id FROM operations ORDER BY id').split('\n');
  if (rejectedGrant) {
    expect(operations).toContain(rejectedGrant);
    operations.splice(operations.indexOf(rejectedGrant), 1);
  }
  const balances = query(`SELECT
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM wallets w),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY player_id,market_id) FROM positions p),
    (SELECT count(*) FROM postings),
    (SELECT count(*) FROM market_fills)`);
  return JSON.stringify({balances, operations});
}

function initData(id: number, name: string): string {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: randomUUID(), user: JSON.stringify({id, username: name}),
  });
  const key = createHmac('sha256', 'WebAppData').update(process.env.BOTX_TELEGRAM_BOT_TOKEN!).digest();
  const data = [...fields].map(([field, value]: [string, string]): string => field + '=' + value).join('\n');
  fields.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return fields.toString();
}

function response(page: Page, path: string, method: string): Promise<Response> {
  return page.waitForResponse((reply: Response): boolean =>
    reply.url().endsWith('/api/v1' + path) && reply.request().method() === method);
}

async function heading(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('heading', {name, level: 1, exact: true})).toBeVisible();
}

async function click(page: Page, name: string): Promise<void> {
  await page.getByRole('button', {name, exact: true}).click();
}

async function open(browser: Browser, id: number, name: string): Promise<Account> {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  await page.route('https://telegram.org/**', (route: Route): Promise<void> => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram = ' + JSON.stringify({WebApp: {initData: initData(id, name), platform: 'web'}}),
  }));
  const login = response(page, '/auth/telegram', 'POST');
  // The depleted reserve cannot fund the administrator. Every login records one rejected grant.
  const grant = id === 100 ? response(page, '/wallet/initial-grant', 'POST') : undefined;
  await page.goto('/#/balance');
  await heading(page, 'Баланс');
  const session: Session = await (await login).json();
  if (!grant) return {page, session};
  const reply = await grant;
  const rejectedGrant: string = reply.request().postDataJSON().requestId;
  expect(await reply.json()).toMatchObject({kind: 'grant', status: 'rejected', requestId: rejectedGrant});
  return {page, session, rejectedGrant};
}

async function api<T>({page, session}: Account, path: string, data?: object, status = 200): Promise<T> {
  const reply = await page.request.fetch('/api/v1' + path, {
    method: data ? 'POST' : 'GET', headers: {authorization: 'Bearer ' + session.accessToken}, ...(data && {data}),
  });
  expect(reply.status(), path).toBe(status);
  return reply.json();
}

const capture = mobileScreens('news-');

async function verifyBot(owner: Account, admin: Account): Promise<string> {
  const draft = {name: 'StudyBot', username, description: 'Карточки слов', category: 'Образование', links: ''};
  const {application} = await api<{application: ListingRecord}>(owner, '/owner/listings', {draft, requestId: randomUUID()});
  const path = '/listings/' + application.id + '/verification';
  const request = await api<{application: ListingRecord}>(owner, '/owner' + path, {
    requestId: randomUUID(), expectedRevision: application.revision, contact: '@' + editor,
  });
  const checked = await api<{application: ListingRecord}>(admin, '/admin' + path, {
    requestId: randomUUID(), expectedRevision: request.application.revision, decision: 'verified',
    telegramBotId: '90901', username, reason: 'Владелец подтвердил управление',
  });
  expect(checked.application).toMatchObject({status: 'draft', verification: {status: 'verified'}});
  const id = checked.application.botId!;
  expect(id).toMatch(/^[1-9]\d*$/);
  expect(await api(owner, ownerRoute + id)).not.toHaveProperty('issue');
  return id;
}

// The position belongs to the ZEN market from the rating test. StudyBot is never submitted for listing.
async function portfolioFixture(owner: Account, player: Account): Promise<RegisteredBot> {
  const bots = await api<NewsPage<RegisteredBot>>(owner, '/owner/bots');
  const bot = bots.items.find((item: RegisteredBot): boolean => item.issue?.symbol === 'ZEN')!;
  expect(bot.issue?.status).toBe('listed');
  await click(owner.page, 'Мои боты');
  await owner.page.locator('a[href="#' + ownerRoute + bot.botId + '"]').click();
  await click(owner.page, 'На бирже');
  await heading(owner.page, 'ZEN');
  await click(owner.page, 'Назад');
  await heading(owner.page, bot.name);
  await click(owner.page, 'Назад');
  await heading(owner.page, 'Мои боты');
  await click(owner.page, 'Назад');
  await heading(owner.page, 'Баланс');
  const quote = await api<ExecutionQuote>(player, '/trade/quotes', {
    requestId: randomUUID(), side: 'buy', marketId: bot.issue!.marketId, quantity: '1',
  });
  expect(quote).toMatchObject({state: 'active', quoteId: expect.any(String)});
  expect(Date.parse(quote.expiresAt!) - Date.parse(quote.issuedAt)).toBe(3_000);
  const trade = await api<TradeResult>(player, '/trades', {
    requestId: randomUUID(), quoteId: quote.quoteId, allowSlippage: false,
  });
  expect(trade).toMatchObject({status: 'confirmed', receipt: {quoteId: quote.quoteId, executionMode: 'fixed'}});
  expect(await api<ExecutionQuote | null>(player, '/trade/quotes?marketId=' + bot.issue!.marketId)).toBeNull();
  return bot;
}

async function publishMarketNews(owner: Account, admin: Account, bot: RegisteredBot): Promise<string> {
  const content = {category: 'update', title: marketTitle, body: 'Приходите на занятие в субботу.'};
  const draft = await api<NewsReceipt>(owner, ownerRoute + bot.botId + '/publications', {requestId: randomUUID(), content});
  const id = draft.publication!.publicationId;
  const submitted = await api<NewsReceipt>(owner, publications + id + '/submit', {
    requestId: randomUUID(), expectedRevision: draft.revision,
  });
  const result = await api<NewsReceipt>(admin, queue + id + '/decision', {requestId: randomUUID(),
    expectedRevision: submitted.revision, reviewedRevision: submitted.publication!.latestRevision,
    decision: 'approve', reason: 'Расписание проверено'});
  expect(result.publication?.status).toBe('published');
  return id;
}

async function profile(owner: Page, admin: Page): Promise<void> {
  await click(owner, 'Мои боты');
  const study = owner.getByRole('link', {name: /StudyBot/});
  await expect(study).toHaveCount(1);
  await capture(owner, 'dashboard');
  await study.click();
  await heading(owner, 'StudyBot');
  await expect(owner.getByText('Без торгов')).toBeVisible();
  await expect(owner.getByText('На бирже')).toHaveCount(0);
  await expect(owner.getByText('Кошелёк бота')).toBeVisible();
  await expect(owner.getByText('Награды')).toBeVisible();
  await capture(owner, 'cabinet');
  await click(owner, 'Профиль бота');
  await owner.getByLabel('Описание').fill(profileText);
  await click(owner, 'Отправить на проверку');
  await expect(owner.getByText('Сведения на проверке')).toBeVisible();
  await expect(owner.getByText('Карточки слов', {exact: true})).toBeVisible();
  await click(admin, 'Администрирование');
  await admin.getByRole('link', {name: 'Модерация профилей'}).click();
  await expect(admin.getByText(profileText)).toBeVisible();
  await capture(admin, 'profile-review');
  await click(admin, 'Одобрить');
  await admin.getByLabel('Причина').fill('Сведения проверены');
  await click(admin, 'Одобрить изменения');
  await heading(admin, 'Профиль одобрен');
  await click(owner, 'Обновить');
  await expect(owner.getByText(profileText)).toBeVisible();
}

async function createPost(page: Page, botId: string): Promise<string> {
  await click(page, 'Публикации');
  await click(page, 'Написать публикацию');
  await heading(page, 'Новая публикация');
  await expect(page.getByText('StudyBot')).toBeVisible();
  await page.getByLabel('Категория').selectOption('patchnote');
  await page.getByLabel('Заголовок').fill(title);
  await page.getByLabel('Текст').fill('Новое задание');
  await expect(page.getByRole('button', {name: 'Сохранить и посмотреть'})).toBeDisabled();
  await page.getByLabel('Версия').fill('1.0');
  await page.getByLabel('Список изменений').fill('Улучшили звук в наушниках.');
  await capture(page, 'editor');
  await click(page, 'Назад');
  await heading(page, 'Сохранить черновик?');
  await capture(page, 'confirm-save-draft');
  const saved = response(page, ownerRoute + botId + '/publications', 'POST');
  await click(page, 'Сохранить и выйти');
  const result: NewsReceipt = await (await saved).json();
  expect(result.publication).toMatchObject({source: 'bot', botId, botName: 'StudyBot', authorName: editor, status: 'draft'});
  await heading(page, 'Мои публикации');
  await page.getByRole('button', {name: new RegExp(title)}).click();
  await expect(page.getByText('Черновик', {exact: true})).toBeVisible();
  await click(page, 'Предпросмотр');
  return result.publication!.publicationId;
}

async function submit(page: Page, id: string, revision = false): Promise<void> {
  await heading(page, title);
  await expect(page.getByText(editor, {exact: true})).toBeVisible();
  const sent = response(page, publications + id + '/submit', 'POST');
  await click(page, revision ? 'Отправить изменения' : 'Отправить на проверку');
  const result: NewsReceipt = await (await sent).json();
  expect(result.publication).toMatchObject({publicationId: id, status: 'in_review'});
  await expect(page.getByText('На проверке', {exact: true})).toBeVisible();
  await expect(page.getByText(publicationHistory)).toHaveCount(0);
}

async function edit(page: Page, id: string, revision: boolean): Promise<void> {
  await click(page, revision ? 'Новая редакция' : 'Исправить');
  await page.getByLabel('Текст').fill(revision ? latest : first);
  if (revision) await page.getByLabel('Версия').fill('1.1');
  const saved = response(page, publications + id, 'PATCH');
  await click(page, 'Сохранить и посмотреть');
  const result: NewsReceipt = await (await saved).json();
  expect(result.publication?.publicationId).toBe(id);
  await expect(page.getByText(revision ? latest : first)).toBeVisible();
  if (!revision) await capture(page, 'preview');
  await submit(page, id, revision);
  if (revision) {
    await heading(page, 'Изменения отправлены');
    await capture(page, 'revision-review');
    await click(page, 'Открыть текущую версию');
    await expect(page.getByText(first)).toBeVisible();
    await expect(page.getByText(latest)).toHaveCount(0);
    await click(page, 'Назад');
    await heading(page, 'Изменения отправлены');
    await click(page, 'К публикациям');
    await expect(page.getByText('Опубликовано · Изменения на проверке')).toBeVisible();
    await capture(page, 'revision-list');
  }
}

async function decide(page: Page, id: string, approve: boolean): Promise<void> {
  await page.goto('/#/admin');
  await page.getByRole('link', {name: 'Модерация публикаций'}).click();
  await page.getByRole('button', {name: /StudyBot.*Произношение слов/}).click();
  await expect(page).toHaveURL(new RegExp('#/admin/publications/' + id + '$'));
  await heading(page, title);
  await expect(page.getByText(publicationHistory)).toHaveCount(0);
  await click(page, approve ? 'Одобрить' : 'Вернуть на доработку');
  await page.getByLabel('Причина').fill(approve ? 'Инструкция проверена' : privateReason);
  if (!approve) await capture(page, 'moderation');
  await click(page, approve ? 'Одобрить публикацию' : 'Вернуть публикацию');
  await heading(page, approve ? 'Публикация одобрена' : 'Отправлено на доработку');
}

async function systemNews(page: Page): Promise<string> {
  await page.goto('/#/admin');
  await page.getByRole('link', {name: 'Новости BOTX'}).click();
  await heading(page, 'Новости BOTX');
  await capture(page, 'system-list');
  await click(page, 'Написать новость');
  await heading(page, 'Новость BOTX');
  await page.getByLabel('Заголовок').fill(systemTitle);
  await page.getByLabel('Текст').fill('Первый вариант');
  await click(page, 'Предпросмотр');
  await expect(page.getByText('Первый вариант')).toBeVisible();
  await click(page, 'Редактировать');
  await expect(page.getByLabel('Заголовок')).toHaveValue(systemTitle);
  await page.getByLabel('Текст').fill(systemText);
  await capture(page, 'system-editor');
  await page.setViewportSize({width: 320, height: 480});
  await page.getByRole('button', {name: 'Предпросмотр'}).focus();
  await page.keyboard.press('Enter');
  await heading(page, 'Предпросмотр');
  await expect(page.getByText(systemText)).toBeVisible();
  await page.getByLabel('Причина публикации').fill(systemReason);
  await capture(page, 'system-preview');
  const published = response(page, '/admin/system-news', 'POST');
  await click(page, 'Опубликовать');
  const result: NewsReceipt = await (await published).json();
  expect(result.publication).toMatchObject({source: 'system', authorName: moderator, status: 'published'});
  await expect(page.getByText('Новость опубликована')).toBeVisible();
  await capture(page, 'system-published');
  await page.getByRole('button', {name: new RegExp(systemTitle)}).click();
  await heading(page, systemTitle);
  await expect(page.getByText('Команда BOTX')).toBeVisible();
  await expect(page.getByText(moderator)).toHaveCount(0);
  await capture(page, 'system-article');
  return result.publication!.publicationId;
}

async function beforeFirstPost(page: Page): Promise<void> {
  await page.goto('/#/news?feed=subscriptions');
  await click(page, 'Найти ботов');
  await page.getByLabel('Поиск').fill('@' + username);
  await page.getByRole('button', {name: /StudyBot.*@/}).click();
  await expect(page.getByText('Выбран 1 бот')).toBeVisible();
  await capture(page, 'directory');
  await click(page, 'Показать публикации');
  await heading(page, 'Новости StudyBot');
  await expect(page.getByRole('heading', {name: 'Публикаций пока нет'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'К странице бота'})).toHaveCount(0);
  await click(page, 'Подписаться');
  await click(page, 'Отписаться');
  await expect(page.getByRole('button', {name: 'Подписаться'})).toBeVisible();
  await click(page, 'Назад');
  await expect(page).toHaveURL(/#\/news\?feed=subscriptions$/);
  await page.goto('/#/balance');
  await heading(page, 'Баланс');
}

async function subscribe(player: Page, id: string): Promise<void> {
  await click(player, 'Новости');
  await player.getByRole('link', {name: /StudyBot/}).click();
  await expect(player).toHaveURL(new RegExp('#/news/posts/' + id + '[?]'));
  await heading(player, title);
  await expect(player.getByText(editor, {exact: true})).toBeVisible();
  await expect(player.getByText(first)).toBeVisible();
  await expect(player.getByText(privateReason)).toHaveCount(0);
  await expect(player.getByRole('button', {name: 'К странице бота'})).toHaveCount(0);
  await click(player, 'Подписаться');
  await expect(player.getByText('Отписаться')).toBeVisible();
  await expect(player.getByText('Ты подписан')).toBeVisible();
  await capture(player, 'subscribed');
  await click(player, 'К подпискам');
  await heading(player, 'Подписки');
  await expect(player.locator('article[data-publication-id="' + id + '"]')).toBeVisible();
}

async function feeds(page: Page, state: State): Promise<void> {
  await page.goto('/#/news');
  await heading(page, 'Новости');
  const posts = page.locator('article[data-publication-id]');
  await expect(posts).toHaveCount(3);
  const study = page.locator('article[data-publication-id="' + state.publicationId + '"]');
  await expect(study).toContainText('StudyBot');
  await expect(study).toContainText('@' + username);
  await expect(study).toContainText(editor);
  await expect(study).toContainText(latest);
  await expect(page.getByText(privateReason)).toHaveCount(0);
  await expect(page.getByText(systemReason)).toHaveCount(0);
  await capture(page, 'feed');
  await page.getByLabel('Категория').selectOption('patchnote');
  await expect(posts).toHaveCount(1);
  await expect(posts).toHaveAttribute('data-publication-id', state.publicationId);
  await page.getByLabel('Категория').selectOption('');
  await expect(posts).toHaveCount(3);
  await click(page, 'Все боты');
  await page.getByLabel('Поиск').fill('Study');
  await page.getByRole('button', {name: /StudyBot.*@/}).click();
  await click(page, 'Показать публикации');
  await expect(page).toHaveURL(new RegExp('botId=' + state.botId + '(&|$)'));
  await heading(page, 'Новости StudyBot');
  await expect(posts).toHaveCount(1);
  await click(page, 'События');
  await expect(page.getByRole('heading', {name: 'Публикаций пока нет'})).toBeVisible();
  await expect(posts).toHaveCount(0);
  await click(page, 'Патчноуты');
  await expect(posts).toHaveAttribute('data-publication-id', state.publicationId);
  await capture(page, 'patchnotes');
  await click(page, 'Все');
  await expect(page.getByRole('button', {name: 'Все', exact: true})).toHaveAttribute('aria-pressed', 'true');
  await study.getByRole('link').click();
  await expect(page.getByText('Отписаться')).toBeVisible();
  await heading(page, title);
  await expect(page.getByText(publicationHistory)).toHaveCount(0);
  await expect(page.getByText(first)).toHaveCount(0);
  await expect(page.getByText(latest)).toBeVisible();
  await expect(page.getByText(privateReason)).toHaveCount(0);
  await capture(page, 'current-article');
  await click(page, 'Назад');
  await heading(page, 'Новости StudyBot');
  await expect(page).toHaveURL(new RegExp('botId=' + state.botId + '(&|$)'));
  await click(page, 'Сбросить выбор');
  await expect(posts).toHaveCount(3);
  await click(page, 'Подписки');
  await expect(posts).toHaveCount(1);
  await expect(posts).toHaveAttribute('data-publication-id', state.publicationId);
  await click(page, 'Портфель');
  await expect(posts).toHaveCount(1);
  await expect(posts).toHaveAttribute('data-publication-id', state.portfolioId);
  await expect(posts).toContainText(marketTitle);
  await posts.getByRole('link').click();
  await heading(page, marketTitle);
  const botPage = page.getByRole('button', {name: 'К странице бота'});
  await expect(botPage).toBeVisible();
  await expect(page.getByText(publicationHistory)).toHaveCount(0);
  await capture(page, 'bot-article');
  await botPage.click();
  await heading(page, 'ZEN');
  await click(page, '7Д');
  await expect(page).toHaveURL(/[?]range=7d$/);
  const chart = page.url();
  await page.getByRole('link', {name: /Новости @/}).click();
  await expect(posts).toContainText(marketTitle);
  await expect(botPage).toBeVisible();
  await capture(page, 'bot-feed');
  await click(page, 'Назад');
  await expect(page).toHaveURL(chart);
  await heading(page, 'ZEN');
  await click(page, 'Назад');
  await heading(page, marketTitle);
  await click(page, 'Назад');
  await expect(page.getByRole('button', {name: 'Портфель'})).toHaveAttribute('aria-pressed', 'true');
  await expect(posts).toContainText(marketTitle);
  await page.getByRole('button', {name: /Новости BOTX/}).click();
  await heading(page, 'Новости BOTX');
  await expect(posts).toHaveCount(1);
  await expect(posts).toHaveAttribute('data-publication-id', state.systemId);
  await posts.getByRole('link').click();
  await heading(page, systemTitle);
  await expect(page.getByText(publicationHistory)).toHaveCount(0);
  await expect(page.getByText('Команда BOTX')).toBeVisible();
  await expect(page.getByText(systemText)).toBeVisible();
  await expect(page.getByText(moderator)).toHaveCount(0);
  await expect(page.getByText(systemReason)).toHaveCount(0);
  await expect(page.getByText(/Подписаться/)).toHaveCount(0);
}

async function histories(owner: Account, reader: Account, state: State): Promise<void> {
  const post = await api<PublicationRecord>(owner, publications + state.publicationId);
  expect(post).toMatchObject({status: 'published', activeRevision: state.activeRevision, draft: {body: latest}});
  const events = post.history!.items;
  expect(events.map((event: PublicationEvent): string => event.kind)).toEqual([
    'publication_approve', 'publication_submit', 'publication_save',
    'publication_approve', 'publication_submit', 'publication_save',
    'publication_return', 'publication_submit', 'publication_create',
  ]);
  expect(events[6]).toMatchObject({actorName: moderator, reason: privateReason});
  const visible = await api<NewsPage<NewsArticle>>(reader, '/news/' + state.publicationId + '/history');
  expect(visible.items.map((item: NewsArticle): string => item.revision)).toEqual([state.activeRevision, state.originalRevision]);
  for (const article of visible.items) {
    expect(article).toMatchObject({source: 'bot', botId: state.botId, botName: 'StudyBot', authorName: editor});
    expect(article).not.toHaveProperty('symbol');
    expect(article).not.toHaveProperty('reason');
    expect(article).not.toHaveProperty('authorId');
  }
  expect(await api(reader, '/me/subscriptions')).toMatchObject({items: [{botId: state.botId, name: 'StudyBot'}]});
  expect(await api(reader, '/news/' + state.systemId)).toMatchObject({source: 'system', authorName: 'Команда BOTX'});
  expect(query("SELECT actor_name,reason FROM news_events WHERE kind='system_publish'")).toBe(moderator + '|' + systemReason);
  expect(query("SELECT count(*) FROM markets m JOIN bots b ON b.id=m.bot_id WHERE b.telegram_id=90901")).toBe('0');
  expect(query('SELECT count(*) FROM operations JOIN news_requests USING(actor_id,request_id)')).toBe('0');
}

test('news initial', async ({browser}: {browser: Browser}): Promise<void> => {
  const [owner, reader, admin] = await Promise.all([open(browser, 200, editor), open(browser, 300, 'study_reader'),
    open(browser, 100, moderator)]);
  const botId = await verifyBot(owner, admin);
  await beforeFirstPost(reader.page);
  const zen = await portfolioFixture(owner, reader);
  const balances = financialState();
  const portfolioId = await publishMarketNews(owner, admin, zen);
  await profile(owner.page, admin.page);
  const publicationId = await createPost(owner.page, botId);
  await submit(owner.page, publicationId);
  await decide(admin.page, publicationId, false);
  await api(reader, publications + publicationId, undefined, 404);
  await api(reader, '/news/' + publicationId, undefined, 404);
  await click(owner.page, 'Обновить');
  await expect(owner.page.getByText(privateReason)).toBeVisible();
  await expect(owner.page.getByText(publicationHistory)).toHaveCount(0);
  await capture(owner.page, 'returned');
  await edit(owner.page, publicationId, false);
  await decide(admin.page, publicationId, true);
  await expect(admin.page.getByText('Инструкция проверена', {exact: true})).toBeVisible();
  await capture(admin.page, 'moderation-approved');
  await click(admin.page, 'Открыть публикацию');
  await expect(admin.page.getByText(first)).toBeVisible();
  await expect(admin.page.getByText('Инструкция проверена')).toHaveCount(0);
  await subscribe(reader.page, publicationId);
  const article = await api<NewsArticle>(reader, '/news/' + publicationId);
  expect(article.content.body).toBe(first);
  await click(owner.page, 'Обновить');
  await expect(owner.page.getByRole('button', {name: 'Новая редакция'})).toBeEnabled();
  await expect(owner.page.getByText(publicationHistory)).toHaveCount(0);
  await click(owner.page, 'Открыть в ленте');
  await expect(owner.page.getByText('Все новости бота')).toBeVisible();
  await expect(owner.page.getByText('Инструкция проверена')).toHaveCount(0);
  await capture(owner.page, 'published-article');
  await click(owner.page, 'К новостям');
  await heading(owner.page, 'Новости');
  await expect(owner.page).toHaveURL(/#\/news$/);
  await click(owner.page, 'Назад');
  await heading(owner.page, title);
  await click(owner.page, 'Назад');
  await edit(owner.page, publicationId, true);
  expect(await api(reader, '/news/' + publicationId)).toEqual(article);
  await decide(admin.page, publicationId, true);
  const next = await api<NewsArticle>(reader, '/news/' + publicationId);
  expect(next.publicationId).toBe(publicationId);
  expect(BigInt(next.revision)).toBeGreaterThan(BigInt(article.revision));
  expect(next.content.body).toBe(latest);
  const systemId = await systemNews(admin.page);
  const state: State = {botId, publicationId, originalRevision: article.revision, activeRevision: next.revision,
    portfolioId, systemId, balances};
  await feeds(reader.page, state);
  await histories(owner, reader, state);
  expect(financialState()).toEqual(state.balances);
  writeFileSync(checkpoint, JSON.stringify(state), {mode: 0o600});
  await Promise.all([owner.page.close(), reader.page.close(), admin.page.close()]);
});

test('news restart', async ({browser}: {browser: Browser}): Promise<void> => {
  const state: State = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const [owner, reader, admin] = await Promise.all([open(browser, 200, editor), open(browser, 300, 'study_reader'),
    open(browser, 100, moderator)]);
  await histories(owner, reader, state);
  await feeds(reader.page, state);
  await click(owner.page, 'Мои боты');
  await owner.page.getByRole('link', {name: /StudyBot/}).click();
  await expect(owner.page.getByText(profileText)).toBeVisible();
  await click(owner.page, 'Публикации');
  await owner.page.getByRole('button', {name: new RegExp(title)}).click();
  await expect(owner.page.getByText(latest)).toBeVisible();
  await expect(owner.page.getByText(publicationHistory)).toHaveCount(0);
  await expect(owner.page.getByText(privateReason)).toHaveCount(0);
  await expect(owner.page.getByText('Создан черновик')).toHaveCount(0);
  await expect(owner.page.getByRole('button', {name: 'Открыть в ленте'})).toBeVisible();
  await expect(owner.page.getByRole('button', {name: 'Новая редакция'})).toBeEnabled();
  await capture(owner.page, 'owner-published-detail');
  await click(admin.page, 'Администрирование');
  await admin.page.getByRole('link', {name: 'Новости BOTX'}).click();
  await admin.page.getByRole('button', {name: new RegExp(systemTitle)}).click();
  await expect(admin.page.getByText(systemText)).toBeVisible();
  await admin.page.goto('/#/admin/publications');
  await click(admin.page, 'Все публикации ботов');
  const published = admin.page.getByRole('button', {name: new RegExp(title + '.*Опубликовано')});
  await expect(published).toBeVisible();
  await expect(admin.page.getByText(systemTitle)).toHaveCount(0);
  await capture(admin.page, 'moderation-published-list');
  await published.click();
  await expect(admin.page.getByText(latest)).toBeVisible();
  await expect(admin.page.getByText(publicationHistory)).toHaveCount(0);
  await expect(admin.page.getByText(first)).toHaveCount(0);
  await expect(admin.page.getByText(privateReason)).toHaveCount(0);
  await capture(admin.page, 'moderation-published-detail');
  await click(admin.page, 'Открыть в ленте');
  await expect(admin.page.getByText('Все новости бота')).toBeVisible();
  await expect(admin.page.getByText(latest)).toBeVisible();
  await click(admin.page, 'Назад');
  await expect(admin.page.getByRole('button', {name: 'Открыть в ленте'})).toBeVisible();
  await click(admin.page, 'Назад');
  await expect(published).toBeVisible();
  expect(await api(admin, '/admin/publications')).toEqual({items: []});
  expect(await api(admin, '/admin/bot-profiles')).toEqual({items: []});
  expect(financialState(admin.rejectedGrant)).toEqual(state.balances);
  await Promise.all([owner.page.close(), reader.page.close(), admin.page.close()]);
});
