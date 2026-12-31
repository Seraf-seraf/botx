import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';
import type {TelegramApp} from '../shared/telegram/bridge';

const scroll = HTMLElement.prototype.scrollTo;
const id = '9007199254740993';
const cabinet = '/owner/bots/' + id;
const profile = {description: 'Словарь', category: 'Образование', links: ''};
const bot = {name: 'StudyBot', username: 'study_bot', botId: id, telegramBotId: '4', revision: '2', profile};
const date = '2026-03-19T13:15:00Z';

type RequestHandler = (path: string, method: string, body: Record<string, unknown>) => Response | Promise<Response>;
function start(path: string, handler: RequestHandler, userId = '7', admin = false, back?: TelegramApp['BackButton']): {
  unmount: () => void; setBalance: (balance: string) => void;
} {
  let availableMinor = '50';
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed', BackButton: back}});
  vi.stubGlobal('fetch', async (url: string, options: RequestInit): Promise<Response> => {
    const endpoint = url.slice('/api/v1'.length);
    if (endpoint === '/auth/telegram') return Response.json({accessToken: 'token', user: {id: userId, roles: admin ? ['player', 'admin'] : ['player']}});
    if (endpoint === '/wallet') return Response.json({availableMinor, lockedMinor: '0', ready: true, granted: true});
    return handler(endpoint, options.method ?? 'GET', JSON.parse(String(options.body ?? '{}')));
  });
  window.location.hash = '#' + path;
  const {unmount} = render(<App />);
  return {unmount, setBalance: (balance: string): void => {availableMinor = balance;}};
}

async function click(name: string | RegExp, role = 'button'): Promise<void> {
  fireEvent.click(await screen.findByRole(role, {name}));
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scroll;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  sessionStorage.clear();
  window.location.hash = '';
});

const agents = '/me/agent-connections';
const intents = '/me/agent-intents';
const connections = cabinet + '/connections';
const mcp = '/integrations/mcp';
const card = mcp + '/intents/21';
const agent = {id: '10', clientId: 'Portfolio', audience: 'client', scopes: ['client'], ownerId: '7',
  revision: '1', createdAt: date, updatedAt: date};
const terms = {marketId: '33', ticker: 'STUDY', side: 'buy', quantity: '3', priceMinor: '150', grossMinor: '450',
  rate: '2', feeMinor: '9', netMinor: '459', quoteId: '00000000-0000-4000-8000-000000000033',
  version: 'PriceStrategyV3', priceBasis: 'average', spreadPercent: '10', marketRevision: '2', policyRevision: '4',
  beforePriceMinor: '150', afterPriceMinor: '151',
  availableMinor: '500', positionQuantity: '1', reserveQuantity: '99'};
function proposal() {
  const now = Date.now();
  const issuedAt = new Date(now).toISOString();
  const quoteExpiresAt = new Date(now + 3000).toISOString();
  return {id: '21', connectionId: '10', clientId: 'Portfolio', userId: '7', audience: 'client', kind: 'buy_shares',
    target: '33', quoteId: terms.quoteId, requestId: 'agent-trade',
    terms: {...terms, issuedAt, serverTime: issuedAt, expiresAt: quoteExpiresAt, state: 'active'}, createdAt: issuedAt,
    expiresAt: quoteExpiresAt, revision: '1', status: 'pending'};
}
const receipt = {...terms, id: '98', operationId: '99', executionMode: 'fixed',
  quotedGrossMinor: terms.grossMinor, quotedFeeMinor: terms.feeMinor, quotedNetMinor: terms.netMinor,
  balanceMinor: '41', positionQuantity: '4', reserveQuantity: '96', executedAt: date,
  costMinor: '600', realizedMinor: '0'};

it('opens MCP from the profile without a bot and confirms the immutable quote once', async (): Promise<void> => {
  const current = proposal();
  const sent: unknown[] = [];
  start('/balance', (path, method, body): Response => {
    if (path === agents) return Response.json({items: [agent]});
    if (path === intents) return Response.json({items: [current]});
    if (path === intents + '/21') return Response.json(current);
    sent.push({path, method, body});
    return Response.json({...current, revision: '2', status: 'confirmed', decidedAt: date,
      result: {kind: 'trade', status: 'confirmed', requestId: current.requestId, receipt, createdAt: date}});
  });
  fireEvent.click(await screen.findByRole('link', {name: 'Профиль'}));
  await click(/Доступ агента/, 'link');
  expect(await screen.findByText('Portfolio')).toBeInTheDocument();
  expect(screen.getByText('Переводы и голосование')).toBeInTheDocument();
  expect(screen.queryByText(/лимит|бюджет|администр/i)).toBeNull();
  await click(/Покупка.*STUDY/, 'link');
  expect((await screen.findAllByText('4,59 BC')).length).toBeGreaterThan(0);
  expect(screen.getByText('0,09 BC')).toBeInTheDocument();
  expect(screen.getByText('Комиссия (2%)')).toBeInTheDocument();
  expect(screen.getByText(/Цена зафиксирована. Осталось/)).toBeInTheDocument();
  await click('Подтвердить сделку');
  expect(await screen.findByText('Покупка исполнена')).toBeInTheDocument();
  expect(screen.getByText(/Чек №98/)).toBeInTheDocument();
  expect(sent).toEqual([{path: intents + '/21/confirm', method: 'POST',
    body: {expectedRevision: '1', requestId: expect.any(String)}}]);
});

