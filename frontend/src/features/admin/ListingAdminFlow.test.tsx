import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {Mock} from 'vitest';
import {App} from '../../app/App';
import type {AdminDecision, ListingRecord} from '../../shared/data/listing-contracts';

const now = '2026-03-01T10:00:00Z';
const admin = {id: '22', roles: ['player', 'admin']};
const record: ListingRecord = {
  id: '36', status: 'draft', ownerId: '37', updatedAt: now, revision: '4',
  draft: {
    username: 'real_bot', name: 'Реальный бот', description: 'Поиск', category: 'Сервисы',
    links: '', contact: '@owner', verificationComment: 'Свяжитесь вечером',
  },
  verification: {status: 'pending', requestedAt: now}, moderation: {},
};
const root = '/api/v1/admin/listings';
const detail = root + '/36';
const scrollTo = HTMLElement.prototype.scrollTo;
beforeEach(() => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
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
  user: typeof admin = admin,
): Mock<(path: string, options: RequestInit) => Promise<Response>> {
  const fetch = vi.fn(async (path: string, options: RequestInit): Promise<Response> => {
    if (path === '/api/v1/auth/telegram') return Response.json({accessToken: 'token', user});
    if (path === '/api/v1/wallet') return Response.json({availableMinor: '100', lockedMinor: '0', granted: true, ready: true});
    return respond(path, options);
  });
  vi.stubGlobal('fetch', fetch);
  window.location.hash = '#' + route;
  render(<App />);
  return fetch;
}

it('opens an authenticated moderation queue and reads the selected detail separately', async () => {
  const fetch = open('/admin', (path) => Response.json(path === detail ? record : {items: [record]}));
  await screen.findByText('Настройки платформы');
  fireEvent.click(screen.getByRole('link', {name: 'Листинг'}));
  const card = await screen.findByRole('link', {name: /Реальный бот/});
  expect(fetch.mock.calls.filter(([path]) => path === detail)).toHaveLength(0);
  fireEvent.click(card);
  await screen.findByText('Свяжитесь вечером');
  expect(fetch.mock.calls.filter(([path]) => path === detail)).toHaveLength(1);
  expect(screen.queryByText(/STUDY|MAU|Морозов/)).toBeNull();
});

const pending: ListingRecord = {
  ...record, status: 'pending', revision: '9007199254740993', botId: '44', telegramBotId: '9007199254740995',
  verification: {status: 'verified', requestedAt: now, decidedAt: now},
};

async function click(name: string): Promise<void> {
  fireEvent.click(await screen.findByRole('button', {name}));
}

function fill(label: string | RegExp, value: string): void {
  fireEvent.change(screen.getByLabelText(label), {target: {value}});
}

function changed(item: ListingRecord, payload: AdminDecision & {requestId: string}): ListingRecord {
  const revision = String(BigInt(item.revision) + 1n);
  const updated = {...item, revision};
  let kind: string;
  switch (payload.decision) {
    case 'verified':
    case 'failed':
      kind = payload.decision;
      updated.verification = {status: payload.decision, requestedAt: now, decidedAt: now, reason: payload.reason};
      if (payload.decision === 'verified') {
        updated.telegramBotId = payload.telegramBotId;
        updated.botId = '44';
      }
      break;
    case 'approve':
      kind = 'approved';
      updated.status = 'approved';
      updated.market = {
        ticker: payload.ticker, id: '51', status: 'awaiting_open', basePriceMinor: payload.basePriceMinor,
        baseCapitalizationMinor: String(BigInt(payload.basePriceMinor) * BigInt(payload.issuedQuantity)),
        issuedQuantity: payload.issuedQuantity, reserveQuantity: payload.issuedQuantity,
      };
      break;
    default:
      kind = payload.decision === 'return' ? 'returned' : 'rejected';
      updated.status = payload.decision === 'return' ? 'revision' : 'rejected';
      updated.moderation = {reason: payload.reason};
  }
  const event = {
    id: '99', kind, actorId: admin.id, roles: admin.roles, requestId: payload.requestId, revision,
    previousStatus: item.status, status: updated.status,
    previousVerification: item.verification.status, verification: updated.verification.status, createdAt: now,
    ...('reason' in payload && {reason: payload.reason}),
  };
  updated.events = [event];
  if (updated.market) {
    updated.events.push({...event, id: '100', kind: 'shares_issued', parameters: {market: updated.market}});
  }
  return updated;
}

