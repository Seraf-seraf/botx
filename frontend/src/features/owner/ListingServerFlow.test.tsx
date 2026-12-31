import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {RenderResult} from '@testing-library/react';
import type {Mock} from 'vitest';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {App} from '../../app/App';
import type {ListingRecord} from '../../shared/data/listing-contracts';

const now = '2026-03-01T10:00:00Z';
const owner = {id: '48', roles: ['player']};
const draft = {username: 'real_bot', name: 'Реальный бот', description: 'Поиск', category: 'Сервисы', links: ''};
const record: ListingRecord = {
  id: '36', status: 'draft', ownerId: owner.id, draft, updatedAt: now, revision: '1',
  verification: {status: 'unverified'}, moderation: {},
};
const root = '/api/v1/owner/listings';
const botsPath = '/api/v1/owner/bots';
const detail = root + '/36';
const scrollTo = HTMLElement.prototype.scrollTo;
beforeEach(() => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  HTMLElement.prototype.scrollTo = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  HTMLElement.prototype.scrollTo = scrollTo;
  window.location.hash = '';
  sessionStorage.clear();
  localStorage.clear();
});

function open(
  route: string,
  respond: (path: string, options: RequestInit) => Response | Promise<Response>,
  backButton?: object,
): {fetch: Mock<(path: string, options: RequestInit) => Promise<Response>>; view: RenderResult} {
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed', BackButton: backButton}});
  const fetch = vi.fn(async (path: string, options: RequestInit): Promise<Response> => {
    if (path === '/api/v1/auth/telegram') return Response.json({accessToken: 'token', user: owner});
    if (path === '/api/v1/wallet') return Response.json({availableMinor: '100', lockedMinor: '0', granted: true, ready: true});
    return respond(path, options);
  });
  vi.stubGlobal('fetch', fetch);
  window.location.hash = '#' + route;
  const view = render(<App />);
  return {fetch, view};
}

async function click(name: string): Promise<void> {
  fireEvent.click(await screen.findByRole('button', {name}));
}

function fill(label: string | RegExp, value: string): void {
  fireEvent.change(screen.getByLabelText(label), {target: {value}});
}

it.each(['browser', 'screen'])('returns through the original owner list after discarding via %s Back', async (via: string): Promise<void> => {
  const goBack = async (): Promise<void> => {
    if (via === 'browser') act((): void => window.history.back());
    else await click('Назад');
  };
  open('/profile', (): Response => Response.json({items: []}));
  fireEvent.click(await screen.findByRole('link', {name: 'Мои боты'}));
  await click('Подать заявку');
  await screen.findByRole('heading', {name: 'Добавить бота'});
  fill('Telegram username', '@trialprofile_bot');
  await goBack();
  await click('Выйти без сохранения');
  await screen.findByRole('heading', {name: 'Мои боты'});
  await goBack();
  await screen.findByRole('heading', {name: 'Профиль'});
  expect(window.location.hash).toBe('#/profile');
});

it('keeps the creation heading while typing and exits a direct link to the owner list', async (): Promise<void> => {
  open('/owner/applications/new', (): Response => Response.json({items: []}));
  await screen.findByRole('heading', {name: 'Добавить бота'});
  fill('Название', draft.name);
  expect(screen.getByRole('heading', {name: 'Добавить бота'})).toBeVisible();
  await click('Назад');
  await click('Выйти без сохранения');
  await screen.findByRole('heading', {name: 'Мои боты'});
  expect(window.location.hash).toBe('#/owner/bots');
});

it('uses Telegram Back and a data-router blocker to protect a new draft and return to owner list', async () => {
  let back: (() => void) | undefined;
  const backButton = {
    show: vi.fn(), hide: vi.fn(), onClick: (fn: () => void) => { back = fn; }, offClick: () => { back = undefined; },
  };
  const {fetch} = open('/owner/bots', () => Response.json({items: []}), backButton);
  await click('Подать заявку');
  await screen.findByText('Добавить бота');
  fill('Название', 'Сохранить текст');
  expect(backButton.show).toHaveBeenCalled();
  act(() => back!());
  expect(await screen.findByText('Сохранить изменения?')).toBeInTheDocument();
  await click('Продолжить');
  expect(screen.getByLabelText('Название')).toHaveValue('Сохранить текст');
  act(() => window.history.back());
  await screen.findByText('Сохранить изменения?');
  await click('Выйти без сохранения');
  await screen.findByText('Добавь своего бота');
  act(() => back!());
  expect(await screen.findByText('Выйти')).toBeInTheDocument();
  expect(fetch.mock.calls.filter(([path, options]) => path.startsWith(root) && options.method !== 'GET')).toHaveLength(0);
});