it('moves a legacy pending trade to history at quote expiry and never offers market execution', async (): Promise<void> => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const current = proposal();
  current.expiresAt = new Date(Date.parse(current.createdAt) + 30_000).toISOString();
  const writes: string[] = [];
  try {
    start(mcp, (path, method): Response => {
      if (method !== 'GET') writes.push(path);
      if (path === agents) return Response.json({items: [agent]});
      if (path === intents) return Response.json({items: [current]});
      return Response.json({...current, terms: {...current.terms, serverTime: current.terms.expiresAt}});
    });
    const link = await screen.findByRole('link', {name: /Покупка.*STUDY/});
    expect(link).toHaveTextContent(new Date(current.terms.expiresAt).toLocaleTimeString('ru-RU'));
    clock.mockReturnValue(3_000);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.getByText(/Нет ожидающих поручений/)).toBeInTheDocument();
    await click(/Покупка.*STUDY.*Срок истёк/, 'link');
    expect(await screen.findByRole('heading', {name: 'Срок поручения истёк'})).toBeInTheDocument();
    expect(screen.queryByRole('button', {name: /Подтвердить|Исполнить|Отклонить/})).toBeNull();
    expect(writes).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it('shows expiration if the quote times out while the confirmation is in flight', async (): Promise<void> => {
  const current = proposal();
  const writes: string[] = [];
  start(card, (path, method): Response => {
    if (path === agents) return Response.json({items: [agent]});
    if (method === 'GET') return Response.json(current);
    writes.push(path);
    return Response.json({...current, revision: '2', status: 'expired', decidedAt: current.expiresAt}, {status: 422});
  });
  await click('Подтвердить сделку');
  expect(await screen.findByRole('heading', {name: 'Срок поручения истёк'})).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: /Подтвердить|Исполнить|Отклонить/})).toBeNull();
  expect(writes).toEqual([intents + '/21/confirm']);
});

it('does not execute a changed quote and opens a different proposal only by a new choice', async (): Promise<void> => {
  const current = proposal();
  const next = {...current, id: '22', requestId: 'next', quoteId: '00000000-0000-4000-8000-000000000034'};
  next.terms = {...current.terms, quoteId: next.quoteId, rate: '4', feeMinor: '18', netMinor: '468'};
  const sent: string[] = [];
  start(card, (path, method): Response => {
    if (path === agents) return Response.json({items: [agent]});
    if (path === intents) return Response.json({items: [next]});
    if (method === 'GET') return Response.json(path.endsWith('/22') ? next : current);
    sent.push(path);
    if (path.endsWith('/decline')) return Response.json({...next, revision: '2', status: 'declined'});
    return Response.json({...current, status: 'rejected', revision: '2',
      result: {kind: 'trade', requestId: current.requestId, status: 'rejected', code: 'quote_changed',
        createdAt: date, quote: next.terms}}, {status: 422});
  });
  await click('Подтвердить сделку');
  expect(await screen.findByText(/Нужно новое поручение/)).toBeInTheDocument();
  expect(screen.getByText('Новые условия')).toBeInTheDocument();
  expect((await screen.findAllByText('4,68 BC')).length).toBeGreaterThan(0);
  expect(screen.queryByRole('button', {name: 'Подтвердить сделку'})).toBeNull();
  await click('К поручениям');
  await click(/Покупка.*STUDY/, 'link');
  expect((await screen.findAllByText('4,68 BC')).length).toBeGreaterThan(0);
  await click('Отклонить');
  expect(await screen.findByText('Поручение отклонено')).toBeInTheDocument();
  expect(sent).toEqual([intents + '/21/confirm', intents + '/22/decline']);
});

it('refreshes the personal balance after recovering an agent trade in the same session', async (): Promise<void> => {
  const current = proposal();
  const writes: string[] = [];
  const page = start(card, (path, method, body): Response => {
    if (path === agents) return Response.json({items: [agent]});
    if (path === intents + '/21') return Response.json(current);
    if (method === 'POST') {
      writes.push(String(body.requestId));
      page.setBalance(receipt.balanceMinor);
      throw new TypeError('response lost');
    }
    expect(path).toBe(intents + '?requestId=' + writes[0]);
    return Response.json({...current, revision: '2', status: 'confirmed', decidedAt: date,
      result: {kind: 'trade', status: 'confirmed', requestId: current.requestId, receipt, createdAt: date}});
  });
  page.setBalance(terms.availableMinor);
  await click('Подтвердить сделку');
  await click('Проверить результат');
  await screen.findByText('Покупка исполнена');
  await click('Назад');
  await screen.findByRole('heading', {name: 'Баланс'});
  expect(await screen.findByText('0,41 BC')).toBeVisible();
  expect(writes).toHaveLength(1);
});

