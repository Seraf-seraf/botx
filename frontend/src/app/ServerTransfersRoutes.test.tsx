import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';

const scroll = HTMLElement.prototype.scrollTo;
const createdAt = '2026-12-27T13:16:00Z';
const user = {kind: 'user', id: '1'};
const bot = {kind: 'bot', id: '9007199254740993'};
const recipient = {...bot, username: 'service_bot'};
const query = '/recipients?q=%40service_bot';
const terms = {
  sender: user, recipient: bot, amountMinor: '25000', message: 'Урок', initiator: 'user', initiatorId: '1',
  rate: '0.5', feeMinor: '125', totalMinor: '25125',
};
const quote = {...terms, availableMinor: '328000', afterMinor: '302875', confirmation: 'quote_1'};
const changed = {...quote, rate: '1', feeMinor: '250', totalMinor: '25250', afterMinor: '302750', confirmation: 'quote_2'};
const permission = {
  id: '7', userId: '1', botId: bot.id, username: recipient.username, perTransferMinor: '30000', budgetMinor: '100000',
  spentMinor: '30150', remainingMinor: '69850', revision: '2', updatedAt: createdAt, status: 'active',
};
const automatic = 'Разрешить автоматические списания';
const restoredId = '00000000-0000-4000-8000-000000000001';
const storageKey = 'botx.pending.transfers';
interface Call {
  path: string;
  method: string;
  body: Record<string, unknown>;
}
type Reply = (call: Call) => Response | Promise<Response>;
function balance(availableMinor = '328000'): Response {
  return Response.json({granted: true, ready: true, availableMinor, lockedMinor: '0'});
}
function start(path: string, reply: Reply, {admin = false, userId = '1', wallet = balance}: {
  admin?: boolean; userId?: string; wallet?: () => Response | Promise<Response>;
} = {}): Call[] {
  const calls: Call[] = [];
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {initData: 'signed', platform: 'web'}});
  vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
    if (input.endsWith('/auth/telegram')) {
      return Response.json({accessToken: 'secret', user: {id: userId, roles: admin ? ['admin', 'player'] : ['player']}});
    }
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret');
    const call = {path: input.slice('/api/v1'.length), method: init.method!, body: init.body ? JSON.parse(String(init.body)) : {}};
    calls.push(call);
    if (call.path === '/wallet') return wallet();
    if (call.path === query) return Response.json({items: [{...user, username: 'service_bot'}, recipient]});
    return reply(call);
  });
  window.location.hash = '#' + path;
  render(<App />);
  return calls;
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scroll;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.location.hash = '';
});

function missing(): Response {
  return Response.json({code: 'not_found'}, {status: 404});
}
async function click(name: string | RegExp): Promise<void> {
  fireEvent.click(await screen.findByRole('button', {name}));
}
async function enter(label: RegExp, value: string): Promise<void> {
  fireEvent.change(await screen.findByLabelText(label), {target: {value}});
}
async function choose(): Promise<void> {
  await enter(/Username или ID/, '@service_bot');
  await click('Найти');
  await click(/@service_bot.*Бот/);
}
async function draft(): Promise<void> {
  await click('Перевести BC');
  await choose();
  await enter(/Сумма получателю/, '250,00');
  await enter(/Сообщение/, 'Урок');
  await click('Рассчитать');
}

it('does not let a second tap on the calculation commit or dismiss the transfer', async (): Promise<void> => {
  const calls = start('/balance', ({path}: Call): Response =>
    path === '/transfers/quote' ? Response.json(quote) : missing());
  await click('Перевести BC');
  await choose();
  await enter(/Сумма получателю/, '250');
  await enter(/Сообщение/, 'Урок');
  fireEvent.click(await screen.findByRole('button', {name: 'Рассчитать'}), {detail: 1});
  const confirm = await screen.findByRole('button', {name: 'Подтвердить перевод'});
  const change = screen.getByRole('button', {name: 'Изменить'});
  expect(confirm).toBeDisabled();
  expect(change).toBeDisabled();
  fireEvent.click(confirm, {detail: 2});
  fireEvent.click(change, {detail: 2});
  expect(calls.some((call: Call): boolean => call.path === '/transfers')).toBe(false);
  await waitFor((): void => expect(confirm).toBeEnabled());
  expect(change).toBeEnabled();
  fireEvent.click(change);
  expect(await screen.findByLabelText(/Сумма получателю/)).toHaveValue('250');
});

it('requires new consent for a changed quote and checks the original key on a lost response', async (): Promise<void> => {
  let key = '';
  const calls = start('/balance', ({path, body}: Call): Response => {
    if (path === '/transfers/quote') return Response.json(quote);
    if (path === '/transfers') {
      if (body.confirmation === quote.confirmation) return Response.json({
        requestId: body.requestId, kind: 'transfer', status: 'rejected', code: 'quote_changed', quote: changed, createdAt,
      }, {status: 409});
      key = String(body.requestId);
      throw new Error('lost');
    }
    if (path === '/requests/' + key) return Response.json({
      requestId: key, kind: 'transfer', status: 'confirmed', quote: changed, createdAt, operationId: '96',
    });
    if (path === '/operations/96') return Response.json({
      kind: 'transfer', operationId: '96', amountMinor: '-25250', feeMinor: '250', afterMinor: '302750', createdAt,
      transfer: {...terms, rate: '1', feeMinor: '250', totalMinor: '25250'},
    });
    return missing();
  });
  await draft();
  expect(await screen.findByText('251,25 BC')).toBeInTheDocument();
  expect(screen.getByText('3 028,75 BC')).toBeInTheDocument();
  await click('Подтвердить перевод');
  expect(await screen.findByText('Условия изменились')).toBeInTheDocument();
  expect(screen.getByText('252,50 BC')).toBeInTheDocument();
  expect(calls.filter((c: Call): boolean => c.path === '/transfers')).toHaveLength(1);
  await click('Подтвердить новые условия');
  expect(await screen.findByText('Перевод выполнен')).toBeInTheDocument();
  expect(calls.filter((c: Call): boolean => c.path === '/transfers').map((c: Call): object => c.body)).toEqual([
    {requestId: expect.any(String), recipient: bot, amountMinor: '25000', message: 'Урок', confirmed: true, confirmation: 'quote_1'},
    {requestId: key, recipient: bot, amountMinor: '25000', message: 'Урок', confirmed: true, confirmation: 'quote_2'},
  ]);
  expect(calls.find((c: Call): boolean => c.path === '/transfers')?.body.requestId).not.toBe(key);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
  await click('Открыть чек');
  expect(await screen.findByText('Чек №96')).toBeInTheDocument();
  expect(screen.getByText('Урок')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/quote_2|secret/);
});

