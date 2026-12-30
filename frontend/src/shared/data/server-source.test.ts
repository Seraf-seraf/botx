import {afterEach, expect, it, vi} from 'vitest';
import {ServerSource} from './server-source';
import {bc} from './economy-client';

afterEach((): void => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it.each([401, 403])('clears a rejected command after HTTP %i before reopening the same account', async (status: number): Promise<void> => {
  const user = {id: '2', roles: ['player', 'admin']};
  let submissions = 0;
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({accessToken: 'secret', user});
    if (path.endsWith('/settings')) {
      if (++submissions === 1) return Response.json({code: 'denied'}, {status});
      const {requestId} = JSON.parse(String(options.body));
      return Response.json({requestId, status: 'confirmed', kind: 'settings'});
    }
    if (path.includes('/requests/')) return Response.json({code: 'not_found'}, {status: 404});
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: true});
  });
  const first = new ServerSource('signed');
  await first.start();
  await expect(first.command('/admin/economy/settings', {}, 'PATCH')).rejects.toMatchObject({status});
  expect(first.snapshot().expired).toBe(true);
  const second = new ServerSource('new signature');
  await second.start();
  expect(second.snapshot().pending).toBe(false);
  await expect(second.command('/admin/economy/settings', {}, 'PATCH')).resolves.toMatchObject({status: 'confirmed'});
  expect(submissions).toBe(2);
});

it('keeps an uncertain command for reconciliation when a late response arrives after logout', async (): Promise<void> => {
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => { markSent = resolve; });
  let respond!: (response: Response) => void;
  const reply = new Promise<Response>((resolve) => { respond = resolve; });
  const user = {id: '2', roles: ['player', 'admin']};
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({accessToken: 'secret', user});
    if (path.endsWith('/session')) return new Response(null, {status: 204});
    if (path.endsWith('/settings')) { markSent(); return reply; }
    if (path.includes('/requests/'))
      return Response.json({requestId: path.split('/').pop(), status: 'confirmed', kind: 'settings'});
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: true});
  });
  const first = new ServerSource('signed');
  await first.start();
  const pending = first.command('/admin/economy/settings', {}, 'PATCH');
  await sent;
  await first.logout();
  respond(Response.json({status: 'confirmed'}));
  await expect(pending).rejects.toMatchObject({code: 'expired'});
  const second = new ServerSource('new signature');
  await second.start();
  expect(second.snapshot().recovered?.kind).toBe('settings');
  expect(second.snapshot().pending).toBe(false);
});

it('keeps only the unresolved integration command after a direct refusal closes the session', async (): Promise<void> => {
  const user = {id: '2', roles: ['player']};
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({accessToken: 'secret', user});
    if (path.endsWith('/wallet')) return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: true});
    if (path.endsWith('/7/keys')) throw Error('lost response');
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  const first = new ServerSource('signed');
  await first.start();
  await expect(first.integrations.issue('7', [])).rejects.toThrow();
  await expect(first.integrations.issue('8', [])).rejects.toMatchObject({status: 401});
  expect(first.snapshot().expired).toBe(true);

  const second = new ServerSource('new signature');
  await second.start();
  expect(second.integrations.references).toMatchObject([{botId: '7', kind: 'key_issue'}]);
});

it('keeps exact BC and recovers a committed grant after a lost response', async (): Promise<void> => {
  expect(bc('9007199254740993').replace(/\s/g, '')).toBe('90071992547409,93BC');
  const paths: string[] = [];
  let committed = false;
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    paths.push(path);
    if (path.endsWith('/telegram'))
      return Response.json({accessToken: 'secret', user: {id: '2', roles: ['player']}});
    if (path.endsWith('/initial-grant')) {
      committed = true;
      throw Error('offline');
    }
    if (path.includes('/requests/'))
      return Response.json({requestId: path.split('/').pop(), status: 'confirmed', kind: 'grant'});
    expect(options.headers).toMatchObject({Authorization: 'Bearer secret'});
    return Response.json({
      availableMinor: committed ? '5000000' : '0',
      lockedMinor: '0',
      granted: committed,
      ready: true,
    });
  });
  const source = new ServerSource('signed');
  await Promise.all([source.start(), source.start()]);
  expect(paths.filter((p) => p.endsWith('/telegram'))).toHaveLength(1);
  expect(paths.filter((p) => p.endsWith('/initial-grant'))).toHaveLength(1);
  expect(paths.some((p) => p.includes('/requests/'))).toBe(true);
  expect(source.snapshot().wallet?.availableMinor).toBe('5000000');
  expect(JSON.stringify(sessionStorage)).not.toContain('secret');
});