it('checks a lost result by decision request, without repeating a trade after reload', async (): Promise<void> => {
  const current = proposal();
  const sent: unknown[] = [];
  let key = '';
  const handler: RequestHandler = (path, method, body): Response => {
    if (path === agents) return Response.json({items: [agent]});
    if (path === intents + '/21') return Response.json(current);
    if (path === intents + '?requestId=' + key) return Response.json({...current, status: 'confirmed',
      revision: '2', result: {kind: 'trade', status: 'confirmed', requestId: current.requestId, receipt, createdAt: date}});
    sent.push({path, method});
    key = String(body.requestId);
    throw new TypeError('offline');
  };
  const page = start(card, handler);
  await click('Подтвердить сделку');
  expect(await screen.findByRole('button', {name: /Проверить результат/})).toBeInTheDocument();
  expect(JSON.stringify(sessionStorage)).toContain(key);
  expect(JSON.stringify(sessionStorage)).not.toContain('Portfolio');
  page.unmount();
  start('/balance', handler);
  await click(/Проверить результат.*подключен/);
  expect(await screen.findByText('Покупка исполнена')).toBeInTheDocument();
  expect(sent).toEqual([{path: intents + '/21/confirm', method: 'POST'}]);
  expect(JSON.stringify(sessionStorage)).not.toContain(key);
  await act(async (): Promise<void> => {fireEvent.focus(window);});
  expect(screen.getByText('Покупка исполнена')).toBeInTheDocument();
});

it('never revives a pending decision for a new connection to the same agent', async (): Promise<void> => {
  let revoked = false;
  const current = proposal();
  const old = {...agent, revokedAt: date, revision: '2'};
  const sent: unknown[] = [];
  start(mcp, (path, method, body): Response => {
    if (path === agents) return Response.json({items: revoked ? [{...agent, id: '99'}, old] : [agent]});
    if (path === intents) return Response.json({items: [current]});
    if (path === intents + '/21') return Response.json(current);
    sent.push({path, method, body});
    revoked = true;
    return Response.json({requestId: body.requestId, kind: 'agent_revoke', status: 'confirmed', connection: old});
  });
  await click('Отозвать доступ');
  await click('Отозвать доступ');
  expect(await screen.findByText('Доступ отозван')).toBeInTheDocument();
  expect(sent).toEqual([{path: agents + '/10/revoke', method: 'POST',
    body: {expectedRevision: '1', requestId: expect.any(String)}}]);
  await click('К настройкам');
  expect(await screen.findByText(/Нет ожидающих поручений/)).toBeInTheDocument();
  window.location.hash = '#' + card;
  expect(await screen.findByText('Подключение отозвано')).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'Подтвердить сделку'})).toBeNull();
});

it('keeps a completed V2 agent trade readable with its historical unit price', async (): Promise<void> => {
  const pending = proposal();
  const old = {...pending, status: 'confirmed',
    terms: {...pending.terms, version: 'PriceStrategyV2', priceBasis: undefined, spreadPercent: undefined},
    result: {kind: 'trade', status: 'confirmed', requestId: pending.requestId, createdAt: date,
      receipt: {...receipt, priceBasis: undefined}}};
  start(card, (path): Response => path === intents + '/21' ? Response.json(old) : Response.json({items: []}));
  expect(await screen.findByRole('heading', {name: 'Поручение выполнено'})).toBeInTheDocument();
  expect(await screen.findByText('Покупка исполнена')).toBeInTheDocument();
  expect(screen.getByText('Цена акции')).toBeInTheDocument();
  expect(screen.queryByText('Средняя цена')).toBeNull();
});

const botConnection = {id: '22', ownerId: '7', botId: id, audience: 'http', mask: 'bxk.••••AAAAAA',
  scopes: ['payments'], revision: '1', createdAt: date, updatedAt: date};