it('shows the username rule that blocks the listing and clears it after correction', async () => {
  open('/owner/applications/new', () => Response.json({items: []}));
  const username = await screen.findByLabelText(/Telegram username/);
  fill('Название', draft.name);
  fill('Описание', draft.description);
  fill('Категория', draft.category);
  fill(/Telegram username/, '@табакошка');
  fireEvent.blur(username);
  expect(screen.getByText('Только латинские буквы, цифры и _')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  fill(/Telegram username/, '@real bot');
  expect(screen.getByText('Укажи username без пробелов')).toBeVisible();
  fill(/Telegram username/, '@real_bot');
  expect(username).toHaveAttribute('aria-invalid', 'false');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeEnabled();
});

it('counts trimmed characters and only blocks incomplete drafts that exceed a field limit', async () => {
  const {fetch} = open('/owner/applications/new', () => Response.json({items: []}));
  const save = await screen.findByRole('button', {name: 'Сохранить черновик'});
  const name = '🟢'.repeat(256);
  fill('Название', name + 'а');
  expect(save).toBeDisabled();
  expect(screen.getByText('Сократите название до 256 символов')).toBeVisible();
  fill('Название', ' ' + name + ' ');
  expect(save).toBeEnabled();
  fill(/Ссылка/, 'https://example.org/' + 'a'.repeat(2048));
  expect(save).toBeDisabled();
  expect(screen.getByText('Сократите ссылку до 2048 символов')).toBeVisible();
  fill(/Ссылка/, '');
  expect(save).toBeEnabled();
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  expect(fetch.mock.calls.filter(([path, options]) => path === root && options.method === 'POST')).toHaveLength(0);
});

it('creates a draft, saves a contact, waits for manual decisions, retries a failure and submits once', async () => {
  let current = record;
  const writes: {path: string; method?: string; body: Record<string, unknown>}[] = [];
  const {fetch} = open('/owner/applications/new', (path, options) => {
    if (path === detail && options.method === 'GET') return Response.json(current);
    const body = JSON.parse(String(options.body));
    writes.push({path, method: options.method!, body});
    if (path === root || path === detail) {
      current = {...current, draft: body.draft, revision: String(writes.length)};
    } else if (path === detail + '/verification') {
      current = {...current, revision: current.revision === '3' ? '4' : '6', verification: {status: 'pending', requestedAt: now}};
    } else if (path === detail + '/submit') {
      current = {...current, status: 'pending', revision: '8'};
    }
    return Response.json({requestId: body.requestId, code: 'ok', status: 'confirmed', application: current});
  });
  await screen.findByText('Добавить бота');
  fill('Название', draft.name);
  await click('Сохранить черновик');
  await click('Продолжить заполнение');
  expect(screen.getByRole('heading', {name: 'Заявка на листинг'})).toBeVisible();
  fill(/Telegram username/, draft.username);
  fill('Описание', draft.description);
  fill('Категория', draft.category);
  await click('Продолжить');
  await screen.findByText(/в личных сообщениях Telegram/);
  expect(screen.getByText('Владелец · №48')).toBeInTheDocument();
  fill('Контакт в Telegram', 'а'.repeat(257));
  fill('Комментарий', 'а'.repeat(1025));
  expect(screen.getByText('Сократите контакт до 256 символов')).toBeVisible();
  expect(screen.getByText('Сократите комментарий до 1024 символов')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Запросить проверку'})).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Сохранить и выйти'})).toBeDisabled();
  fill('Контакт в Telegram', '@contact');
  fill('Комментарий', 'Свяжитесь вечером');
  await click('Запросить проверку');
  await screen.findByText('Проверяем управление');
  expect(writes.map(({path, method}) => [path, method])).toEqual([
    [root, 'POST'], [detail, 'PATCH'], [detail, 'PATCH'], [detail + '/verification', 'POST'],
  ]);
  expect(writes[1]?.body.expectedRevision).toBe('1');
  expect(writes[2]?.body.draft).toMatchObject({contact: '@contact', verificationComment: 'Свяжитесь вечером'});
  expect(writes[3]?.body).toMatchObject({contact: '@contact', expectedRevision: '3'});
  await click('Проверить статус');
  await waitFor(() => expect(screen.getByRole('button', {name: 'Проверить статус'})).toBeEnabled());
  expect(screen.getByText('Проверяем управление')).toBeInTheDocument();
  current = {...current, revision: '5', verification: {status: 'failed', requestedAt: now, decidedAt: now, reason: 'Не удалось связаться'}};
  await click('Проверить статус');
  await screen.findByText('Не удалось связаться');
  await click('Дополнить данные');
  await click('Запросить проверку');
  await screen.findByText('Проверяем управление');
  expect(writes[4]?.body.expectedRevision).toBe('5');
  current = {...current, revision: '7', botId: '51', telegramBotId: '450',
    verification: {status: 'verified', requestedAt: now, decidedAt: now}};
  await click('Проверить статус');
  await click('Проверить заявку');
  await screen.findByText('Проверь заявку');
  expect(screen.queryByText(/Алексей Морозов/)).toBeNull();
  const button = screen.getByRole('button', {name: 'Отправить заявку'});
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText('На рассмотрении');
  expect(writes.at(-1)).toMatchObject({path: detail + '/submit', body: {expectedRevision: '7'}});
  expect(new Set(writes.map(({body}) => body.requestId)).size).toBe(6);
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/submit'))).toHaveLength(1);
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});