it('does not present the old balance as available for a new transfer while a refresh is pending or failed', async (): Promise<void> => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done): void => {resolve = done;});
  let wallet: () => Response | Promise<Response> = balance;
  const calls = start('/balance', ({path, body}: Call): Response => {
    if (path === '/transfers/quote') return Response.json(quote);
    if (path !== '/transfers') return missing();
    wallet = (): Promise<Response> => pending;
    return Response.json({requestId: body.requestId, kind: 'transfer', status: 'confirmed', quote, createdAt, operationId: '96'});
  }, {wallet: (): Response | Promise<Response> => wallet()});
  await draft();
  await click('Подтвердить перевод');
  await screen.findByText('Перевод выполнен');
  await click('Новый перевод');
  await screen.findByRole('heading', {name: 'Новый перевод'});
  expect(screen.queryByText(/Доступно 3 280,00/)).toBeNull();
  await act(async (): Promise<void> => {resolve(new Response(null, {status: 503}));});
  expect(await screen.findByText('Баланс не обновлён.')).toBeVisible();
  expect(screen.queryByText(/Доступно 3 280,00/)).toBeNull();
  wallet = (): Response => balance(quote.afterMinor);
  await click('Обновить баланс');
  expect(await screen.findByText('Доступно 3 028,75 BC')).toBeVisible();
  expect(calls.filter((call: Call): boolean => call.path === '/transfers')).toHaveLength(1);
});

it('keeps recipient, amount and message after retrying a failed balance refresh', async (): Promise<void> => {
  let available = true;
  start('/transfers/new', missing, {wallet: (): Response => available ? balance() : new Response(null, {status: 503})});
  await choose();
  await enter(/Сумма получателю/, '30');
  await enter(/Сообщение/, 'Занятие');
  available = false;
  fireEvent.focus(window);
  expect(await screen.findByText('Баланс не обновлён.')).toBeVisible();
  expect(screen.queryByText(/Доступно 3 280,00/)).toBeNull();
  available = true;
  await click('Обновить баланс');
  expect(await screen.findByText('Доступно 3 280,00 BC')).toBeVisible();
  expect(screen.getByText(/@service_bot/)).toBeVisible();
  expect(screen.getByLabelText(/Сумма получателю/)).toHaveValue('30');
  expect(screen.getByLabelText(/Сообщение/)).toHaveValue('Занятие');
});

it('limits BC input to integer hundredths, shows a shortfall and lets the user correct it', async (): Promise<void> => {
  const calls = start('/transfers/new', ({path}: Call): Response => path === '/transfers/quote'
    ? Response.json({...quote, availableMinor: '25000', afterMinor: '0', confirmation: undefined,
        code: 'insufficient_funds', shortfallMinor: '125'}, {status: 422})
    : missing());
  await choose();
  for (const value of ['0', '1.001', '-5', '92233720368547758.08', '1e10']) {
    await enter(/Сумма получателю/, value);
    expect(screen.getByRole('button', {name: 'Рассчитать'})).toBeDisabled();
  }
  await enter(/Сумма получателю/, '250');
  await enter(/Сообщение/, 'Урок');
  await click('Рассчитать');
  expect(await screen.findByText(/Не хватает 1,25 BC/)).toBeInTheDocument();
  await click('Изменить сумму');
  await enter(/Сумма получателю/, '0.01');
  expect(screen.getByRole('button', {name: 'Рассчитать'})).toBeEnabled();
  expect(calls.filter((c: Call): boolean => c.path === '/transfers')).toHaveLength(0);
});

it('keeps the message and amount when selecting someone else after a self transfer', async (): Promise<void> => {
  const calls = start('/transfers/new', ({path}: Call): Response => path === '/transfers/quote'
    ? Response.json({...quote, recipient: user, code: 'self_transfer', confirmation: undefined}, {status: 422}) : missing());
  await enter(/Username или ID/, '@service_bot');
  await click('Найти');
  await click(/@service_bot.*Игрок/);
  await enter(/Сумма получателю/, '250');
  await enter(/Сообщение/, 'Урок');
  await click('Рассчитать');
  await click('Изменить получателя');
  await choose();
  expect(screen.getByLabelText(/Сумма получателю/)).toHaveValue('250');
  expect(screen.getByLabelText(/Сообщение/)).toHaveValue('Урок');
  expect(calls.some(({path}) => path === '/transfers')).toBe(false);
});

it('separates status from explicit retry of the same transfer and restores by key only', async (): Promise<void> => {
  const calls = start('/balance', ({path}: Call): Response => {
    if (path === '/transfers/quote') return Response.json(quote);
    if (path === '/transfers') throw new Error('lost');
    return missing();
  });
  await draft();
  await click('Подтвердить перевод');
  await click('Проверить статус');
  await screen.findByText('Результат пока неизвестен');
  expect(calls.filter((c: Call): boolean => c.path === '/transfers')).toHaveLength(1);
  expect(calls.filter((c: Call): boolean => c.path.startsWith('/requests/'))).toHaveLength(2);
  await click('Повторить перевод');
  await screen.findByText('Результат пока неизвестен');
  const posts = calls.filter((c: Call): boolean => c.path === '/transfers');
  expect(posts).toHaveLength(2);
  expect(posts[0]).toEqual(posts[1]);
  const requestId = posts[0]!.body.requestId;
  expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toEqual({userId: '1', requestId, kind: 'transfer'});
  cleanup();
  const reloaded = start('/balance', missing);
  expect(await screen.findByText('Результат пока неизвестен')).toBeInTheDocument();
  expect(reloaded.some((c: Call): boolean => c.path === '/requests/' + requestId)).toBe(true);
  expect(reloaded.some((c: Call): boolean => c.method !== 'GET')).toBe(false);
  expect(screen.queryByRole('button', {name: 'Повторить перевод'})).toBeNull();
  cleanup();
  const other = start('/balance', missing, {userId: '2'});
  await screen.findByRole('heading', {name: 'Баланс'});
  expect(sessionStorage.getItem(storageKey)).toBeNull();
  expect(other.some((c: Call): boolean => c.path.startsWith('/requests/'))).toBe(false);
});