it('manages the selected unlisted bot and only reveals the new key on first delivery', async (): Promise<void> => {
  const key = 'bxk.' + 'A'.repeat(43);
  const sent: unknown[] = [];
  let active: typeof botConnection | undefined;
  const handler: RequestHandler = (path, method, body): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === connections) return Response.json({items: active ? [active] : [], webhooksAvailable: true});
    sent.push({path, method, body});
    const revoke = path.endsWith('/revoke');
    const rotate = body.connectionId !== undefined;
    const scopes = Array.isArray(body.scopes) ? body.scopes as string[] : botConnection.scopes;
    active = {...botConnection, scopes, revision: String(sent.length), ...(revoke && {revokedAt: date})};
    return Response.json({requestId: body.requestId, kind: revoke ? 'key_revoke' : rotate ? 'key_rotate' : 'key_issue',
      status: 'confirmed', connection: active, ...(!revoke && {key})});
  };
  const page = start(cabinet, handler);
  await click('Подключения');
  await click('Создать ключ');
  expect(screen.getByText(/StudyBot/)).toBeInTheDocument();
  expect(screen.getByRole('checkbox', {name: /Возвраты/})).not.toBeChecked();
  expect(screen.getByRole('checkbox', {name: /Публикации/})).not.toBeChecked();
  expect(screen.getByRole('checkbox', {name: /Управление дивидендами/})).not.toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', {name: /Запросы оплаты/}));
  fireEvent.click(screen.getByRole('checkbox', {name: /Публикации/}));
  await click('Сохранить доступ');
  await click('Подтвердить');
  expect(await screen.findByText(key)).toBeInTheDocument();
  expect(JSON.stringify(sessionStorage) + JSON.stringify(localStorage)).not.toContain(key);
  await click('К интеграции');
  expect(await screen.findByText(botConnection.mask)).toBeInTheDocument();
  expect(screen.getByText('Публикации')).toBeInTheDocument();
  expect(screen.queryByText(key)).toBeNull();
  await click('Заменить ключ');
  await click('Подтвердить');
  expect(await screen.findByText(key)).toBeInTheDocument();
  page.unmount();
  start(connections, handler);
  expect(await screen.findByText(botConnection.mask)).toBeInTheDocument();
  expect(screen.queryByText(key)).toBeNull();
  await click('Отозвать ключ');
  await click('Отозвать ключ');
  expect(await screen.findByText('Ключ отозван')).toBeInTheDocument();
  await click('Назад к подключению');
  expect(await screen.findByText('Подключить заново')).toBeInTheDocument();
  const issue = {method: 'POST', path: cabinet + '/keys'};
  expect(sent).toEqual([
    {...issue, body: {requestId: expect.any(String), expectedRevision: '0', scopes: ['payments', 'publications']}},
    {...issue, body: {requestId: expect.any(String), expectedRevision: '1', connectionId: '22', scopes: ['payments', 'publications']}},
    {method: 'POST', path: connections + '/22/revoke', body: {requestId: expect.any(String), expectedRevision: '2'}},
  ]);
});

it('does not store a webhook secret or recover another account’s command', async (): Promise<void> => {
  const secret = 'A'.repeat(43);
  const url = 'https://example.test/events';
  const sent: unknown[] = [];
  const page = start(connections, (path, method, body): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === connections) return Response.json({items: [botConnection], webhooksAvailable: true});
    sent.push({path, method, body});
    throw new TypeError('offline');
  });
  await click('Настроить уведомления');
  fireEvent.change(screen.getByLabelText('Секрет подписи'), {target: {value: secret}});
  const field = screen.getByLabelText('URL уведомлений');
  fireEvent.change(field, {target: {value: url + '?source=bot'}});
  expect(screen.getByRole('alert')).toHaveTextContent('Удалите знак ? и параметры после него');
  expect(screen.getByRole('button', {name: 'Сохранить уведомления'})).toBeDisabled();
  fireEvent.submit(field.closest('form')!);
  expect(sent).toHaveLength(0);
  fireEvent.change(field, {target: {value: url}});
  await click('Сохранить уведомления');
  expect(await screen.findByRole('button', {name: /Проверить результат/})).toBeInTheDocument();
  expect(JSON.stringify(sessionStorage)).not.toContain(secret);
  expect(JSON.stringify(sessionStorage)).not.toContain(url);
  page.unmount();
  start('/balance', (path): Response => {sent.push(path); return Response.json({});}, '8');
  expect(await screen.findByRole('link', {name: 'Профиль'})).toBeInTheDocument();
  expect(screen.queryByText(/Проверить результат/)).toBeNull();
  expect(sessionStorage.length).toBe(0);
  expect(sent).toEqual([{path: connections + '/22', method: 'PATCH',
    body: {requestId: expect.any(String), expectedRevision: '1', webhook: {enabled: true, url, secret}}}]);
});

it('requires explicit consent and keeps an administrative grant out of ordinary player requests', async (): Promise<void> => {
  const authorization = {clientId: 'Admin app', redirectUri: 'https://agent.example.test/callback', audience: 'admin',
    expiresAt: new Date(Date.now() + 300000).toISOString()};
  const path = mcp + '?authorization=fresh';
  const sent: unknown[] = [];
  const handler: RequestHandler = (endpoint, method, body): Response => {
    if (endpoint === agents + '?authorization=fresh') return Response.json({items: [], authorization});
    sent.push({endpoint, method, body});
    return Response.json({requestId: body.requestId, kind: 'agent_consent', status: 'confirmed',
      connection: {...agent, clientId: authorization.clientId, scopes: ['admin'], audience: 'admin'}});
  };
  const page = start(path, handler);
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'Выдать доступ'})).toBeNull();
  page.unmount();
  start(path, handler, '7', true);
  expect(await screen.findByText('Admin app')).toBeInTheDocument();
  expect(screen.getByText('Administrative MCP')).toBeInTheDocument();
  expect(screen.getByText(/agent.example.test/)).toBeInTheDocument();
  expect(sent).toEqual([]);
  await click('Выдать доступ');
  expect(await screen.findByText('Разрешения обновлены')).toBeInTheDocument();
  expect(sent).toEqual([{endpoint: agents, method: 'POST', body: {requestId: expect.any(String), authorization: 'fresh'}}]);
});