function scenario(initial: ListingRecord, loseResponse: boolean = false): {
  fetch: ReturnType<typeof open>;
  writes: {path: string; body: Record<string, string>}[];
  applied: () => number;
} {
  let item = initial;
  const writes: {path: string; body: Record<string, string>}[] = [];
  let applied = 0;
  let outcome: object | undefined;
  const fetch = open('/admin/listings/' + initial.id, (path, options) => {
    if (path === root + '/' + initial.id && options.method === 'GET') return Response.json(item);
    if (path.startsWith('/api/v1/listing/requests/')) return Response.json({code: 'not_found'}, {status: 404});
    const body = JSON.parse(String(options.body));
    writes.push({path, body});
    if (writes[0]?.body.requestId !== body.requestId || !outcome) {
      item = changed(item, body);
      applied++;
      outcome = {status: 'confirmed', code: 'ok', requestId: body.requestId, application: {...item, events: undefined}};
    }
    if (loseResponse && writes.length === 1) throw Error('timeout');
    return Response.json(outcome);
  });
  return {fetch, writes, applied: () => applied};
}

it('does not expose queue, detail or pending admin command to a player on a direct route', async () => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.admin.22', JSON.stringify({kind: 'decision', requestId, target: '36'}));
  const fetch = open('/admin/listings/36', () => Response.json(record), {...admin, roles: ['player']});
  await screen.findByText('Выйти');
  expect(screen.queryByText('Администрирование')).toBeNull();
  expect(screen.queryByText(/Листинг|Свяжитесь вечером/)).toBeNull();
  expect(fetch.mock.calls.some(([path]) => path.includes('/admin/') || path.includes('/listing/requests'))).toBe(false);
  expect(sessionStorage.getItem('botx.listing.admin.22')).toContain(requestId);
});

it('filters and paginates server queue, showing empty, error, retry and denied states', async () => {
  let attempts = 0;
  open('/admin/listings', (path) => {
    if (path === root + '?filter=verification') return Response.json({items: []});
    if (path === root + '?filter=moderation') return Response.json({code: 'forbidden'}, {status: 403});
    if (path === root + '?filter=all&cursor=36') return Response.json({items: [{...pending, id: '31', draft: {...record.draft, name: 'Второй'}}]});
    if (++attempts === 1) return Response.json({code: 'storage'}, {status: 503});
    return Response.json({items: [record], nextCursor: '36'});
  });
  await click('Повторить');
  await click('Показать ещё');
  await screen.findByText('Второй');
  expect(screen.getByText('Реальный бот')).toBeInTheDocument();
  await click('Проверка управления');
  await screen.findByText('Нет заявок');
  await click('Модерация');
  await screen.findByText('Нет доступа');
  await click('Назад');
  expect(await screen.findByText('Настройки платформы')).toBeInTheDocument();
});

it('confirms the factual username, permanent ID and private reason only after manual confirmation', async () => {
  const {writes} = scenario(record);
  await screen.findByText('@owner');
  fill('Причина или служебная заметка', 'Ручная проверка проведена');
  fill('Фактический username', 'other');
  fill('Telegram ID бота', '9007199254740999');
  expect(screen.getByText('Username не совпадает с заявкой.')).toBeVisible();
  fill('Фактический username', '@табакошка');
  expect(screen.getByRole('alert')).toHaveTextContent('Только латинские буквы, цифры и _');
  expect(screen.getByRole('button', {name: 'Подтвердить управление'})).toBeDisabled();
  fill('Фактический username', '@REAL_BOT');
  await click('Подтвердить управление');
  expect(writes).toHaveLength(0);
  await click('Назад к проверке');
  expect(screen.getByLabelText('Telegram ID бота')).toHaveValue('9007199254740999');
  await click('Подтвердить управление');
  await click('Сохранить результат');
  await screen.findByRole('heading', {name: 'Управление подтверждено'});
  expect(writes).toEqual([{path: detail + '/verification', body: {
    requestId: expect.any(String), expectedRevision: '4', decision: 'verified',
    username: 'real_bot', telegramBotId: '9007199254740999', reason: 'Ручная проверка проведена',
  }}]);
  expect(screen.queryByRole('button', {name: 'Одобрить листинг'})).toBeNull();
});

it('declines verification with a reason without providing trusted identity fields', async () => {
  const {writes} = scenario(record);
  await screen.findByText('@owner');
  fill('Причина или служебная заметка', 'Владелец не ответил');
  await click('Отказать в подтверждении');
  await click('Сохранить результат');
  await screen.findByRole('heading', {name: 'Управление не подтверждено'});
  expect(writes[0]?.body).toEqual({
    requestId: expect.any(String), expectedRevision: '4', decision: 'failed', reason: 'Владелец не ответил',
  });
});

