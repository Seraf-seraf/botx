import {StrictMode} from 'react';
import {render, screen, fireEvent, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, it, expect, vi} from 'vitest';
import {App} from './App';
import {createAppDataSource} from '../shared/data/createAppDataSource';
const scrollTo = HTMLElement.prototype.scrollTo;
beforeEach((): void => {
  HTMLElement.prototype.scrollTo = vi.fn();
});
afterEach((): void => {
  HTMLElement.prototype.scrollTo = scrollTo;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  sessionStorage.clear();
  window.location.hash = '';
});
it('honours an explicitly supplied source even when the default is the server', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  window.location.hash = '#/balance';
  render(<App source={createAppDataSource()} />);
  expect(await screen.findByText(/3\s280 BC/)).toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not fall back to demo or repeat Telegram login under StrictMode', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'start_param=pay_3&hash=signed'}});
  const fetch = vi.fn(async (): Promise<Response> => Response.json({code: 'replay'}, {status: 409}));
  vi.stubGlobal('fetch', fetch);
  localStorage.setItem('balance', '12345');
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  expect(await screen.findByText(/откройте.*Telegram/i)).toBeInTheDocument();
  fireEvent(window, new Event('online'));
  fireEvent(window, new Event('focus'));
  fireEvent(window, new Event('pageshow'));
  fireEvent(document, new Event('visibilitychange'));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(window.location.hash).toBe('');
  expect(screen.queryByText(/12345/)).toBeNull();
});

it('retries the session check when the app regains network access', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  let walletReads = 0;
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram'))
      return Response.json({accessToken: 'token', user: {id: '1', roles: ['player']}});
    if (path.endsWith('/wallet') && ++walletReads === 1) throw new TypeError('offline');
    return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, grantId: '13', ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);
  expect(await screen.findByText('Баланс не обновлён.')).toBeInTheDocument();
  fireEvent(window, new Event('online'));
  expect(await screen.findByText(/123,00 BC/)).toBeInTheDocument();
  expect(screen.queryByText(/Стартовое начисление|№13|Заблокировано/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'История операций'})).toBeInTheDocument();
  expect(walletReads).toBe(2);
});

it('offers a manual reconnect after temporary session startup failure', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'tdesktop', initData: 'signed'}});
  let logins = 0;
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) {
      logins++;
      if (logins === 1) return Response.json({code: 'unavailable'}, {status: 503});
      return Response.json({accessToken: 'token', user: {id: '1', roles: ['player']}});
    }
    return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);

  expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось войти/i);
  expect(screen.getByRole('button', {name: 'Повторить'})).toBeInTheDocument();
  expect(logins).toBe(1);
  fireEvent.click(screen.getByRole('button', {name: 'Повторить'}));
  expect(await screen.findByText(/123,00 BC/)).toBeInTheDocument();
  expect(logins).toBe(2);
});

it('renews the session when Telegram Desktop becomes visible after a long idle', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'tdesktop', initData: 'signed'}});
  const clock = vi.spyOn(Date, 'now');
  const now = Date.now();
  const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  const user = {id: '1', roles: ['player']};
  let hidden = false;
  let refreshes = 0;
  const walletReads: string[] = [];
  Object.defineProperty(document, 'hidden', {configurable: true, get: () => hidden});
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({
      accessToken: 'access-1', tokenType: 'Bearer', refreshToken: 'refresh-1', user,
      expiresAt: new Date(now + 120_000).toISOString(),
      refreshExpiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    });
    if (path.endsWith('/refresh')) {
      refreshes++;
      expect(JSON.parse(String(options.body))).toEqual({refreshToken: 'refresh-1'});
      return Response.json({
        accessToken: 'access-2', tokenType: 'Bearer', refreshToken: 'refresh-2', user,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      });
    }
    if (path.endsWith('/wallet')) {
      walletReads.push((options.headers as Record<string, string>).Authorization ?? '');
      return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
    }
    throw new Error('Unexpected request: ' + path);
  });
  try {
    window.location.hash = '#/balance';
    render(<App />);
    expect(await screen.findByText(/123,00 BC/)).toBeInTheDocument();
    expect(refreshes).toBe(0);

    clock.mockReturnValue(now + 120_000);
    hidden = true;
    fireEvent(document, new Event('visibilitychange'));
    hidden = false;
    fireEvent(document, new Event('visibilitychange'));

    await vi.waitFor(() => expect(refreshes).toBe(1));
    expect(await screen.findByText(/123,00 BC/)).toBeInTheDocument();
    expect(walletReads).toContain('Bearer access-2');
    expect(screen.queryByText(/Откройте приложение заново через Telegram/)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  } finally {
    clock.mockRestore();
    if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
    else Reflect.deleteProperty(document, 'hidden');
  }
});