it('shows only the server mask when recovering a lost key and never repeats issuance', async (): Promise<void> => {
  const calls: string[] = [];
  let requestId = '';
  let ready = false;
  start(connections, (path, method, body): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === connections) return Response.json({items: [], webhooksAvailable: false});
    calls.push(method + ' ' + path);
    if (method === 'POST') {
      requestId = String(body.requestId);
      throw new TypeError('offline');
    }
    if (!ready) return Response.json({code: 'not_found'}, {status: 404});
    return Response.json({kind: 'key_issue', requestId, status: 'confirmed', connection: botConnection});
  });
  await click('Создать ключ');
  await click('Сохранить доступ');
  await click('Подтвердить');
  await click('Проверить результат');
  expect(await screen.findByText(/Результат ещё не найден/)).toBeInTheDocument();
  ready = true;
  await click('Повторить');
  expect(await screen.findByText(botConnection.mask)).toBeInTheDocument();
  expect(screen.getByText(/Ключ уже выдан/)).toBeInTheDocument();
  const check = 'GET ' + connections + '?requestId=' + requestId;
  expect(calls).toEqual(['POST ' + cabinet + '/keys', check, check]);
});

it('inspects another bot’s masked API connection separately from wallet permissions', async (): Promise<void> => {
  const calls: string[] = [];
  start('/admin', (path, method): Response => {
    calls.push(method + ' ' + path);
    return Response.json({...botConnection, ownerId: '51'});
  }, '7', true);
  fireEvent.click(await screen.findByRole('link', {name: 'Подключения ботов'}));
  fireEvent.change(await screen.findByLabelText('Номер подключения'), {target: {value: '22'}});
  await click('Показать подключение');
  expect(await screen.findByText(botConnection.mask)).toBeInTheDocument();
  expect(screen.getByText(/Владелец №51/)).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: /Отозвать/})).toBeNull();
  expect(calls).toEqual(['GET /admin/connections/22']);
});

function publicationProposal(kind: string) {
  const publication = {botName: 'StudyBot', username: 'study_bot', authorName: 'StudyBot',
    draft: {category: 'update', title: 'Расписание', body: 'Занятия по средам.', link: 'https://example.org/lessons'}};
  return {id: '21', connectionId: '10', clientId: 'Portfolio', userId: '7', audience: 'admin', kind,
    target: '42', requestId: 'review', status: 'pending', revision: '1', createdAt: date,
    expiresAt: new Date(Date.now() + 300000).toISOString(),
    terms: {requestId: 'review', id: '42', expectedRevision: '4', reviewedRevision: '2', reason: 'Уточните время', publication}};
}

it('distinguishes canceling the agent request from rejecting the publication', async (): Promise<void> => {
  const item = publicationProposal('reject_publication');
  const sent: string[] = [];
  start(card, (path, method): Response => {
    if (path === agents) return Response.json({items: [{...agent, audience: 'admin'}]});
    if (method === 'GET') return Response.json(item);
    sent.push(path);
    return Response.json({...item, revision: '2', status: 'declined'});
  }, '7', true);
  expect(await screen.findByText('Расписание')).toBeInTheDocument();
  expect(screen.getByText('Занятия по средам.')).toBeInTheDocument();
  expect(screen.getByText('@study_bot')).toBeInTheDocument();
  expect(screen.getByText('Уточните время')).toBeInTheDocument();
  expect(screen.getByRole('link', {name: 'https://example.org/lessons'})).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Отклонить публикацию'})).toBeEnabled();
  await click('Отменить поручение');
  expect(await screen.findByText('Поручение отменено')).toBeInTheDocument();
  expect(sent).toEqual([intents + '/21/decline']);
});

it('shows a stale review when another moderator already decided', async (): Promise<void> => {
  const item = publicationProposal('return_publication');
  start(card, (path, method): Response => {
    if (path === agents) return Response.json({items: [{...agent, audience: 'admin'}]});
    if (method === 'GET') return Response.json(item);
    return Response.json({...item, revision: '2', status: 'rejected', result: {code: 'stale'}}, {status: 422});
  }, '7', true);
  await click('Вернуть на доработку');
  expect(await screen.findByText('Публикация изменилась.')).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'Вернуть на доработку'})).toBeNull();
});