it.each(['network', 'unavailable'] as const)('allows retry after a transient Telegram login %s failure', async (failure) => {
  let logins = 0;
  const user = {id: '2', roles: ['player']};
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) {
      logins++;
      if (logins === 1) {
        if (failure === 'network') throw new TypeError('Failed to fetch');
        return Response.json({code: 'unavailable'}, {status: 503});
      }
      return Response.json({accessToken: 'access', user});
    }
    return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
  });
  const source = new ServerSource('signed');

  await source.start();
  expect(source.snapshot()).toMatchObject({error: 'Не удалось войти. Проверьте соединение и повторите попытку.'});
  expect(source.snapshot().expired).toBeUndefined();
  expect(source.snapshot().user).toBeUndefined();
  await source.start();
  expect(logins).toBe(1);

  await source.retryStart();
  expect(logins).toBe(2);
  expect(source.snapshot().user).toEqual(user);
  expect(source.snapshot().wallet?.availableMinor).toBe('12300');
  expect(source.snapshot().expired).toBeUndefined();
  expect(sessionStorage.length).toBe(0);
});

it.each([401, 409])('keeps a rejected Telegram login terminal after HTTP %i', async (status) => {
  vi.stubGlobal('fetch', async (): Promise<Response> => Response.json({code: status === 409 ? 'replay' : 'unauthorized'}, {status}));
  const source = new ServerSource('signed');

  await source.start();
  expect(source.snapshot().expired).toBe(true);
  await source.retryStart();
  expect(source.snapshot().expired).toBe(true);
});

it('keeps an authenticated session after a temporary refresh outage and resumes reads when it recovers', async () => {
  const clock = vi.spyOn(Date, 'now');
  const now = Date.now();
  const user = {id: '2', roles: ['player']};
  let refreshes = 0;
  let walletReads = 0;
  const initial = {
    accessToken: 'access-1', tokenType: 'Bearer', refreshToken: 'refresh-1', user,
    expiresAt: new Date(now + 120_000).toISOString(),
    refreshExpiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
  };
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(initial);
    if (path.endsWith('/refresh')) {
      refreshes++;
      expect(JSON.parse(String(options.body))).toEqual({refreshToken: 'refresh-1'});
      if (refreshes === 1) throw new TypeError('Failed to fetch');
      return Response.json({...initial, accessToken: 'access-2', refreshToken: 'refresh-2',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()});
    }
    if (path.endsWith('/wallet')) {
      walletReads++;
      expect((options.headers as Record<string, string>).Authorization).toBe('Bearer access-2');
      return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
    }
    throw new Error('Unexpected request: ' + path);
  });
  try {
    const source = new ServerSource('signed');
    await source.start();
    expect(source.snapshot().user).toEqual(user);
    expect(walletReads).toBe(1);

    clock.mockReturnValue(now + 120_000);
    await source.refresh();
    expect(source.snapshot()).toMatchObject({user, error: 'Баланс не обновлён.'});
    expect(source.snapshot().expired).toBeUndefined();
    expect(refreshes).toBe(1);
    expect(walletReads).toBe(1);

    await source.refresh();
    expect(source.snapshot()).toMatchObject({user, wallet: {availableMinor: '12300'}, error: ''});
    expect(source.snapshot().expired).toBeUndefined();
    expect(refreshes).toBe(2);
    expect(walletReads).toBe(2);
    expect(sessionStorage.length).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

it('expires the session when the server rejects an expired refresh token', async () => {
  const clock = vi.spyOn(Date, 'now');
  const now = Date.now();
  const session = {
    accessToken: 'access-1', tokenType: 'Bearer', refreshToken: 'refresh-1',
    user: {id: '2', roles: ['player']},
    expiresAt: new Date(now + 120_000).toISOString(),
    refreshExpiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
  };
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(session);
    if (path.endsWith('/refresh')) return Response.json({code: 'unauthorized'}, {status: 401});
    if (path.endsWith('/wallet')) return Response.json({availableMinor: '12300', lockedMinor: '0', granted: true, ready: true});
    throw new Error('Unexpected request: ' + path);
  });
  try {
    const source = new ServerSource('signed');
    await source.start();
    clock.mockReturnValue(now + 120_000);

    await source.refresh();

    expect(source.snapshot().expired).toBe(true);
    expect(source.snapshot().user).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('updates the visible role after refresh and only then reopens role gated clients', async (): Promise<void> => {
  let walletReads = 0;
  const initialUser = {id: '2', roles: ['player'], username: 'test'};
  const updatedUser = {id: '2', roles: ['admin', 'player'], username: 'test'};
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({
      accessToken: 'access-1', tokenType: 'Bearer', expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      refreshToken: 'refresh-1', refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), user: initialUser,
    });
    if (path.endsWith('/refresh')) return Response.json({
      accessToken: 'access-2', tokenType: 'Bearer', expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      refreshToken: 'refresh-2', refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), user: updatedUser,
    });
    if (path.endsWith('/wallet') && ++walletReads === 2) {
      expect((options.headers as Record<string, string>).Authorization).toBe('Bearer access-1');
      return Response.json({code: 'unauthorized'}, {status: 401});
    }
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: true});
  });
  const source = new ServerSource('signed');
  await source.start();
  expect(source.snapshot().user?.roles).toEqual(['player']);
  await source.refresh();
  expect(source.snapshot().user?.roles).toEqual(['admin', 'player']);
  expect(walletReads).toBe(3);
});