it('restores a permission from the nonfinancial area and never reads the key as a financial operation', async (): Promise<void> => {
  sessionStorage.setItem(storageKey, JSON.stringify({userId: '1', requestId: restoredId, kind: 'permission_update'}));
  const calls = start('/balance', ({path}: Call): Response =>
    path === '/payments/requests/' + restoredId ? Response.json({
      requestId: restoredId, kind: 'permission_update', status: 'confirmed', createdAt, permission,
    }) : missing());
  expect(await screen.findByText('Лимиты изменены')).toBeInTheDocument();
  expect(screen.getByText('698,50 BC')).toBeInTheDocument();
  expect(calls.some((c: Call): boolean => c.path === '/requests/' + restoredId)).toBe(false);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

it.each([true, false])('explains exhausted and disabled grants before saving (transfers enabled: %s)',
  async (transferEnabled: boolean): Promise<void> => {
    start('/wallet/permissions', (): Response => Response.json({
      items: [{...permission, budgetMinor: permission.spentMinor, remainingMinor: '0'}],
      active: '1', total: '1', transferRate: '0.5', transferEnabled,
    }));
    await click(/@service_bot/);
    await click('Изменить лимиты');
    expect(screen.getByText(/Бюджет исчерпан/)).toBeVisible();
    expect(screen.queryByText(/сможет отправ|сможет переводить/i)).toBeNull();
    expect(screen.queryByText('Пример перевода')).toBeNull();
    await enter(/Общий бюджет/, '302');
    expect(screen.queryByText(/Бюджет исчерпан/)).toBeNull();
    if (transferEnabled) expect(screen.getByText(/На такой перевод бюджета не хватит/)).toBeVisible();
    else expect(screen.queryByText('Пример перевода')).toBeNull();
    await enter(/Общий бюджет/, '301,50');
    await click('Продолжить');
    expect(screen.getByText(/Бюджет исчерпан/)).toBeVisible();
    if (!transferEnabled) expect(screen.getByText(/Переводы на платформе временно отключены/)).toBeVisible();
    expect(screen.queryByText(/сможет отправ|сможет переводить/i)).toBeNull();
    expect(screen.getByRole('button', {name: 'Подтвердить изменение'})).toBeEnabled();
  });

it.each([['0', '0,00', '300,00'], ['1.25', '3,75', '303,75']])(
  'shows the current rate %s and spend for an edited grant without blocking smaller budgets',
  async (transferRate: string, fee: string, cost: string): Promise<void> => {
    start('/wallet/permissions', (): Response => Response.json({
      items: [permission], active: '1', total: '1', transferRate, transferEnabled: true,
    }));
    await click(/@service_bot/);
    expect(screen.queryByText('Версия разрешения')).toBeNull();
    expect(screen.getByRole('checkbox', {name: automatic})).toBeChecked();
    expect(screen.getByText(transferRate.replace('.', ',') + '%')).toBeVisible();
    await click('Изменить лимиты');
    await enter(/Общий бюджет/, '302');
    expect(screen.getByText(fee + ' BC')).toBeVisible();
    expect(screen.getByText('Из бюджета уйдёт').parentElement).toHaveTextContent(cost + ' BC');
    expect(screen.getByRole('button', {name: 'Продолжить'})).toBeEnabled();
  });

it('rejects permission amounts above the input maximum and accepts supported decimal drafts', async (): Promise<void> => {
  const calls = start('/wallet/permissions', ({path}: Call): Response => path === '/me/transfer-permissions'
    ? Response.json({items: [permission], active: '1', total: '1', transferRate: '0.5', transferEnabled: true})
    : missing());
  await click(/@service_bot/);
  await click('Изменить лимиты');

  const perTransfer = screen.getByLabelText(/За один перевод/);
  const budget = screen.getByLabelText(/Общий бюджет/);
  await enter(/За один перевод/, '2222222222222244444');
  await enter(/Общий бюджет/, '2222222222222222');
  expect(perTransfer).toHaveValue('2222222222222244444');
  expect(budget).toHaveValue('2222222222222222');
  expect(perTransfer).toHaveAttribute('aria-invalid', 'true');
  expect(budget).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getAllByRole('alert')).toHaveLength(2);
  expect(screen.getAllByRole('alert')[0]).toHaveTextContent('1 000 000,00 BC');
  expect(screen.queryByText('Пример перевода')).toBeNull();
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();

  await enter(/За один перевод/, '900000,25');
  await enter(/Общий бюджет/, '1000000.00');
  expect(perTransfer).toHaveValue('900000,25');
  expect(budget).toHaveValue('1000000.00');
  expect(perTransfer).not.toHaveAttribute('aria-invalid');
  expect(budget).not.toHaveAttribute('aria-invalid');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeEnabled();
  expect(screen.getByText('Пример перевода')).toBeVisible();

  await enter(/Общий бюджет/, '1000000,01');
  expect(budget).toHaveValue('1000000,01');
  expect(budget).toHaveAttribute('aria-invalid', 'true');
  expect(screen.queryByText('Пример перевода')).toBeNull();
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await enter(/Общий бюджет/, '1000000.00');
  await enter(/За один перевод/, '0,01');
  expect(perTransfer).toHaveValue('0,01');
  expect(perTransfer).not.toHaveAttribute('aria-invalid');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeEnabled();

  await enter(/За один перевод/, '1000000.01');
  expect(perTransfer).toHaveValue('1000000.01');
  expect(perTransfer).toHaveAttribute('aria-invalid', 'true');
  expect(screen.queryByText('Пример перевода')).toBeNull();
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await enter(/За один перевод/, '1.001');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await enter(/За один перевод/, '1.');
  expect(perTransfer).toHaveValue('1.');
  expect(perTransfer).not.toHaveAttribute('aria-invalid');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeEnabled();
  await enter(/За один перевод/, '');
  expect(perTransfer).toHaveValue('');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  expect(calls.filter((call: Call): boolean => call.method !== 'GET')).toHaveLength(0);
});

it('keeps existing permission amounts above the new input maximum readable', async (): Promise<void> => {
  const legacy = {...permission, perTransferMinor: '200000000', budgetMinor: '250000000',
    spentMinor: '150000000', remainingMinor: '100000000'};
  start('/wallet/permissions', ({path}: Call): Response => path === '/me/transfer-permissions'
    ? Response.json({items: [legacy], active: '1', total: '1', transferRate: '0.5', transferEnabled: true})
    : missing());
  await click(/@service_bot/);
  expect(screen.getByText('2 000 000,00 BC')).toBeVisible();
  expect(screen.getByText('2 500 000,00 BC')).toBeVisible();
  expect(screen.getByText('1 500 000,00 BC')).toBeVisible();
  expect(screen.getByText('1 000 000,00 BC')).toBeVisible();
});

it('grants one bot, preserves spend on edit, handles stale state and confirms revocation', async (): Promise<void> => {
  const route = '/me/transfer-permissions';
  let actual = {...permission, revision: '0'};
  const calls = start('/balance', ({method, path, body}: Call): Response => {
    if (path === route) return Response.json({
      items: actual.revision === '0' ? [] : [actual], active: actual.status === 'active' ? '1' : '0', total: '1',
      transferRate: '0.5', transferEnabled: true,
    });
    if (path !== route + '/' + bot.id) return missing();
    const kind = method === 'DELETE' ? 'permission_revoke' : 'permission_' + String(body.action);
    const stale = body.action === 'update' && body.expectedRevision === '2';
    if (kind === 'permission_grant') actual = {...permission};
    if (stale) actual = {...actual, revision: '3'};
    else if (method === 'DELETE') actual = {...actual, revision: '5', status: 'revoked'};
    else if (kind === 'permission_update') actual = {...actual, budgetMinor: '90000', remainingMinor: '59850', revision: '4'};
    return Response.json({kind, requestId: body.requestId, status: stale ? 'rejected' : 'confirmed', createdAt,
      permission: actual, ...(stale ? {code: 'stale'} : {})}, {status: stale ? 409 : 200});
  });
  await click('Разрешения ботам');
  await click('Выдать разрешение');
  await choose();
  expect(screen.queryByText(/сброс.*каждый день/i)).toBeNull();
  await enter(/За один перевод/, '300');
  await enter(/Общий бюджет/, '1000');
  expect(screen.getByText('1,50 BC')).toBeVisible();
  expect(screen.getByText('301,50 BC')).toBeVisible();
  await click('Продолжить');
  expect(screen.getByText(/Оплату услуг вы подтверждаете отдельно/)).toBeVisible();
  expect(calls.some((c: Call): boolean => c.method === 'PUT')).toBe(false);
  expect(screen.getByRole('checkbox', {name: automatic})).not.toBeChecked();
  expect(screen.getByRole('button', {name: 'Подтвердить выдачу'})).toBeDisabled();
  fireEvent.click(screen.getByLabelText(automatic));
  await click('Отменить');
  await click('Продолжить');
  expect(screen.getByLabelText(automatic)).not.toBeChecked();
  fireEvent.click(screen.getByLabelText(automatic));
  await click('Подтвердить выдачу');
  expect(await screen.findByText('Разрешение выдано')).toBeInTheDocument();
  expect(screen.getByText('698,50 BC')).toBeInTheDocument();
  await click('К разрешениям');
  await click(/@service_bot/);
  await click('Изменить лимиты');
  await enter(/Общий бюджет/, '200');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await enter(/Общий бюджет/, '900');
  await click('Продолжить');
  await click('Подтвердить изменение');
  expect(await screen.findByText(/Разрешение изменилось/)).toBeInTheDocument();
  await click('К разрешениям');
  await click(/@service_bot/);
  await click('Изменить лимиты');
  await enter(/Общий бюджет/, '900');
  await click('Продолжить');
  await click('Подтвердить изменение');
  expect(await screen.findByText('Лимиты изменены')).toBeInTheDocument();
  expect(await screen.findByText('598,50 BC')).toBeInTheDocument();
  await click('К разрешениям');
  await click(/@service_bot/);
  await click('Отозвать');
  await click('Подтвердить отзыв');
  expect(await screen.findByText('Разрешение отозвано')).toBeInTheDocument();
  expect(calls.filter((c: Call): boolean => c.method !== 'GET').map((c: Call): unknown[] =>
    [c.method, c.path, c.body.expectedRevision, c.body.action, c.body.perTransferMinor, c.body.budgetMinor])).toEqual([
    ['PUT', route + '/' + bot.id, '0', 'grant', '30000', '100000'],
    ['PUT', route + '/' + bot.id, '2', 'update', '30000', '90000'],
    ['PUT', route + '/' + bot.id, '3', 'update', '30000', '90000'],
    ['DELETE', route + '/' + bot.id, '4', undefined, undefined, undefined],
  ]);
  await click('К разрешениям');
  await click(/@service_bot/);
  expect(screen.queryByRole('checkbox')).toBeNull();
  await click('Выдать заново');
  await click('Продолжить');
  expect(screen.getByLabelText(automatic)).not.toBeChecked();
  expect(screen.getByRole('button', {name: 'Подтвердить выдачу'})).toBeDisabled();
});

it('limits the admin to actual totals, the audit and revocation with a reason', async (): Promise<void> => {
  const calls = start('/admin', ({path, body}: Call): Response => {
    if (path === '/admin/transfer-permissions') return Response.json({items: [permission], active: '3', total: '9', transferRate: '0.5', transferEnabled: true});
    if (path === '/admin/economy/audit?scope=permissions&permissionId=7') return Response.json({items: []});
    if (path === '/admin/transfer-permissions/7/revoke') return Response.json({
      kind: 'permission_admin_revoke', requestId: body.requestId, status: 'confirmed', createdAt,
      permission: {...permission, status: 'revoked', revision: '3'},
    });
    return missing();
  }, {admin: true, userId: '4'});
  fireEvent.click(await screen.findByRole('link', {name: 'Разрешения ботам'}));
  expect(await screen.findByText(/Действуют.*3.*Всего.*9/)).toBeInTheDocument();
  expect(screen.queryByText('Выдать разрешение')).toBeNull();
  await click(/@service_bot/);
  expect(await screen.findByText('Журнал разрешения')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', {name: automatic})).toBeNull();
  expect(screen.queryByText('Изменить лимиты')).toBeNull();
  await click('Отозвать');
  expect(screen.getByRole('button', {name: 'Подтвердить отзыв'})).toBeDisabled();
  await enter(/Причина/, 'Нарушение условий');
  await click('Подтвердить отзыв');
  expect(await screen.findByText('Разрешение отозвано')).toBeInTheDocument();
  expect(calls.find((c: Call): boolean => c.method === 'POST')?.body).toEqual({
    requestId: expect.any(String), expectedRevision: '2', reason: 'Нарушение условий',
  });
});

it('guards admin navigation for players', async (): Promise<void> => {
  const calls = start('/admin/permissions', missing);
  expect(await screen.findByRole('heading', {name: 'Баланс'})).toBeInTheDocument();
  expect(calls.some((c: Call): boolean => c.path.startsWith('/admin'))).toBe(false);
});

it('pages through recipient search results in both directions', async (): Promise<void> => {
  const first = {...recipient, username: 'student_bot'};
  const second = {...user, username: 'school_bot'};
  const calls = start('/transfers/new', ({path}: Call): Response => {
    if (path === '/recipients?q=%40service_bott') return Response.json({items: [first], nextCursor: '9007199254740993:bot'});
    if (path === '/recipients?q=%40service_bott&cursor=9007199254740993%3Abot') return Response.json({items: [second]});
    return missing();
  });
  await enter(/Username или ID/, '@service_bott');
  await click('Найти');
  expect(await screen.findByText(/@student_bot/)).toBeVisible();
  await click('Следующая страница');
  expect(await screen.findByText(/@school_bot/)).toBeVisible();
  await click('Предыдущая страница');
  expect(await screen.findByText(/@student_bot/)).toBeVisible();
  expect(calls.some((call: Call): boolean => call.path === '/recipients?q=%40service_bott&cursor=9007199254740993%3Abot')).toBe(true);
});

it('preserves the wallet deep link and returns to it from filtered history', async (): Promise<void> => {
  start('/wallet', ({path}: Call): Response => path.startsWith('/wallet/history') ? Response.json({items: []}) : missing());
  await screen.findByRole('heading', {name: 'Баланс'});
  expect(window.location.hash).toBe('#/wallet');
  await click('История операций');
  await screen.findByText('Операций пока нет');
  expect(window.location.hash).toBe('#/wallet/history');
  await click('Переводы');
  await screen.findByText('Операций пока нет');
  expect(window.location.hash).toBe('#/wallet/history?kind=transfer');
  await click('Назад');
  await screen.findByRole('heading', {name: 'Баланс'});
  expect(window.location.hash).toBe('#/wallet');
});

it('links the full wallet row to each receipt and keeps the initial grant read-only', async (): Promise<void> => {
  const dividend = {marketId: '4', ticker: 'NAVI', day: '2026-12-26', baseMinor: '100', bonusMinor: '50'};
  const items = [
    {kind: 'buy', operationId: '54', amountMinor: '-500', afterMinor: '9750', createdAt},
    {kind: 'sell', operationId: '53', amountMinor: '100', afterMinor: '10250', createdAt},
    {kind: 'dividend', operationId: '52', amountMinor: '150', afterMinor: '10150', createdAt, dividend},
    {kind: 'grant', operationId: '51', amountMinor: '10000', afterMinor: '10000', createdAt},
  ];
  start('/wallet/history', ({path}: Call): Response => path === '/wallet/history' ? Response.json({items}) : missing());
  const buy = await screen.findByRole('link', {name: 'Мой чек по операции №54'});
  expect(buy).toHaveAttribute('href', '#/trades?operationId=54');
  expect(buy).toContainElement(screen.getByText('Покупка акций · №54'));
  expect(buy).toHaveTextContent('−5,00 BC');
  const sell = screen.getByRole('link', {name: 'Мой чек по операции №53'});
  expect(sell).toHaveAttribute('href', '#/trades?operationId=53');
  expect(sell).toContainElement(screen.getByText('Продажа или выкуп акций · №53'));
  const payout = screen.getByRole('link', {name: /NAVI · за .*\d{2}:\d{2} – .*\d{2}:\d{2}/});
  expect(payout).toHaveAttribute('href', '#/operations/52');
  expect(payout).toContainElement(screen.getByText('Дивиденды · №52'));
  const grant = screen.getByText('Стартовое начисление · №51');
  expect(grant.closest('a, button')).toBeNull();
  fireEvent.click(grant);
  expect(window.location.hash).toBe('#/wallet/history');
});

it('shows dividend debits and their receipts in the issuing bot wallet', async (): Promise<void> => {
  const entry = {
    kind: 'dividend', operationId: '52', amountMinor: '-150', afterMinor: '50', createdAt,
    dividend: {marketId: '4', ticker: 'NAVI', day: '2026-12-26', baseMinor: '100', bonusMinor: '50'},
  };
  const history = '/wallet/history?botId=' + bot.id;
  start(history, ({path}: Call): Response => {
    if (path === history) return Response.json({items: []});
    if (path === history + '&kind=dividend') return Response.json({items: [entry]});
    if (path === '/operations/52?botId=' + bot.id) return Response.json(entry);
    return missing();
  });
  await click('Дивиденды');
  const payment = await screen.findByRole('link', {name: /NAVI · за .*\d{2}:\d{2} – .*\d{2}:\d{2}/});
  expect(payment).toHaveTextContent('−1,50 BC');
  fireEvent.click(payment);
  expect(await screen.findByRole('heading', {name: 'Чек №52'})).toBeVisible();
  expect(screen.getByText('−1,50 BC')).toBeVisible();
  expect(screen.getByText('1,00 BC')).toBeVisible();
  await click('История операций');
  expect(await screen.findByRole('button', {name: 'Дивиденды'})).toHaveAttribute('aria-pressed', 'true');
});

it.each([
  ['', '-150'], ['?botId=' + bot.id, '150'], ['?botId=' + bot.id, '-149'],
])('rejects a dividend receipt with an inconsistent sign or amount (%s, %s)', async (query, amountMinor) => {
  const entry = {
    kind: 'dividend', operationId: '52', amountMinor, afterMinor: '50', createdAt,
    dividend: {marketId: '4', ticker: 'NAVI', day: '2026-12-26', baseMinor: '100', bonusMinor: '50'},
  };
  const path = '/operations/52' + query;
  start(path, (call: Call): Response => call.path === path ? Response.json(entry) : missing());
  expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось получить данные/);
  expect(screen.queryByText('NAVI')).toBeNull();
});

it('loads both kinds of transfers, follows cursors and keeps private fields out of incoming receipts', async (): Promise<void> => {
  const entry = {
    kind: 'transfer', operationId: '51', amountMinor: '25000', afterMinor: '35000', feeMinor: '125', createdAt,
    transfer: {...terms, sender: bot, recipient: user, initiator: 'owner', initiatorId: '8'},
    confirmation: 'hide_this', auth: 'private_token',
  };
  const calls = start('/wallet/history', ({path}: Call): Response => {
    if (path === '/wallet/history') return Response.json({items: []});
    if (path === '/wallet/history?kind=transfer') return Response.json({items: [entry]});
    if (path === '/wallet/history?kind=transfer&direction=incoming') return Response.json({items: [entry], nextCursor: '51'});
    if (path.endsWith('&cursor=51')) return Response.json({items: [{...entry, operationId: '38'}]});
    if (path === '/operations/38') return Response.json({...entry, operationId: '38'});
    return missing();
  });
  expect(await screen.findByText('Операций пока нет')).toBeInTheDocument();
  await click('Переводы');
  await click('Входящие');
  await click('Следующая страница');
  expect(await screen.findByText(/Перевод.*№38/)).toBeInTheDocument();
  await click('Предыдущая страница');
  expect(await screen.findByText(/Перевод.*№51/)).toBeInTheDocument();
  await click('Следующая страница');
  await click(/Перевод.*№38/);
  expect(await screen.findByText('Чек №38')).toBeInTheDocument();
  expect(screen.getByText('Урок')).toBeInTheDocument();
  expect(screen.getByText('350,00 BC')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/hide_this|private_token|secret/);
  expect(calls.some((c: Call): boolean => c.path === '/wallet/history?kind=transfer&direction=incoming&cursor=51')).toBe(true);
  for (const action of ['Назад', 'История операций']) {
    await click(action);
    expect(await screen.findByText(/Перевод.*№38/)).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Входящие'})).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', {name: 'Предыдущая страница'})).toBeEnabled();
    if (action === 'Назад') await click(/Перевод.*№38/);
  }
  await click('Оба');
  expect(await screen.findByText(/Перевод.*№51/)).toBeInTheDocument();
  expect(window.location.hash).toBe('#/wallet/history?kind=transfer');
});