it('shows the signed-in administrator the exact economic proposal and receipt', async (): Promise<void> => {
  const admin = {...agent, audience: 'admin', scopes: ['admin']};
  const item = financialProposal();
  const calls: unknown[] = [];
  start(card, (path, method, body): Response => {
    if (path === agents) return Response.json({items: [admin]});
    if (path === intents + '/21') return Response.json(item);
    calls.push({path, method, body});
    return Response.json({...item, revision: '2', decidedAt: date, status: 'confirmed',
      result: {status: 'confirmed', operationId: '901'}});
  }, '7', true);
  expect(await screen.findByText('Сумма: 5,00 BC')).toBeInTheDocument();
  expect(screen.getByText('Счёт: 2,00 BC → 7,00 BC')).toBeInTheDocument();
  expect(screen.getByText('Итоги конкурса')).toBeInTheDocument();
  expect(screen.queryByText(/preview-only/)).toBeNull();
  await click('Подтвердить действие');
  expect(await screen.findByText('Операция №901')).toBeInTheDocument();
  expect(calls).toEqual([{path: intents + '/21/confirm', method: 'POST',
    body: {expectedRevision: '1', requestId: expect.any(String)}}]);
});

const dividendIntent = {
  id: '21', connectionId: '10', clientId: 'Portfolio', userId: '7', audience: 'admin',
  kind: 'set_bot_dividend_settings', target: id, requestId: 'bot-dividends', status: 'pending', revision: '1',
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  terms: {
    requestId: 'bot-dividends', botId: id, username: bot.username, expectedRevision: '4', expectedDefaultRevision: '0',
    expectedDividendDay: '2027-01-03', reason: 'Смена ставок по заявке владельца',
    before: {dividendMaxBonusRate: '3.5'},
    resetValues: {dividendEnabled: 'true', dividendBaseRate: '1', dividendMaxBonusRate: '2', dividendCostShareRate: '66.67'},
    values: {dividendEnabled: 'false', dividendBaseRate: '0'}, clear: ['dividendMaxBonusRate'],
  },
};

it('reviews the selected bot, exact changes and reset before confirming its dividend settings', async (): Promise<void> => {
  const calls: unknown[] = [];
  start(mcp, (path, method, body): Response => {
    if (path === agents) return Response.json({items: [{...agent, audience: 'admin'}]});
    if (path === intents) return Response.json({items: [dividendIntent]});
    if (path === intents + '/21') return Response.json(dividendIntent);
    calls.push({path, method, body});
    return Response.json({...dividendIntent, status: 'confirmed', revision: '2', result: {revision: '5'}});
  }, '7', true);
  const link = await screen.findByRole('link', {name: /Изменить дивиденды @study_bot/});
  expect(link).not.toHaveTextContent('№');
  fireEvent.click(link);
  expect(await screen.findByRole('heading', {name: 'Изменить дивиденды @study_bot'})).toBeVisible();
  expect(screen.getByRole('time')).toHaveAttribute('datetime', '2027-01-03T00:00:00Z');
  expect(screen.getByText('Включено по умолчанию → Выключено')).toBeVisible();
  expect(screen.getByText('1% по умолчанию → 0%')).toBeVisible();
  expect(screen.getByText('3,5% → 2% по умолчанию')).toBeVisible();
  expect(screen.queryByText(/Доля издержек/)).toBeNull();
  expect(screen.getByText(dividendIntent.terms.reason)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/№|Версия|Ревизия|bot-dividends|9007199254740993/);
  expect(screen.getByRole('button', {name: 'Отклонить'})).toBeEnabled();
  expect(calls).toEqual([]);
  await click('Подтвердить');
  expect(await screen.findByText('Поручение выполнено')).toBeVisible();
  expect(document.body).not.toHaveTextContent(/№|[Вв]ерсия|[Рр]евизия/);
  expect(calls).toEqual([{path: intents + '/21/confirm', method: 'POST',
    body: {expectedRevision: '1', requestId: expect.any(String)}}]);
});

it('asks for a fresh dividend proposal after a stale decision', async (): Promise<void> => {
  start(card, (path, method): Response => {
    if (path === agents) return Response.json({items: [{...agent, audience: 'admin'}]});
    if (method === 'GET') return Response.json(dividendIntent);
    return Response.json({...dividendIntent, status: 'rejected', revision: '2', result: {code: 'stale'}}, {status: 422});
  }, '7', true);
  await click('Подтвердить');
  expect(await screen.findByText(/Настройки или дата изменились/)).toBeVisible();
  expect(screen.queryByRole('button', {name: 'Подтвердить'})).toBeNull();
});