it('preserves one-time integration replies and clears both pending references across a role refresh', async (): Promise<void> => {
  const player = {id: '2', roles: ['player'], username: 'test'};
  const admin = {id: '2', roles: ['admin', 'player'], username: 'test'};
  const commandCalls: {path: string; token: string; requestId: string}[] = [];
  let refreshes = 0;
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({
      accessToken: 'access-1', tokenType: 'Bearer', expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      refreshToken: 'refresh-1', refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), user: player,
    });
    if (path.endsWith('/refresh')) {
      refreshes++;
      return Response.json({
        accessToken: 'access-2', tokenType: 'Bearer', expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        refreshToken: 'refresh-2', refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), user: admin,
      });
    }
    if (path.endsWith('/wallet')) return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: true});
    if (path.endsWith('/owner/bots/7/keys') || path.endsWith('/me/agent-connections')) {
      const token = (options.headers as Record<string, string>).Authorization ?? '';
      const body = JSON.parse(String(options.body)) as {requestId: string};
      commandCalls.push({path, token, requestId: body.requestId});
      if (token === 'Bearer access-1') return Response.json({code: 'unauthorized'}, {status: 401});
      if (path.endsWith('/keys')) return Response.json({
        requestId: body.requestId, kind: 'key_issue', status: 'confirmed', key: 'one-time-key',
        connection: {id: '9', ownerId: '2', revision: '1', audience: 'http', botId: '7', mask: 'bxk.••••ABC123', scopes: []},
      });
      return Response.json({
        requestId: body.requestId, kind: 'agent_consent', status: 'confirmed',
        redirectUri: 'https://client.example/oauth/complete?code=one-time-code',
        connection: {id: '10', ownerId: '2', revision: '1', audience: 'admin', clientId: 'client'},
      });
    }
    throw new Error('Unexpected request: ' + path);
  });
  const source = new ServerSource('signed');
  await source.start();
  const [issued, consented] = await Promise.all([
    source.integrations.issue('7', []),
    source.integrations.consent('authorization-handle', {
      clientId: 'client', audience: 'admin', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirectUri: 'https://client.example/oauth/complete',
    }),
  ]);
  expect(source.snapshot().user?.roles).toEqual(['admin', 'player']);
  expect(issued).toMatchObject({key: 'one-time-key', kind: 'key_issue'});
  expect(consented.redirectUri).toBe('https://client.example/oauth/complete?code=one-time-code');
  expect(commandCalls).toHaveLength(4);
  expect(commandCalls.filter(({token}) => token === 'Bearer access-1')).toHaveLength(2);
  expect(commandCalls.filter(({token}) => token === 'Bearer access-2')).toHaveLength(2);
  expect(new Set(commandCalls.map(({requestId}) => requestId)).size).toBe(2);
  for (const path of ['/owner/bots/7/keys', '/me/agent-connections']) {
    const calls = commandCalls.filter((item) => item.path.endsWith(path));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.requestId).toBe(calls[1]?.requestId);
  }
  expect(refreshes).toBe(1);
  expect(source.integrations.references).toEqual([]);
  expect(sessionStorage.length).toBe(0);
});