it('deduplicates automatic login retries on online, focus, visibility, pageshow, and Telegram activation', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  let logins = 0;
  let finishLogin!: (response: Response) => void;
  const secondLogin = new Promise<Response>((resolve) => { finishLogin = resolve; });
  const handlers = new Map<string, Set<() => void>>();
  const app = {
    platform: 'tdesktop',
    initData: 'signed',
    onEvent(event: string, handler: () => void): void {
      const eventHandlers = handlers.get(event) ?? new Set<() => void>();
      eventHandlers.add(handler);
      handlers.set(event, eventHandlers);
    },
    offEvent(event: string, handler: () => void): void { handlers.get(event)?.delete(handler); },
  };
  vi.stubGlobal('Telegram', {WebApp: app});
  const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', {configurable: true, get: () => false});
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) {
      logins++;
      if (logins === 1) return Response.json({code: 'unavailable'}, {status: 503});
      return secondLogin;
    }
    return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
  });
  try {
    window.location.hash = '#/balance';
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось войти/i);

    fireEvent(window, new Event('online'));
    await vi.waitFor(() => expect(logins).toBe(2));
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('pageshow'));
    fireEvent(document, new Event('visibilitychange'));
    for (const handler of handlers.get('activated') ?? []) handler();
    expect(logins).toBe(2);

    finishLogin(Response.json({accessToken: 'token', user: {id: '1', roles: ['player']}}));
    expect(await screen.findByText(/123,00 BC/)).toBeInTheDocument();
    expect(logins).toBe(2);
  } finally {
    if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
    else Reflect.deleteProperty(document, 'hidden');
  }
});

it('shows a restored admin receipt before allowing another command', async () => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  sessionStorage.setItem('botx.pending.1', 'key');
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram'))
      return Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}});
    if (path.endsWith('/requests/key'))
      return Response.json({
        requestId: 'key',
        kind: 'issuance',
        operationId: '34',
        status: 'confirmed',
        amountMinor: '500',
      });
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, grantId: '10', ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);
  expect(await screen.findByText(/Восстановлен результат.*34/)).toBeInTheDocument();
});

it('keeps the four primary sections in the tab bar and hides it inside administration', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path === '/api/v1/auth/telegram') return Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}});
    if (path.includes('/markets')) return Response.json({items: []});
    if (path.includes('/portfolio')) return Response.json({
      items: [], valueMinor: '0', costMinor: '0', unrealizedMinor: '0', realizedMinor: '0', availableMinor: '12300',
    });
    return Response.json({availableMinor: '12300', lockedMinor: '1205', granted: true, ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);
  expect(await screen.findByText('Заблокировано 12,05 BC')).toBeVisible();
  const nav = {name: 'Разделы BOTX'};
  const tabs = within(await screen.findByRole('navigation', nav));
  expect(tabs.getAllByRole('link').map((link: HTMLElement): string | null => link.textContent))
    .toEqual(['Биржа', 'Портфель', 'Баланс', 'Профиль']);
  expect(tabs.getByRole('link', {name: 'Баланс'})).toHaveAttribute('aria-current', 'page');
  for (const [label, path] of [['Биржа', 'markets'], ['Портфель', 'portfolio'], ['Профиль', 'profile']] as const) {
    fireEvent.click(within(screen.getByRole('navigation', nav)).getByRole('link', {name: label}));
    await screen.findByRole('heading', {name: label});
    expect(window.location.hash).toBe('#/' + path);
    expect(within(screen.getByRole('navigation', nav)).getByRole('link', {name: label})).toHaveAttribute('aria-current', 'page');
  }
  fireEvent.click(screen.getByText('Администрирование'));
  await screen.findByText('Экономика и резерв');
  expect(screen.queryByRole('navigation', nav)).toBeNull();
});