it('loads a photo only for registered bots with a valid username and keeps the cabinet usable on failure', async (): Promise<void> => {
  const bot = {name: draft.name, username: draft.username, botId: '57', telegramBotId: '17', revision: '1', profile: draft};
  const {view} = open('/owner/bots', (path: string): Response => path === botsPath ? Response.json({items: [
    bot, {...bot, botId: '58', username: '../invalid', name: 'Другой бот'},
    {name: 'Черновик', username: 'draft_bot', application: {id: '35', status: 'draft', verification: 'unverified'}},
  ]}) : Response.json(bot));
  const entry = await screen.findByRole('link', {name: /Реальный бот/});
  expect(view.container.querySelectorAll('img')).toHaveLength(1);
  expect(entry.querySelector('img')).toHaveAttribute('src', 'https://t.me/i/userpic/320/real_bot.jpg');
  fireEvent.click(entry);
  await screen.findByRole('heading', {name: draft.name});
  const photo = view.container.querySelector('img');
  expect(photo).toHaveAttribute('src', 'https://t.me/i/userpic/320/real_bot.jpg');
  fireEvent.error(photo!);
  expect(view.container.querySelector('[data-icon="robot"]')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Профиль бота'})).toBeEnabled();
});

it('paginates without per-card reads, retries list errors and loads the selected detail separately', async () => {
  let count = 0;
  const bot = {name: draft.name, username: draft.username, application: {id: record.id, status: 'draft', verification: 'unverified'}};
  const {fetch} = open('/owner/bots', (path) => {
    if (path === botsPath) {
      if (++count === 1) return Response.json({code: 'storage'}, {status: 503});
      return Response.json({items: [bot], nextCursor: 'draft.36'});
    }
    if (path === botsPath + '?cursor=draft.36') {
      return Response.json({items: [{...bot, name: 'Второй', application: {...bot.application, id: '31'}}]});
    }
    return Response.json({code: 'not_found'}, {status: 404});
  });
  await screen.findByText('Не удалось загрузить ботов');
  await click('Повторить');
  await click('Следующая страница');
  const second = await screen.findByRole('link', {name: /Второй/});
  expect(screen.queryByText(draft.name)).toBeNull();
  expect(fetch.mock.calls.filter(([path]) => path.startsWith(botsPath + '/'))).toHaveLength(0);
  expect(fetch.mock.calls.filter(([path]) => path.startsWith(root + '/'))).toHaveLength(0);
  fireEvent.click(second);
  await screen.findByText('Заявка не найдена.');
  expect(fetch.mock.calls.at(-1)?.[0]).toBe(root + '/31');
  await click('Назад');
  expect(await screen.findByText('Мои боты')).toBeInTheDocument();
});

it('keeps the session alive after denied detail and cancels a late result on navigation', async () => {
  let resolve!: (response: Response) => void;
  let signal: AbortSignal | undefined;
  let first = true;
  open('/owner/applications/36/edit', (path, options) => {
    if (path === botsPath) return Response.json({items: []});
    if (first) {
      first = false;
      return Response.json({code: 'forbidden'}, {status: 403});
    }
    signal = options.signal!;
    return new Promise((done) => { resolve = done; });
  });
  await screen.findByText('Нет доступа');
  await click('Повторить');
  await screen.findByText('Загрузка заявки…');
  await click('Назад');
  await screen.findByText('Добавь своего бота');
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(Response.json(record)));
  expect(screen.queryByDisplayValue(draft.name)).toBeNull();
  await click('Назад');
  expect(await screen.findByText('Выйти')).toBeInTheDocument();
});