it('blocks another command after an uncertain result and recovers after reopening', async () => {
  const user = {id: '2', roles: ['player', 'admin']};
  let sent = 0,
    requestId = '',
    known = false;
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json({accessToken: 'secret', user});
    if (path.endsWith('/issuance')) {
      sent++;
      requestId = JSON.parse(String(options.body)).requestId;
      throw Error('offline');
    }
    if (path.includes('/requests/'))
      return known
        ? Response.json({status: 'confirmed', requestId, kind: 'issuance', operationId: '34'})
        : Response.json({code: 'unavailable'}, {status: 503});
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: false});
  });
  const source = new ServerSource('signed');
  await source.start();
  await expect(
    source.command('/admin/economy/issuance', {amountMinor: '500', reason: 'private'}),
  ).rejects.toThrow();
  expect(source.snapshot().pending).toBe(true);
  await expect(source.command('/admin/economy/issuance', {})).rejects.toThrow();
  expect(JSON.stringify(sessionStorage)).not.toContain('private');
  known = true;
  const second = new ServerSource('new signature');
  await second.start();
  expect(second.snapshot().recovered?.operationId).toBe('34');
  expect(second.snapshot().pending).toBe(false);
  expect(sent).toBe(1);
  expect(sessionStorage.length).toBe(0);
});

it('retries with the same key on a not yet visible result and clears the session on logout', async () => {
  const keys: string[] = [];
  let logins = 0;
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) {
      logins++;
      return Response.json({accessToken: 'secret', user: {id: '3', roles: ['player']}});
    }
    if (path.endsWith('/session')) return new Response(null, {status: 204});
    if (path.endsWith('/initial-grant')) {
      const {requestId} = JSON.parse(String(options.body));
      keys.push(requestId);
      if (keys.length === 1) throw Error('lost');
      return Response.json({requestId, status: 'confirmed', kind: 'grant'});
    }
    if (path.includes('/requests/')) return Response.json({code: 'not_found'}, {status: 404});
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: keys.length > 1, ready: true});
  });
  const source = new ServerSource('signed');
  await source.start();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  await source.logout();
  await source.retryStart();
  expect(logins).toBe(1);
  expect(source.snapshot().user).toBeUndefined();
  expect(source.snapshot().wallet).toBeUndefined();
});

it.each(['before', 'after'])('discards an unsent or refused command on logout %s the first attempt', async (step) => {
  const user = {id: '2', roles: ['player', 'admin']};
  let ready!: () => void;
  let finish!: (response: Response) => void;
  const refreshing = new Promise<void>((resolve) => { ready = resolve; });
  const reply = new Promise<Response>((resolve) => { finish = resolve; });
  const clock = vi.spyOn(Date, 'now');
  const now = Date.now();
  const accessMs = 15 * 60 * 1000;
  const session = {
    user, tokenType: 'Bearer', accessToken: 'access', refreshToken: 'refresh',
    expiresAt: new Date(now + accessMs).toISOString(),
    refreshExpiresAt: new Date(now + 4 * accessMs).toISOString(),
  };
  let commands = 0;
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(session);
    if (path.endsWith('/wallet')) return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, ready: true});
    if (path.endsWith('/refresh')) { ready(); return reply; }
    if (path.endsWith('/session')) return new Response(null, {status: 204});
    if (path.endsWith('/settings')) {
      commands++;
      return Response.json({code: 'unauthorized'}, {status: 401});
    }
    return Response.json({code: 'not_found'}, {status: 404});
  });
  try {
    const source = new ServerSource('signed');
    await source.start();
    if (step === 'before') clock.mockReturnValue(now + accessMs);
    const command = source.command('/admin/economy/settings', {}, 'PATCH');
    await refreshing;
    const logout = source.logout();
    finish(Response.json({...session, accessToken: 'second', refreshToken: 'rotated'}));
    await expect(command).rejects.toMatchObject({status: 401});
    await logout;
    expect(commands).toBe(step === 'before' ? 0 : 1);
    expect(sessionStorage.getItem('botx.pending.2')).toBeNull();
    clock.mockReturnValue(now);
    const next = new ServerSource('new signature');
    await next.start();
    expect(next.snapshot().pending).toBe(false);
  } finally {
    clock.mockRestore();
  }
});