it.each(['return', 'reject'])('sends one %s decision and shows the actual reason and history', async (kind) => {
  const {writes} = scenario(pending);
  const reason = 'Проверьте ссылку и описание';
  if (kind === 'return') {
    await click('Вернуть на доработку');
    await screen.findByText('Доработка Реальный бот');
    fill('Причина', reason);
    await click('Продолжить');
    expect(writes).toHaveLength(0);
    await click('Вернуть заявку');
    await screen.findByRole('heading', {name: 'Заявка возвращена'});
    await screen.findByText('№22');
  } else {
    await click('Отклонить заявку');
    expect(screen.getByRole('button', {name: 'Отклонить заявку'})).toBeDisabled();
    fill('Причина отказа', reason);
    await click('Отклонить заявку');
    await screen.findByRole('heading', {name: 'Заявка отклонена'});
  }
  expect(writes).toEqual([{path: detail + '/decision', body: {
    requestId: expect.any(String), expectedRevision: pending.revision, decision: kind, reason,
  }}]);
  fireEvent.click(screen.getByText('История действий'));
  expect(await screen.findByText('Запрос ' + writes[0]?.body.requestId)).toBeVisible();
  expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
  expect(screen.queryByText('В резерве')).toBeNull();
});

it('marks only the incorrect issue field and allows correction before approval', async () => {
  scenario(pending);
  const ticker = await screen.findByLabelText('Тикер');
  const price = screen.getByLabelText(/Базовая цена акции/);
  const quantity = screen.getByLabelText(/Количество акций/);
  fill('Тикер', 'АРТ');
  fill(/Базовая цена акции/, '1');
  fill(/Количество акций/, '100');
  expect(ticker).toHaveAttribute('aria-invalid', 'true');
  expect(price).toHaveAttribute('aria-invalid', 'false');
  expect(quantity).toHaveAttribute('aria-invalid', 'false');
  expect(screen.getByRole('alert')).toHaveTextContent('Начните тикер с латинской буквы');
  fill('Тикер', 'ART');
  expect(screen.getByRole('button', {name: 'Одобрить листинг'})).toBeEnabled();
  fill(/Базовая цена акции/, '0');
  expect(price).toHaveAttribute('aria-invalid', 'true');
  expect(quantity).toHaveAttribute('aria-invalid', 'false');
});

async function enterTerms(ticker: string, price: string, quantity: string): Promise<void> {
  await screen.findByLabelText('Тикер');
  fill('Тикер', ticker);
  fill(/Базовая цена акции/, price);
  fill(/Количество акций/, quantity);
  await click('Одобрить листинг');
  await screen.findByText('Подтвердить листинг');
}

it('distinguishes a live market from the approved original issue in queue and detail', async (): Promise<void> => {
  const listing = changed(pending, {decision: 'approve', ticker: 'STUDY', basePriceMinor: '10000',
    issuedQuantity: '50', requestId: crypto.randomUUID()});
  const item = {...listing, trading: {status: 'listed', reserveQuantity: '42', openingPriceMinor: '10100'}};
  open('/admin/listings', (path: string): Response =>
    Response.json(path === root + '/' + listing.id ? item : {items: [item]}));
  fireEvent.click(await screen.findByRole('link', {name: /Торги открыты/}));
  expect(await screen.findByText('Торги открыты')).toBeVisible();
  expect(screen.getByText('42 шт.')).toBeVisible();
  expect(screen.getByText('101,00 BC')).toBeVisible();
  expect(screen.queryByText(/Торги ещё не открыты/)).toBeNull();
});