it('retries failed searches, drops stale responses and respects an expired session', async (): Promise<void> => {
  let resolve!: (response: Response) => void;
  let retried = false;
  const calls = start('/transfers/new', ({path}: Call): Response | Promise<Response> => {
    if (path === '/recipients?q=a') return new Promise((done): void => {resolve = done;});
    if (path === '/recipients?q=b') {
      if (retried) return Response.json({items: []});
      retried = true;
      return Response.json({code: 'unavailable'}, {status: 503});
    }
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  await enter(/Username или ID/, 'a');
  await click('Найти');
  await waitFor((): void => {expect(calls.some((c: Call): boolean => c.path.endsWith('q=a'))).toBe(true);});
  await enter(/Username или ID/, 'b');
  await click('Найти');
  await click('Повторить');
  await act(async (): Promise<void> => {resolve(Response.json({items: [recipient]}));});
  expect(await screen.findByText('Никого не нашли')).toBeInTheDocument();
  expect(screen.queryByText(/@service_bot/)).toBeNull();
  await enter(/Username или ID/, 'c');
  await click('Найти');
  expect(await screen.findByText(/заново через Telegram/)).toBeInTheDocument();
});

it('does not expose a stale response for a different wallet', async (): Promise<void> => {
  start('/operations/19', (): Response => Response.json({
    kind: 'transfer', operationId: '19', amountMinor: '-25125', afterMinor: '500', feeMinor: '125', createdAt,
    transfer: {...terms, sender: {kind: 'user', id: '2'}, message: 'private_message'},
  }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось получить данные/);
  expect(document.body).not.toHaveTextContent('private_message');
});

it('keeps an unresolved player transfer separate from posted entries and offers the original status check', async (): Promise<void> => {
  const calls = start('/balance', ({path}: Call): Response => {
    if (path === '/transfers/quote') return Response.json(quote);
    if (path.startsWith('/wallet/history')) return Response.json({items: []});
    return Response.json({code: 'unavailable'}, {status: 503});
  });
  await draft();
  await click('Подтвердить перевод');
  await screen.findByText('Результат пока неизвестен');
  expect(screen.getByText('Бот №' + bot.id)).toBeVisible();
  expect(screen.getByText('251,25 BC')).toBeVisible();
  await click('Назад');
  await screen.findByText('Последний подтверждённый баланс');
  expect(window.location.hash).toBe('#/wallet');
  expect(screen.queryByRole('button', {name: 'Перевести BC'})).toBeNull();
  await click('История операций');
  await screen.findByRole('heading', {name: 'История операций'});
  expect(await screen.findByText('Бот №' + bot.id + ' · 250,00 BC')).toBeVisible();
  expect(screen.queryByText('Операций пока нет')).toBeNull();
  await click('Входящие');
  expect(await screen.findByText('Операций пока нет')).toBeVisible();
  expect(screen.queryByText('Проверяем перевод')).toBeNull();
  await click('Исходящие');
  await click('К проверке статуса');
  await screen.findByText('Результат пока неизвестен');
  await click('Проверить статус');
  await waitFor((): void => expect(calls.filter((call: Call): boolean => call.path.startsWith('/requests/'))).toHaveLength(2));
  const posts = calls.filter((call: Call): boolean => call.path === '/transfers');
  expect(posts).toHaveLength(1);
  expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toEqual({userId: '1', requestId: posts[0]!.body.requestId, kind: 'transfer'});
});

it.each(['К балансу', 'История операций'])(
  'labels the previous balance while a personal transfer is unresolved via %s', async (exit: string): Promise<void> => {
    const calls = start('/balance', ({path}: Call): Response => {
      if (path === '/transfers/quote') return Response.json(quote);
      if (path.startsWith('/wallet/history')) return Response.json({items: []});
      return Response.json({code: 'unavailable'}, {status: 503});
    });
    await draft();
    await click('Подтвердить перевод');
    await screen.findByText('Результат пока неизвестен');
    await click(exit);
    if (exit === 'История операций') {
      await screen.findByRole('heading', {name: exit});
      await click('Назад');
    }
    await screen.findByRole('heading', {name: 'Баланс'});
    expect(screen.queryByText('Доступно')).toBeNull();
    expect(screen.getByText('Последний подтверждённый баланс')).toBeVisible();
    expect(screen.getByText('3 280,00 BC')).toBeVisible();
    expect(screen.getByRole('button', {name: /^Разрешения ботам/})).toBeEnabled();
    if (exit === 'История операций') {
      expect(window.location.hash).toBe('#/wallet');
      await click('Назад');
    } else {
      expect(window.location.hash).toBe('#/balance');
      await click('Проверить результат перевода или разрешения');
    }
    await screen.findByText('Результат пока неизвестен');
    expect(calls.filter(({path}: Call): boolean => path === '/transfers')).toHaveLength(1);
  },
);

it('opens the source bot transfer journal when the receipt is unknown', async (): Promise<void> => {
  const sender = {kind: 'bot', id: '17'};
  const ownerQuote = {...quote, sender, initiator: 'owner', message: ''};
  const calls = start('/transfers/new?botId=17', ({path}: Call): Response => {
    if (path === '/owner/bots/17/wallet') return Response.json({
      botId: '17', username: 'owner_bot', availableMinor: quote.availableMinor, lockedMinor: '0', revision: '2',
    });
    if (path === '/transfers/quote') return Response.json(ownerQuote);
    if (path === '/wallet/history?botId=17') return Response.json({items: []});
    return Response.json({code: 'unavailable'}, {status: 503});
  });
  await choose();
  await enter(/Сумма получателю/, '250');
  await click('Рассчитать');
  await click('Подтвердить перевод');
  await screen.findByText('Результат пока неизвестен');
  await click('История операций');
  expect(await screen.findByText('Кошелёк бота №17')).toBeVisible();
  await screen.findByText('Проверяем перевод');
  expect(screen.queryByText('Операций пока нет')).toBeNull();
  expect(window.location.hash).toBe('#/wallet/history?botId=17');
  await click('К проверке статуса');
  await screen.findByText('Результат пока неизвестен');
  await click('Назад');
  await screen.findByRole('heading', {name: 'Кошелёк бота'});
  expect(await screen.findByText('Проверяем перевод')).toBeVisible();
  expect(window.location.hash).toBe('#/owner/bots/17/wallet');
  expect(calls.some((call: Call): boolean => call.path === '/wallet/history')).toBe(false);
  expect(calls.filter((call: Call): boolean => call.path === '/transfers')).toHaveLength(1);
  expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toEqual({userId: '1', requestId: expect.any(String), kind: 'transfer'});
});

it('keeps owner and recipient distinct and submits the largest valid integer amount without rounding', async (): Promise<void> => {
  const max = '9223372036854775807';
  const sender = {kind: 'bot', id: '17'};
  const ownerQuote = {...quote, sender, initiator: 'owner', amountMinor: max, feeMinor: '0',
    availableMinor: max, totalMinor: max, afterMinor: '0', rate: '0', message: ''};
  const calls = start('/transfers/new?botId=17', ({path, body}: Call): Response => {
    if (path === '/owner/bots/17/wallet') return Response.json({
      botId: '17', username: 'owner_bot', availableMinor: max, lockedMinor: '0', revision: '2',
    });
    if (path === '/transfers/quote') return Response.json(ownerQuote);
    if (path === '/transfers') return Response.json({kind: 'transfer', status: 'confirmed', quote: ownerQuote,
      requestId: body.requestId, operationId: '48', createdAt});
    return missing();
  });
  await choose();
  await enter(/Сумма получателю/, '92233720368547758,07');
  await click('Рассчитать');
  await click('Подтвердить перевод');
  expect(await screen.findByText('Перевод выполнен')).toBeInTheDocument();
  expect(calls.find((c: Call): boolean => c.path === '/transfers')?.body).toMatchObject({
    sourceBotId: '17', recipient: bot, amountMinor: max, confirmed: true,
  });
});

it('never changes the source to a personal wallet after an owner lookup fails', async (): Promise<void> => {
  const calls = start('/transfers/new?botId=17', missing);
  expect(await screen.findByRole('alert')).toHaveTextContent('Данные недоступны');
  expect(screen.queryByText('Личный кошелёк')).toBeNull();
  expect(calls.some((c: Call): boolean => c.method === 'POST')).toBe(false);
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Баланс'})).toBeInTheDocument();
});

it('leaves the amount editable on self-transfer and never sends a debit', async (): Promise<void> => {
  const calls = start('/transfers/new', ({path}: Call): Response => {
    if (path === '/transfers/quote') return Response.json({
      ...quote, recipient: user, rate: '', feeMinor: '0', totalMinor: '0', availableMinor: '0',
      afterMinor: '0', message: '', confirmation: undefined, code: 'self_transfer',
    }, {status: 422});
    return missing();
  });
  await enter(/Username или ID/, '@service_bot');
  await click('Найти');
  await click(/@service_bot.*Игрок/);
  await enter(/Сумма получателю/, '250');
  await click('Рассчитать');
  expect(await screen.findByText(/тот же кошелёк/)).toBeInTheDocument();
  expect(screen.queryByText('Подтвердить перевод')).toBeNull();
  await click('Назад');
  expect(await screen.findByDisplayValue('250')).toBeInTheDocument();
  expect(calls.some((c: Call): boolean => c.path === '/transfers')).toBe(false);
});

it('refreshes the bot wallet before another transfer, including load failure and retry', async (): Promise<void> => {
  const sender = {kind: 'bot', id: '17'};
  const ownerQuote = {...quote, sender, initiator: 'owner', amountMinor: '5000', feeMinor: '25',
    availableMinor: '10000', totalMinor: '5025', afterMinor: '4975', message: ''};
  let reads = 0;
  let fail!: (value: Response) => void;
  start('/transfers/new?botId=17', ({path, body}: Call): Response | Promise<Response> => {
    if (path === '/owner/bots/17/wallet') {
      if (++reads === 2) return new Promise((resolve): void => {fail = resolve;});
      return Response.json({botId: '17', username: 'owner_bot', availableMinor: reads === 1 ? '10000' : '4975',
        lockedMinor: '0', revision: String(reads)});
    }
    if (path === '/transfers/quote') return Response.json(ownerQuote);
    if (path === '/transfers') return Response.json({kind: 'transfer', status: 'confirmed', quote: ownerQuote,
      requestId: body.requestId, operationId: '48', createdAt});
    return missing();
  });
  await choose();
  await enter(/Сумма получателю/, '50');
  await click('Рассчитать');
  await click('Подтвердить перевод');
  await screen.findByText('Перевод выполнен');
  expect(screen.getByText('49,75 BC')).toBeVisible();
  await click('Новый перевод');
  expect(screen.queryByText('Доступно 100,00 BC')).toBeNull();
  expect(await screen.findByText('Загружаем данные…')).toBeVisible();
  fail(missing());
  expect(await screen.findByRole('alert')).toHaveTextContent('Данные недоступны');
  expect(screen.queryByText('Личный кошелёк')).toBeNull();
  await click('Повторить');
  expect(await screen.findByText('Доступно 49,75 BC')).toBeVisible();
  expect(reads).toBe(3);
});

it('allows correction after a lost response, missing key and definitive payload rejection', async (): Promise<void> => {
  let writes = 0;
  const calls = start('/balance', ({path}: Call): Response => {
    if (path === '/transfers/quote') return Response.json(quote);
    if (path !== '/transfers') return missing();
    if (++writes === 1) throw Error('lost');
    return Response.json({code: 'payload_too_large'}, {status: 413});
  });
  await draft();
  await click('Подтвердить перевод');
  await click('Повторить перевод');
  await waitFor((): void => expect(writes).toBe(2));
  const posts = calls.filter((c: Call): boolean => c.path === '/transfers');
  expect(posts[0]).toEqual(posts[1]);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('Сократите текст');
  await click('Изменить');
  expect(await screen.findByLabelText(/Сообщение/)).toHaveValue('Урок');
});

it.each([false, true])('keeps revocation available with a lost transfer, admin=%s', async (admin): Promise<void> => {
  const userId = admin ? '4' : user.id;
  const marker = JSON.stringify({userId, requestId: restoredId, kind: 'transfer'});
  sessionStorage.setItem(storageKey, marker);
  const permissions = (admin ? '/admin' : '/me') + '/transfer-permissions';
  const revoke = permissions + (admin ? '/7/revoke' : '/' + bot.id);
  const calls = start('/balance', ({path, body}: Call): Response => {
    if (path === permissions) return Response.json({items: [permission], active: '1', total: '1', transferRate: '0.5', transferEnabled: true});
    if (path === '/admin/economy/audit?scope=permissions&permissionId=7') return Response.json({items: []});
    if (path === revoke) return Response.json({
      kind: admin ? 'permission_admin_revoke' : 'permission_revoke', requestId: body.requestId, status: 'confirmed', createdAt,
      permission: {...permission, status: 'revoked', revision: '3'},
    });
    return missing();
  }, {admin, userId});
  await screen.findByText('Результат пока неизвестен');
  await click('К балансу');
  if (admin) {
    await click('Администрирование');
    fireEvent.click(await screen.findByRole('link', {name: 'Разрешения ботам'}));
  } else await click('Разрешения ботам');
  await click(/@service_bot/);
  await click('Отозвать');
  if (admin) await enter(/Причина/, 'Запрос игрока');
  await click('Подтвердить отзыв');
  expect(await screen.findByText('Разрешение отозвано')).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method !== 'GET')).toMatchObject([{
    path: revoke, method: admin ? 'POST' : 'DELETE', body: {expectedRevision: '2', requestId: expect.not.stringMatching(restoredId)},
  }]);
  expect(sessionStorage.getItem(storageKey)).toBe(marker);
  cleanup();
  const recovered = start('/balance', missing, {admin, userId});
  await screen.findByText('Результат пока неизвестен');
  expect(recovered.some((c: Call): boolean => c.path === '/requests/' + restoredId)).toBe(true);
  expect(recovered.every((c: Call): boolean => c.method === 'GET')).toBe(true);
});

it('restores a lost revocation independently without replaying the unresolved debit', async (): Promise<void> => {
  const marker = JSON.stringify({userId: '1', requestId: restoredId, kind: 'transfer'});
  sessionStorage.setItem(storageKey, marker);
  let revokeId = '';
  const calls = start('/balance', ({path, method, body}: Call): Response => {
    if (path === '/me/transfer-permissions') return Response.json({items: [permission], active: '1', total: '1', transferRate: '0.5', transferEnabled: true});
    if (method === 'DELETE') {
      revokeId = String(body.requestId);
      throw Error('lost');
    }
    if (path === '/payments/requests/' + revokeId) return Response.json({code: 'unavailable'}, {status: 503});
    return missing();
  });
  await screen.findByText('Результат пока неизвестен');
  await click('К балансу');
  await click('Разрешения ботам');
  await click(/@service_bot/);
  await click('Отозвать');
  await click('Подтвердить отзыв');
  await screen.findByText('Результат пока неизвестен');
  expect(calls.filter((c: Call): boolean => c.method !== 'GET')).toHaveLength(1);
  expect(sessionStorage.getItem(storageKey)).toBe(marker);
  cleanup();
  const recovered = start('/balance', ({path}: Call): Response => path === '/payments/requests/' + revokeId
    ? Response.json({requestId: revokeId, status: 'confirmed', kind: 'permission_revoke', createdAt,
      permission: {...permission, status: 'revoked', revision: '3'}}) : missing());
  expect(await screen.findByText('Разрешение отозвано')).toBeVisible();
  expect(recovered.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  expect(sessionStorage.getItem(storageKey)).toBe(marker);
  expect(sessionStorage.length).toBe(1);
});

it('keeps a direct permission link readable on reload with an unresolved transfer', async (): Promise<void> => {
  const marker = JSON.stringify({userId: '1', requestId: restoredId, kind: 'transfer'});
  sessionStorage.setItem(storageKey, marker);
  const calls = start('/wallet/permissions', ({path}: Call): Response => path === '/me/transfer-permissions'
    ? Response.json({items: [permission], active: '1', total: '1', transferRate: '0.5', transferEnabled: true}) : missing());
  await click(/@service_bot/);
  expect(screen.getByRole('button', {name: 'Отозвать'})).toBeEnabled();
  expect(screen.queryByRole('button', {name: 'Изменить лимиты'})).toBeNull();
  expect(calls.every((c: Call): boolean => c.method === 'GET')).toBe(true);
  expect(sessionStorage.getItem(storageKey)).toBe(marker);
});

it.each(['Урок\u0085школы', '\ufeffУрок\ufeff', ''])('uses the server-trimmed message in the quote and transfer: %s', async (message): Promise<void> => {
  const priced = {...quote, message};
  const calls = start('/balance', ({path, body}: Call): Response => {
    if (path === '/transfers/quote') return Response.json(priced);
    if (path === '/transfers') return Response.json({requestId: body.requestId, kind: 'transfer',
      status: 'confirmed', quote: priced, operationId: '23', createdAt});
    return missing();
  });
  await click('Перевести BC');
  await choose();
  await enter(/Сумма получателю/, '250');
  await enter(/Сообщение/, '\u0085\u00a0' + message + '\u3000\u0085');
  await click('Рассчитать');
  await click('Подтвердить перевод');
  expect(await screen.findByText('Перевод выполнен')).toBeVisible();
  expect(calls.filter((c: Call): boolean => c.method === 'POST')).toMatchObject([
    {path: '/transfers/quote', body: {message}}, {path: '/transfers', body: {message}},
  ]);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

it('uses the saved status for pause, resume and stale state without a second grant', async (): Promise<void> => {
  let actual = permission;
  let finish: (() => void) | undefined;
  const calls = start('/wallet/permissions', async ({method, body}: Call): Promise<Response> => {
    if (method === 'GET') return Response.json({items: [actual], active: actual.status === 'active' ? '1' : '0',
      total: '1', transferRate: '0.5', transferEnabled: true});
    if (body.expectedRevision === '2') await new Promise<void>((resolve) => { finish = resolve; });
    const stale = body.expectedRevision === '4';
    actual = {...permission, status: body.action === 'pause' ? 'paused' : 'active',
      revision: String(Number(body.expectedRevision) + 1)};
    return Response.json({kind: 'permission_' + String(body.action), requestId: body.requestId, createdAt, permission: actual,
      status: stale ? 'rejected' : 'confirmed', ...(stale ? {code: 'stale'} : {})}, {status: stale ? 409 : 200});
  });
  await click(/@service_bot/);
  const control = screen.getByRole('checkbox', {name: automatic});
  fireEvent.click(control);
  await waitFor((): void => expect(control).toBeDisabled());
  expect(control).toBeChecked();
  expect(screen.queryByText('Приостановлено')).toBeNull();
  await act(async (): Promise<void> => { finish?.(); });
  expect(await screen.findByText('Приостановлено')).toBeVisible();
  expect(screen.getByLabelText(automatic)).not.toBeChecked();
  expect(screen.getByRole('button', {name: 'Отозвать'})).toBeEnabled();
  expect(screen.queryByText('Выдать заново')).toBeNull();
  await click('Изменить лимиты');
  await enter(/Общий бюджет/, '300');
  expect(screen.getByRole('button', {name: 'Продолжить'})).toBeDisabled();
  await click('Назад');
  fireEvent.click(screen.getByLabelText(automatic));
  expect(await screen.findByText('Действует')).toBeVisible();
  expect(screen.getByLabelText(automatic)).toBeChecked();
  expect(screen.getByText('698,50 BC')).toBeVisible();
  fireEvent.click(screen.getByLabelText(automatic));
  expect(await screen.findByText(/Разрешение изменилось/)).toBeVisible();
  expect(screen.getByLabelText(automatic)).not.toBeChecked();
  expect(calls.filter(({method}) => method === 'PUT').map(({body}) => body)).toEqual([
    {requestId: expect.any(String), action: 'pause', expectedRevision: '2'},
    {requestId: expect.any(String), action: 'resume', expectedRevision: '3'},
    {requestId: expect.any(String), action: 'pause', expectedRevision: '4'},
  ]);
});

it('restores a lost pause for its bot while preserving the original debit and blocking resume', async (): Promise<void> => {
  const marker = JSON.stringify({userId: '1', requestId: restoredId, kind: 'transfer'});
  sessionStorage.setItem(storageKey, marker);
  let hold = '';
  const calls = start('/wallet/permissions', ({path, method, body}: Call): Response => {
    if (path === '/me/transfer-permissions') return Response.json({items: [permission], active: '1',
      total: '1', transferRate: '0.5', transferEnabled: true});
    if (method === 'PUT') {
      hold = String(body.requestId);
      throw Error('lost');
    }
    return Response.json({code: 'unavailable'}, {status: 503});
  });
  await click(/@service_bot/);
  fireEvent.click(screen.getByLabelText(automatic));
  await screen.findByText('Результат пока неизвестен');
  expect(screen.queryByText('Списания приостановлены')).toBeNull();
  expect(calls.filter(({method}) => method === 'PUT')).toHaveLength(1);
  expect(sessionStorage.getItem(storageKey)).toBe(marker);
  expect(sessionStorage.length).toBe(2);
  cleanup();
  const paused = {...permission, status: 'paused', revision: '3'};
  let target = '4';
  const restored = start('/balance', ({path}: Call): Response => {
    if (path === '/me/transfer-permissions') return Response.json({items: [paused], active: '0',
      total: '1', transferRate: '0.5', transferEnabled: true});
    if (path === '/payments/requests/' + hold) return Response.json({requestId: hold, createdAt, kind: 'permission_pause',
      status: 'confirmed', permission: {...paused, botId: target}});
    return missing();
  });
  await screen.findByText('Результат пока неизвестен');
  expect(sessionStorage.length).toBe(2);
  target = bot.id;
  await click(/Проверить изменение разрешения/);
  expect(await screen.findByText('Списания приостановлены')).toBeVisible();
  expect(sessionStorage.getItem(storageKey)).toBe(marker);
  expect(sessionStorage.length).toBe(1);
  await click('К разрешениям');
  await click(/@service_bot/);
  expect(screen.getByLabelText(automatic)).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Отозвать'})).toBeEnabled();
  expect(restored.every(({method}) => method === 'GET')).toBe(true);
});

it('drops an unresolved resume when the Telegram account changes', async (): Promise<void> => {
  sessionStorage.setItem(storageKey, JSON.stringify({userId: '1', botId: bot.id, requestId: restoredId, kind: 'permission_resume'}));
  const calls = start('/balance', missing, {userId: '2'});
  await screen.findByText('Разрешения ботам');
  expect(calls.some(({path}) => path.includes(restoredId))).toBe(false);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});