it.each(['revision', 'rejected'] as const)('shows the server %s reason without a made-up moderator', async (status) => {
  open('/owner/applications/36/status', () => Response.json({...record, status, moderation: {reason: 'Причина решения'}}));
  await screen.findByText('Причина решения');
  expect(screen.queryByText('Модератор')).toBeNull();
  if (status === 'revision') {
    await click('Исправить заявку');
    expect(await screen.findByLabelText('Название')).toHaveValue(draft.name);
  } else {
    expect(screen.queryByText('Исправить заявку')).toBeNull();
  }
});

it('shows only exact base prices and reserve of an approved market awaiting trading', async () => {
  open('/owner/applications/36/edit', () => Response.json({...record, status: 'approved', botId: '57', market: {
    id: '5', ticker: 'REAL', status: 'awaiting_open', basePriceMinor: '1',
    issuedQuantity: '9223372036854775807', reserveQuantity: '9223372036854775807',
    baseCapitalizationMinor: '9223372036854775807',
  }}));
  await screen.findByText('Базовая цена');
  expect(screen.getByText('0,01 BC')).toBeInTheDocument();
  expect(screen.getByText('Базовая капитализация')).toBeInTheDocument();
  expect(screen.getByText('92 233 720 368 547 758,07 BC')).toBeInTheDocument();
  expect(screen.getAllByText('9 223 372 036 854 775 807 акций')).toHaveLength(2);
  expect(screen.getByText('В резерве')).toBeInTheDocument();
  expect(screen.getByText(/Торги ещё не открыты/)).toBeInTheDocument();
  expect(screen.queryByText('Торги открыты')).toBeNull();
  expect(screen.queryByRole('link', {name: 'Текущий статус на бирже'})).toBeNull();
  expect(screen.getByRole('link', {name: /Публикации Реальный бот/})).toHaveAttribute('href', '#/owner/bots/57/publications');
});

it('after reload treats missing receipt and old draft as inconclusive, allows comparison and retry, never writes', async () => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.owner.48', JSON.stringify({requestId, kind: 'submit', target: '36'}));
  let found = false;
  const {fetch} = open('/owner/applications/36/review', (path) => {
    if (path === '/api/v1/listing/requests/' + requestId) {
      return found ? Response.json({status: 'confirmed', code: 'ok', requestId, application: {...record, status: 'pending'}})
        : Response.json({code: 'not_found'}, {status: 404});
    }
    return Response.json({...record, status: found ? 'pending' : 'draft', events: [{
      id: '1', revision: '1', kind: 'draft_created', createdAt: now, status: 'draft', verification: 'unverified',
    }]});
  });
  await screen.findByText(/Результат пока неизвестен/);
  await click('Сверить данные');
  await screen.findByText(/Создан черновик/);
  expect(screen.queryByText('Отправить заявку')).toBeNull();
  expect(sessionStorage.getItem('botx.listing.owner.48')).toContain(requestId);
  found = true;
  await click('Проверить результат');
  await screen.findByText('На рассмотрении');
  expect(fetch.mock.calls.filter(([path, options]) => !path.endsWith('/telegram') && options.method !== 'GET')).toHaveLength(0);
  expect(sessionStorage.length).toBe(0);
});

it('reconciles an interrupted submit with the same request and revision, never trusting an earlier draft read', async () => {
  const submitted: string[] = [];
  let requestId = '';
  const verified = {...record, verification: {status: 'verified', requestedAt: now, decidedAt: now}};
  const {fetch} = open('/owner/applications/36/review', (path, options) => {
    if (path === detail + '/submit') {
      submitted.push(String(options.body));
      requestId = JSON.parse(String(options.body)).requestId;
      if (submitted.length === 1) throw Error('timeout');
      return Response.json({status: 'confirmed', code: 'ok', requestId, application: {...verified, status: 'pending'}});
    }
    if (path === '/api/v1/listing/requests/' + requestId) return Response.json({code: 'not_found'}, {status: 404});
    return Response.json({...verified, status: submitted.length > 1 ? 'pending' : 'draft'});
  });
  await click('Отправить заявку');
  await screen.findByText('На рассмотрении');
  expect(fetch.mock.calls.filter(([path]) => path.startsWith('/api/v1/listing/requests/'))).toHaveLength(1);
  expect(submitted).toHaveLength(2);
  expect(submitted[0]).toBe(submitted[1]);
  expect(JSON.parse(submitted[1]!)).toEqual({requestId, expectedRevision: '1'});
  expect(sessionStorage.length).toBe(0);
});