it('uses the Telegram viewport and safe area on the balance and economy screens', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {
    platform: 'web', initData: 'signed', viewportStableHeight: 610,
    safeAreaInset: {top: 20, left: 18}, contentSafeAreaInset: {top: 12},
  }});
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path === '/api/v1/auth/telegram') return Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}});
    return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);
  await screen.findByRole('heading', {name: 'Баланс'});
  const expectViewport = (): void => {
    const shell = screen.getByRole('main').closest<HTMLElement>('[data-app-shell]');
    expect(shell?.style.getPropertyValue('--botx-viewport')).toBe('610px');
    expect(shell?.style.getPropertyValue('--botx-telegram-top')).toBe('32px');
    expect(shell?.style.getPropertyValue('--botx-telegram-left')).toBe('18px');
  };
  expectViewport();
  fireEvent.click(screen.getByText('Администрирование'));
  await screen.findByText('Экономика и резерв');
  expectViewport();
  expect(screen.getAllByRole('button', {name: 'Назад'})).toHaveLength(1);
});

it.each(['/profile', '/balance'])('returns to %s after visiting the moderation queue from administration',
  async (origin: string): Promise<void> => {
    vi.stubEnv('VITE_DATA_SOURCE', 'server');
    vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
    vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
      if (path === '/api/v1/auth/telegram') return Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}});
      if (path === '/api/v1/admin/publications') return Response.json({items: []});
      return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
    });
    window.location.hash = '#' + origin;
    render(<App />);
    fireEvent.click(await screen.findByText('Администрирование'));
    fireEvent.click(await screen.findByRole('link', {name: 'Модерация публикаций'}));
    await screen.findByText('Публикаций на проверке нет.');
    fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
    await screen.findByRole('link', {name: 'Модерация публикаций'});
    fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
    expect(await screen.findByRole('heading', {name: origin === '/profile' ? 'Профиль' : 'Баланс'})).toBeVisible();
    expect(window.location.hash).toBe('#' + origin);
  });

it('opens real owner listings from balance and preserves wallet and admin navigation', async () => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path === '/api/v1/auth/telegram')
      return Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}});
    if (path === '/api/v1/owner/bots') return Response.json({items: []});
    if (path === '/api/v1/owner/listings') return Response.json({items: []});
    return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);
  expect(await screen.findByText(/123,00 BC/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Мои боты'}));
  expect(await screen.findByText('Добавь своего бота')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByText('Администрирование')).toBeInTheDocument();
  expect(screen.getByText('Выйти')).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

it('opens a settings category from its URL and exposes all administrator destinations', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => path.endsWith('/auth/telegram')
    ? Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}})
    : path.includes('/admin/listings') ? Response.json({items: []})
    : Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true}));
  window.location.hash = '#/admin?group=management';
  render(<App />);
  const tabs = within(await screen.findByRole('group', {name: 'Разделы настроек'}));
  expect(tabs.getByRole('button', {name: 'Управление'})).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getAllByRole('link')).toHaveLength(10);
  expect(screen.queryByRole('link', {name: 'Комиссии'})).toBeNull();
  fireEvent.click(screen.getByRole('link', {name: 'Листинг'}));
  await screen.findByRole('heading', {name: 'Листинг'});
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  const returned = within(await screen.findByRole('group', {name: 'Разделы настроек'}));
  await waitFor(() => expect(returned.getByRole('button', {name: 'Управление'})).toHaveAttribute('aria-pressed', 'true'));
  expect(window.location.hash).toBe('#/admin?group=management');
  fireEvent.click(returned.getByRole('button', {name: 'Экономика'}));
  expect(await screen.findByRole('link', {name: 'Комиссии'})).toHaveAttribute('href', '#/admin/fees');
  expect(screen.getByRole('link', {name: 'Дивиденды'})).toHaveAttribute('href', '#/admin/settings/dividends');
  expect(screen.getAllByRole('link')).toHaveLength(6);
  expect(window.location.hash).toBe('#/admin?group=economy');
  fireEvent.click(returned.getByRole('button', {name: 'Все'}));
  await screen.findByRole('link', {name: 'Рынки'});
  expect(window.location.hash).toBe('#/admin');
  const destinations = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
  expect(new Set(destinations).size).toBe(16);
  expect(screen.getByRole('button', {name: 'Выйти'})).toBeEnabled();
});