function financialProposal() {
  const terms = {requestId: 'mint', reason: 'Итоги конкурса', target: 'user', ownerId: '8',
    expectedRevision: '3', amountMinor: '500'};
  const preview = {target: terms.target, ownerId: terms.ownerId, targetBeforeMinor: '200', targetAfterMinor: '700',
    reserveMinor: '400', supplyMinor: '900', reserveAfterMinor: '400', supplyAfterMinor: '1400',
    amountMinor: terms.amountMinor, confirmation: 'preview-only'};
  return {id: '21', connectionId: '10', clientId: 'Portfolio', userId: '7', audience: 'admin', kind: 'issue_bc',
    target: 'user/8', requestId: terms.requestId, terms: {...terms, preview}, status: 'pending', revision: '1',
    createdAt: date, expiresAt: new Date(Date.now() + 300000).toISOString()};
}

it('keeps decline available when the administrator cannot spend an insufficient reserve', async (): Promise<void> => {
  const item = financialProposal();
  const invalid = {...item, kind: 'adjust_bc', terms: {...item.terms, preview: {...item.terms.preview,
    reserveAfterMinor: '-100', code: 'insufficient_funds'}}};
  start(card, (path): Response => path === agents
    ? Response.json({items: [{...agent, audience: 'admin'}]}) : Response.json(invalid), '7', true);
  expect(await screen.findByText(/Недостаточно средств/)).toBeInTheDocument();
  expect(screen.queryByText(/Подтвердить действие/)).toBeNull();
  expect(screen.getByRole('button', {name: 'Отклонить'})).toBeEnabled();
});

it('shows the selected bot’s delivery and edits its scopes using the displayed revision', async (): Promise<void> => {
  const current = {...botConnection, webhookUrl: 'https://example.test/events',
    lastDelivery: {paymentId: '31', status: 'delivered', attempts: 2, updatedAt: date}};
  const calls: unknown[] = [];
  start(connections, (path, method, body): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === connections) return Response.json({items: [current], webhooksAvailable: true});
    calls.push({path, method, body});
    return Response.json({requestId: body.requestId, status: 'confirmed', kind: 'key_scopes',
      connection: {...current, revision: '2', scopes: body.scopes}});
  });
  expect(await screen.findByText(/Платёж №31 · Доставлено · Попыток 2/)).toBeInTheDocument();
  await click('Настроить доступ');
  fireEvent.click(screen.getByRole('checkbox', {name: /Переводы/}));
  fireEvent.click(screen.getByRole('checkbox', {name: /Возвраты/}));
  fireEvent.click(screen.getByRole('checkbox', {name: /Управление дивидендами/}));
  await click('Сохранить доступ');
  expect(screen.getByText('Возвраты')).toBeInTheDocument();
  expect(screen.getByText('Управление дивидендами')).toBeVisible();
  expect(screen.getByText(/Bot2Bot MCP.*только этого бота/)).toBeVisible();
  await click('Подтвердить');
  expect(await screen.findByText('Доступ сохранён')).toBeInTheDocument();
  expect(calls).toEqual([{path: connections + '/22', method: 'PATCH',
    body: {expectedRevision: '1', requestId: expect.any(String), scopes: ['payments', 'transfers', 'refunds', 'dividends']}}]);
});

it('keeps revocation available while the list of proposals is down', async (): Promise<void> => {
  const calls: string[] = [];
  start(mcp, (path, method, body): Response => {
    if (path === agents) return Response.json({items: [agent]});
    if (path === intents) return Response.json({code: 'unavailable'}, {status: 503});
    calls.push(method + ' ' + path);
    return Response.json({requestId: body.requestId, kind: 'agent_revoke', status: 'confirmed',
      connection: {...agent, revision: '2', revokedAt: date}});
  });
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  await click('Отозвать доступ');
  await click('Отозвать доступ');
  expect(await screen.findByText('Доступ отозван')).toBeInTheDocument();
  expect(calls).toEqual(['POST ' + agents + '/10/revoke']);
});

it('refuses another account’s proposal even when opened by a direct link', async (): Promise<void> => {
  const item = proposal();
  const calls: string[] = [];
  start(card, (path, method): Response => {
    calls.push(method + ' ' + path);
    return Response.json(item);
  }, '8');
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(screen.queryByText(/STUDY/)).toBeNull();
  expect(screen.queryByText('Подтвердить сделку')).toBeNull();
  expect(calls).toEqual(['GET ' + intents + '/21']);
});