it('can inspect a restored creation without its payload and return to the wallet without posting again', async () => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.owner.48', JSON.stringify({requestId, kind: 'create'}));
  const {fetch} = open('/owner/bots', (path) => {
    if (path === root) return Response.json({items: [record]});
    if (path === detail) return Response.json(record);
    return Response.json({code: 'not_found'}, {status: 404});
  });
  await click('Сверить данные');
  await click('№36 · Реальный бот');
  await screen.findByText('История заявки');
  await click('К списку заявок');
  await screen.findByText('Текущие заявки');
  await click('К балансу');
  await screen.findByText('Выйти');
  expect(sessionStorage.getItem('botx.listing.owner.48')).toContain(requestId);
  expect(fetch.mock.calls.filter(([path, options]) => !path.endsWith('/telegram') && options.method !== 'GET')).toHaveLength(0);
});

it('allows editing a too-large draft after an exact retry reports 413', async () => {
  const bodies: string[] = [];
  open('/owner/applications/new', (path, options) => {
    if (path !== root) return Response.json({code: 'not_found'}, {status: 404});
    bodies.push(String(options.body));
    if (bodies.length === 1) throw Error('lost');
    if (bodies.length === 2) return Response.json({code: 'payload_too_large'}, {status: 413});
    const body = JSON.parse(String(options.body));
    return Response.json({requestId: body.requestId, code: 'ok', status: 'confirmed', application: {...record, draft: body.draft}});
  });
  await screen.findByText('Добавить бота');
  fill('Описание', draft.description);
  await click('Сохранить черновик');
  await screen.findByText(/Заявка слишком большая/);
  expect(sessionStorage.length).toBe(0);
  expect(bodies[0] === bodies[1]).toBe(true);
  await click('Вернуться к заявке');
  fill('Описание', 'Коротко');
  await click('Сохранить черновик');
  await screen.findByText('Черновик сохранён');
  expect(bodies).toHaveLength(3);
  expect(JSON.parse(bodies[2]!).requestId).not.toBe(JSON.parse(bodies[0]!).requestId);
});

it('preserves the created id when refreshing a stale PATCH from the new form', async () => {
  const current = {...record, id: '43', draft: {...draft, name: 'Свежие данные'}, revision: '2'};
  const calls: string[] = [];
  const {fetch} = open('/owner/applications/new', (path, options) => {
    calls.push(options.method + ' ' + path);
    if (options.method === 'GET') return Response.json(current);
    const {requestId, expectedRevision} = JSON.parse(String(options.body));
    if (expectedRevision === '1') return Response.json({code: 'stale', status: 'rejected', requestId}, {status: 409});
    return Response.json({code: 'ok', status: 'confirmed', requestId, application: {...current, revision: expectedRevision ? '3' : '1'}});
  });
  await screen.findByText('Добавить бота');
  fill('Название', draft.name);
  await click('Сохранить черновик');
  await click('Продолжить заполнение');
  fill('Название', 'Исправлено');
  await click('Сохранить черновик');
  await screen.findByText(/Заявка изменилась/);
  await click('Обновить заявку');
  expect(await screen.findByLabelText('Название')).toHaveValue('Свежие данные');
  fill('Название', 'После обновления');
  await click('Сохранить черновик');
  await screen.findByText('Черновик сохранён');
  expect(calls).toEqual(['POST ' + root, 'PATCH ' + root + '/43', 'GET ' + root + '/43', 'PATCH ' + root + '/43']);
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).expectedRevision).toBe('2');
});