it.each([
  {id: '36', name: 'Реальный бот', ticker: 'a1', price: '100', amount: '10000', quantity: '10000', capital: '1 000 000,00 BC'},
  {id: '62', name: 'Другой бот', ticker: 'b17', price: '90071992547409,93', amount: '9007199254740993', quantity: '2', capital: '180 143 985 094 819,86 BC'},
])('approves $ticker once with immutable base values, audit and reserve after a lost response', async (data) => {
  const {writes, fetch, applied} = scenario({...pending, id: data.id, draft: {...record.draft, name: data.name}}, true);
  await screen.findByRole('heading', {name: data.name});
  expect(screen.getByLabelText('Тикер')).toHaveValue('');
  await enterTerms(data.ticker, data.price, data.quantity);
  expect(writes).toHaveLength(0);
  expect(screen.getByText(data.capital)).toBeVisible();
  const confirm = screen.getByRole('button', {name: 'Выпустить акции в резерв'});
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await screen.findByRole('heading', {name: 'Заявка одобрена'});
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(writes[0]).toEqual({path: root + '/' + data.id + '/decision', body: {
    requestId: expect.any(String), expectedRevision: pending.revision, decision: 'approve', ticker: data.ticker.toUpperCase(),
    basePriceMinor: data.amount, issuedQuantity: data.quantity,
  }});
  expect(fetch.mock.calls.some(([path]) => path === '/api/v1/listing/requests/' + writes[0]?.body.requestId)).toBe(true);
  expect(applied()).toBe(1);
  expect(screen.queryByLabelText('Тикер')).toBeNull();
  expect(screen.queryByText(/Торги открыты/)).toBeNull();
  expect(screen.getByText(/Торги ещё не открыты/)).toBeVisible();
  fireEvent.click(screen.getByText('История действий'));
  expect(await screen.findByText('Акции выпущены в резерв')).toBeVisible();
  expect(screen.getAllByText(data.capital)[0]).toBeVisible();
  expect(screen.getAllByText('В резерве')[0]).toBeVisible();
  expect(screen.getAllByText('№22 · player, admin')[0]).toBeVisible();
  expect(sessionStorage.length).toBe(0);
});

it.each([
  ['stale', /Заявка изменилась/], ['duplicate', /тикер уже используется/],
] as const)('shows %s, offers refresh and does not issue shares again', async (code, message) => {
  let writes = 0;
  open('/admin/listings/36', (_path, options) => {
    if (options.method === 'GET') return Response.json(pending);
    writes++;
    return Response.json({requestId: JSON.parse(String(options.body)).requestId, code, status: 'rejected'}, {status: 409});
  });
  await enterTerms('TEST', '1', '123');
  await click('Выпустить акции в резерв');
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  await click('Обновить заявку');
  await screen.findByLabelText('Тикер');
  expect(writes).toBe(1);
});

it('restores a pending decision read-only after reload until the receipt can be retrieved', async () => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.admin.22', JSON.stringify({kind: 'decision', requestId, target: '36'}));
  let found = false;
  const approved = changed(pending, {decision: 'approve', ticker: 'TX', basePriceMinor: '100', issuedQuantity: '50', requestId});
  const fetch = open('/admin/listings', (path) => {
    if (path === detail) return Response.json(found ? approved : pending);
    if (found) return Response.json({requestId, status: 'confirmed', code: 'ok', application: approved});
    return Response.json({code: 'not_found'}, {status: 404});
  });
  await screen.findByText(/Результат пока неизвестен/);
  await click('Сверить данные');
  await screen.findByText('История заявки');
  expect(screen.queryByText('Одобрить листинг')).toBeNull();
  found = true;
  await waitFor(() => expect(screen.getByRole('button', {name: 'Проверить результат'})).toBeEnabled());
  await click('Проверить результат');
  await screen.findByRole('heading', {name: 'Заявка одобрена'});
  expect(fetch.mock.calls.some(([path, options]) => path.startsWith(root) && options.method === 'POST')).toBe(false);
});

it('holds an unresolved in-memory rejection until a matching receipt is available', async () => {
  let requestId = '';
  let reachable = false;
  const rejected = {...pending, revision: '9007199254740994', status: 'rejected', moderation: {reason: 'Отказ'}};
  const fetch = open('/admin/listings/36', (path, options) => {
    if (path === detail + '/decision') {
      requestId = JSON.parse(String(options.body)).requestId;
      throw Error('timeout');
    }
    if (path === detail) return Response.json(reachable ? rejected : pending);
    if (path === '/api/v1/listing/requests/' + requestId && reachable) {
      return Response.json({status: 'confirmed', requestId, code: 'ok', application: rejected});
    }
    return Response.json({code: 'storage'}, {status: 503});
  });
  await click('Отклонить заявку');
  fill('Причина отказа', 'Отказ');
  await click('Отклонить заявку');
  await screen.findByText(/Результат пока неизвестен/);
  expect(JSON.stringify(sessionStorage)).not.toContain('Отказ');
  expect(screen.queryByText('Отклонить заявку')).toBeNull();
  reachable = true;
  await click('Проверить результат');
  await screen.findByRole('heading', {name: 'Заявка отклонена'});
  expect(fetch.mock.calls.filter(([path]) => path === detail + '/decision')).toHaveLength(1);
  expect(sessionStorage.length).toBe(0);
});