it('hands a request from an external browser to an authenticated Mini App for an explicit decision', async (): Promise<void> => {
  const handle = 'ABCDEF'.repeat(5);
  const externalRequest = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', undefined);
  vi.stubGlobal('fetch', externalRequest);
  window.location.hash = '#' + mcp + '?authorization=' + handle;
  const external = render(<App />);
  expect(await screen.findByLabelText('Код подключения')).toHaveValue(handle);
  expect(screen.queryByRole('button', {name: 'Выдать доступ'})).toBeNull();
  expect(externalRequest).not.toHaveBeenCalled();
  external.unmount();

  const sent: string[] = [];
  start(mcp, (path, method): Response => {
    sent.push(method + ' ' + path);
    if (path === agents + '?authorization=' + handle) return Response.json({items: [], authorization: {
      clientId: 'Portfolio', audience: 'client', redirectUri: 'https://agent.example.test/callback',
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    }});
    return Response.json({items: []});
  });
  await click('Подключить агента');
  const input = screen.getByLabelText('Код подключения');
  fireEvent.change(input, {target: {value: 'https://example.test/'}});
  expect(screen.getByRole('button', {name: 'Проверить запрос'})).toBeDisabled();
  fireEvent.change(input, {target: {value: handle}});
  await click('Проверить запрос');
  expect(await screen.findByText('Portfolio')).toBeInTheDocument();
  expect(screen.getByText('https://agent.example.test/callback')).toBeInTheDocument();
  await click('Отмена');
  expect(await screen.findByText('Нет подключённых агентов')).toBeInTheDocument();
  expect(sent).toContain('GET ' + agents + '?authorization=' + handle);
  expect(sent.every((request: string): boolean => request.startsWith('GET '))).toBe(true);
  expect(JSON.stringify(sessionStorage)).not.toContain(handle);
});

it.each(['lost', 'reload', 'refused'])('checks a later revocation independently of a missing key request (%s)', async (mode: string): Promise<void> => {
  const calls: string[] = [];
  let issue = '';
  let revoke = '';
  const handler: RequestHandler = (path, method, body): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === connections) return Response.json({items: [], webhooksAvailable: false});
    if (path === agents) return Response.json({items: [agent]});
    if (path === intents) return Response.json({items: []});
    calls.push(method + ' ' + path);
    if (path === cabinet + '/keys') {
      issue = String(body.requestId);
      throw new TypeError('not sent');
    }
    if (path === agents + '/10/revoke') {
      revoke = String(body.requestId);
      if (mode === 'refused') return Response.json({code: 'stale'}, {status: 409});
      throw new TypeError('lost reply');
    }
    if (path === agents + '?requestId=' + revoke) return Response.json({requestId: revoke, kind: 'agent_revoke',
      status: 'confirmed', connection: {...agent, revision: '2', revokedAt: date}});
    return Response.json({code: 'not_found'}, {status: 404});
  };
  const page = start(connections, handler);
  await click('Создать ключ');
  await click('Сохранить доступ');
  await click('Подтвердить');
  await click('Проверить результат');
  expect(await screen.findByText(/Результат ещё не найден/)).toBeInTheDocument();

  window.location.hash = '#' + mcp;
  await click('Отозвать доступ');
  await click('Отозвать доступ');
  const expected = ['POST ' + cabinet + '/keys', 'GET ' + connections + '?requestId=' + issue, 'POST ' + agents + '/10/revoke'];
  if (mode === 'refused') {
    expect(await screen.findByText(/Условия изменились/)).toBeInTheDocument();
    expect(screen.queryByText(/Результат операции пока неизвестен/)).toBeNull();
  } else {
    await screen.findByText('Результат операции пока неизвестен.');
    if (mode === 'reload') {
      page.unmount();
      start('/balance', handler);
      await click(/Проверить результат.*подключен/);
      expect(await screen.findByRole('button', {name: /Выдача ключа/})).toBeInTheDocument();
      await click(/Отзыв доступа агента/);
    } else await click('Проверить результат');
    expect(await screen.findByText('Доступ отозван')).toBeInTheDocument();
    expected.push('GET ' + agents + '?requestId=' + revoke);
  }
  expect(calls).toEqual(expected);
  expect(JSON.stringify(sessionStorage)).toContain(issue);
  expect(JSON.stringify(sessionStorage)).not.toContain(revoke);
});

it('shows effective fee and access changes before confirming a settings reset', async (): Promise<void> => {
  const item = {...financialProposal(), kind: 'set_platform_settings', target: 'economy_settings', terms: {
    requestId: 'mint', reason: 'Вернуть исходные правила', expectedRevision: '3',
    clear: ['tradeEnabled', 'transferRate', 'paymentEnabled', 'tradeLimitMinor'],
    resetValues: {tradeEnabled: 'false', transferRate: '0.5', paymentEnabled: 'true'},
  }};
  start(card, (path): Response => path === agents
    ? Response.json({items: [{...agent, audience: 'admin'}]}) : Response.json(item), '7', true);
  expect(await screen.findByText('Торговля')).toBeInTheDocument();
  expect(screen.getByText('Торговля').parentElement).toHaveTextContent('Запрещено');
  expect(screen.getByText('Оплата услуг').parentElement).toHaveTextContent('Разрешено');
  expect(screen.getByText('Перевод, %').parentElement).toHaveTextContent('0,5%');
  expect(screen.getByText('Максимум одной сделки, BC').parentElement).toHaveTextContent('Снять ограничение');
  expect(screen.getByRole('button', {name: 'Подтвердить действие'})).toBeEnabled();
});