it('uses the refreshed contact and comment after a concurrent contact edit cancels the pending check', async () => {
  const old = {...record, draft: {...draft, contact: '@oldcontact', verificationComment: 'Старый'},
    verification: {status: 'pending', requestedAt: now}};
  const current = {...record, revision: '2', draft: {...draft, contact: '@newcontact', verificationComment: 'Новый'}};
  let reads = 0;
  const {fetch} = open('/owner/applications/36/verification', (_path, options) => {
    if (options.method === 'GET') return Response.json(++reads === 1 ? old : current);
    const {requestId} = JSON.parse(String(options.body));
    return Response.json({requestId, code: 'ok', status: 'confirmed',
      application: {...current, revision: '3', verification: old.verification}});
  });
  await screen.findByText('@oldcontact');
  await click('Проверить статус');
  expect(await screen.findByLabelText('Контакт в Telegram')).toHaveValue('@newcontact');
  expect(screen.getByLabelText('Комментарий')).toHaveValue('Новый');
  await click('Запросить проверку');
  await screen.findByText('Проверяем управление');
  expect(fetch.mock.calls.some(([, options]) => options.method === 'PATCH')).toBe(false);
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toMatchObject({contact: '@newcontact', expectedRevision: '2'});
});

function draftRegistry(item: ListingRecord): Response {
  const {name, username} = item.draft;
  return Response.json({items: [{name, username, application: {
    id: item.id, status: item.status, verification: item.verification.status,
  }}]});
}

it.each(['lookup', 'submit'])('stays on another draft when a delayed %s confirms the first application', async (step) => {
  let requestId: string = crypto.randomUUID();
  const first = {...record, id: '43', verification: {status: 'verified', requestedAt: now, decidedAt: now}};
  const other = {...record, id: '44', draft: {...draft, name: 'Другая заявка'}};
  const lookup = step === 'lookup';
  if (lookup) sessionStorage.setItem('botx.listing.owner.48', JSON.stringify({requestId, kind: 'submit', target: first.id}));
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => { finish = resolve; });
  const {fetch} = open(lookup ? '/owner/bots' : '/owner/applications/43/review', (path, options) => {
    if (path === botsPath) return draftRegistry(other);
    if (path === root) return Response.json({items: [other]});
    if (path === root + '/44') return Response.json(other);
    if (path === root + '/43') return Response.json(first);
    if (path === root + '/43/submit') requestId = JSON.parse(String(options.body)).requestId;
    return delayed;
  });
  if (lookup) {
    fireEvent.click(await screen.findByRole('link', {name: /Другая заявка/}));
  } else {
    await click('Отправить заявку');
    await screen.findByText('Отправляем заявку');
    act(() => { window.location.hash = '#/owner/applications/44/edit'; });
  }
  await screen.findByText('Заявка №44 · Другая заявка');
  await act(async () => finish(Response.json({requestId, status: 'confirmed', code: 'ok', application: {...first, status: 'pending'}})));
  expect(sessionStorage.getItem('botx.listing.owner.48')).toBeNull();
  const retry = screen.queryByRole('button', {name: 'Проверить результат'});
  if (retry) await act(async () => { fireEvent.click(retry); });
  expect(screen.queryAllByText(/Запрос отклонён|Проверь соединение/)).toHaveLength(0);
  expect(await screen.findByLabelText('Название')).toHaveValue(other.draft.name);
  expect(window.location.hash).toBe('#/owner/applications/44/edit');
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/submit'))).toHaveLength(lookup ? 0 : 1);
  expect(fetch.mock.calls.filter(([path]) => path === '/api/v1/listing/requests/' + requestId)).toHaveLength(lookup ? 1 : 0);
});

it('keeps the owner list and unrelated detail readable while a restored update remains unknown', async () => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.owner.48', JSON.stringify({requestId, kind: 'update', target: '43'}));
  const other = {...record, id: '44', draft: {...draft, name: 'Другая заявка'}};
  const {fetch} = open('/owner/bots', (path) => {
    if (path === botsPath) return draftRegistry(other);
    if (path === root) return Response.json({items: [other]});
    if (path === root + '/44') return Response.json(other);
    if (path === root + '/43') return Response.json({...record, id: '43'});
    return Response.json({code: 'not_found'}, {status: 404});
  });
  await screen.findByText(/Результат пока неизвестен/);
  fireEvent.click(await screen.findByRole('link', {name: /Другая заявка/}));
  await screen.findByText('Заявка №44 · Другая заявка');
  expect(screen.queryByText('Сохранить черновик')).toBeNull();
  await click('К списку заявок');
  await screen.findByRole('link', {name: /Другая заявка/});
  await click('Сверить данные');
  await screen.findByText('Заявка №43 · Реальный бот');
  expect(sessionStorage.getItem('botx.listing.owner.48')).toContain(requestId);
  expect(fetch.mock.calls.filter(([path, options]) => !path.endsWith('/telegram') && options.method !== 'GET')).toHaveLength(0);
});