it('retains the confirmed reserve when the follow-up audit read fails and retries only the read', async () => {
  let decision: ListingRecord | undefined;
  let unavailable = true;
  const fetch = open('/admin/listings/36', (path, options) => {
    if (path === detail + '/decision') {
      const body = JSON.parse(String(options.body));
      decision = changed(pending, body);
      return Response.json({status: 'confirmed', requestId: body.requestId, code: 'ok', application: {...decision, events: undefined}});
    }
    if (!decision) return Response.json(pending);
    return unavailable ? Response.json({code: 'storage'}, {status: 503}) : Response.json(decision);
  });
  await enterTerms('BC2', '1', '22');
  await click('Выпустить акции в резерв');
  await screen.findByText(/Решение сохранено/);
  expect(screen.getByText('В резерве')).toBeVisible();
  expect(screen.queryByText('Выпустить акции в резерв')).toBeNull();
  unavailable = false;
  await click('Обновить историю');
  await screen.findByText('Акции выпущены в резерв');
  expect(fetch.mock.calls.filter(([path]) => path === detail + '/decision')).toHaveLength(1);
});

it.each(['confirmed', 'rejected'])('stays on another review after a delayed %s receipt for a previous approval', async (status) => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.admin.22', JSON.stringify({kind: 'decision', requestId, target: '43'}));
  const approved = changed({...pending, id: '43'}, {decision: 'approve', ticker: 'TX', basePriceMinor: '100', issuedQuantity: '50', requestId});
  const other = {...pending, id: '44', draft: {...pending.draft, name: 'Другая заявка'}};
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => { finish = resolve; });
  const fetch = open('/admin/listings', (path) => {
    if (path === root + '?filter=all') return Response.json({items: [other]});
    if (path === root + '/44') return Response.json(other);
    return delayed;
  });
  fireEvent.click(await screen.findByRole('link', {name: /Другая заявка/}));
  await screen.findByText('Заявка №44 · Другая заявка');
  const receipt = status === 'confirmed'
    ? {requestId, status, code: 'ok', application: approved}
    : {requestId, status, code: 'stale'};
  await act(async () => finish(Response.json(receipt)));
  expect(sessionStorage.getItem('botx.listing.admin.22')).toBeNull();
  const retry = screen.queryByRole('button', {name: 'Проверить результат'});
  if (retry) await act(async () => { fireEvent.click(retry); });
  if (status === 'rejected') {
    expect(await screen.findByRole('alert')).toHaveTextContent('Заявка изменилась');
    await click('Обновить данные');
  }
  expect(screen.queryAllByText(/Запрос отклонён|Проверь соединение/)).toHaveLength(0);
  await screen.findByLabelText('Тикер');
  expect(window.location.hash).toBe('#/admin/listings/44');
  expect(fetch.mock.calls.filter(([path]) => path === '/api/v1/listing/requests/' + requestId)).toHaveLength(1);
  expect(fetch.mock.calls.filter(([path, options]) => !path.endsWith('/telegram') && options.method !== 'GET')).toHaveLength(0);
});

it('keeps the queue and other details readable after reload while a decision has no receipt', async () => {
  const requestId = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.admin.22', JSON.stringify({kind: 'decision', requestId, target: '43'}));
  const other = {...pending, id: '44', draft: {...pending.draft, name: 'Другая заявка'}};
  const fetch = open('/admin/listings', (path) => {
    if (path === root + '?filter=all') return Response.json({items: [other]});
    if (path === root + '/44') return Response.json(other);
    if (path === root + '/43') return Response.json({...pending, id: '43'});
    return Response.json({code: 'not_found'}, {status: 404});
  });
  await screen.findByText(/Результат пока неизвестен/);
  fireEvent.click(await screen.findByRole('link', {name: /Другая заявка/}));
  await screen.findByText('Заявка №44 · Другая заявка');
  expect(screen.queryByText('Одобрить листинг')).toBeNull();
  await click('К списку заявок');
  await screen.findByRole('link', {name: /Другая заявка/});
  await click('Сверить данные');
  await screen.findByText('Заявка №43 · Реальный бот');
  expect(sessionStorage.getItem('botx.listing.admin.22')).toContain(requestId);
  expect(fetch.mock.calls.filter(([path, options]) => !path.endsWith('/telegram') && options.method !== 'GET')).toHaveLength(0);
});
