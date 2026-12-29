import {afterEach, expect, it, vi} from 'vitest';
import {ApiError, EconomyClient} from './economy-client';

const user = {id: '7', roles: ['player'], username: 'test'};
const future = (): string => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const pair = (accessToken = 'access-1', refreshToken = 'refresh-1') => ({
  accessToken, tokenType: 'Bearer', refreshToken, expiresAt: future(), refreshExpiresAt: future(), user,
});

afterEach((): void => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('refreshes one expired bearer for concurrent protected requests and preserves command bodies', async () => {
  const calls: {path: string; options: RequestInit}[] = [];
  let releaseRefresh!: (response: Response) => void;
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {markRefreshStarted = resolve;});
  const refreshResponse = new Promise<Response>((resolve) => {releaseRefresh = resolve;});
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    calls.push({path, options});
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) {markRefreshStarted(); return refreshResponse;}
    const body = String(options.body);
    if (options.headers && (options.headers as Record<string, string>).Authorization === 'Bearer access-1') {
      expect(body).toMatch(/requestId/);
      return Response.json({code: 'unauthorized'}, {status: 401});
    }
    expect((options.headers as Record<string, string>).Authorization).toBe('Bearer access-2');
    return Response.json({ok: true, body});
  });
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  const firstBody = {requestId: 'request-a', amount: '100'};
  const secondBody = {requestId: 'request-b', amount: '200'};
  const first = client.request('/trades', 'POST', firstBody);
  const second = client.request('/transfers', 'POST', secondBody);
  await refreshStarted;
  expect(calls.filter(({path}) => path.endsWith('/refresh'))).toHaveLength(1);
  releaseRefresh(Response.json(pair('access-2', 'refresh-2')));
  await expect(first).resolves.toMatchObject({ok: true, body: JSON.stringify(firstBody)});
  await expect(second).resolves.toMatchObject({ok: true, body: JSON.stringify(secondBody)});
  const refresh = calls.find(({path}) => path.endsWith('/refresh'))!;
  expect(refresh.options.body).toBe(JSON.stringify({refreshToken: 'refresh-1'}));
  expect(refresh.options.headers).not.toHaveProperty('Authorization');
  expect(calls.filter(({path}) => path.endsWith('/trades'))).toHaveLength(2);
  expect(calls.filter(({path}) => path.endsWith('/transfers'))).toHaveLength(2);
});

it('keeps the session after a temporary refresh failure and leaves permission denials alone', async () => {
  let refreshes = 0;
  let protectedRequests = 0;
  const expired = vi.fn();
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) {
      if (++refreshes === 1) return Response.json({code: 'unavailable'}, {status: 503});
      return Response.json(pair('access-2', 'refresh-2'));
    }
    protectedRequests++;
    if ((options.headers as Record<string, string>).Authorization === 'Bearer access-1') {
      return Response.json({code: 'unauthorized'}, {status: 401});
    }
    if (path.endsWith('/forbidden')) return Response.json({code: 'forbidden'}, {status: 403});
    return Response.json({ok: true});
  });
  const client = new EconomyClient(expired);
  await client.login('signed');
  await expect(client.request('/write', 'POST', {requestId: 'same-key'})).rejects.toMatchObject({status: 503});
  expect(expired).not.toHaveBeenCalled();
  await expect(client.request('/write', 'POST', {requestId: 'same-key'})).resolves.toMatchObject({ok: true});
  await expect(client.request('/forbidden')).rejects.toMatchObject({status: 403});
  expect(refreshes).toBe(2);
  expect(expired).not.toHaveBeenCalled();
  expect(protectedRequests).toBe(4);
});

it('keeps the session through a temporary network outage and recovers on the next request', async () => {
  let refreshes = 0;
  const expired = vi.fn();
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) {
      if (++refreshes === 1) throw new TypeError('Failed to fetch');
      return Response.json(pair('access-2', 'refresh-2'));
    }
    if ((options.headers as Record<string, string>).Authorization === 'Bearer access-1') {
      return Response.json({code: 'unauthorized'}, {status: 401});
    }
    return Response.json({ok: true});
  });
  const client = new EconomyClient(expired);
  await client.login('signed');
  await expect(client.request('/wallet')).rejects.toThrow('Failed to fetch');
  expect(expired).not.toHaveBeenCalled();
  await expect(client.request('/wallet')).resolves.toMatchObject({ok: true});
  expect(expired).not.toHaveBeenCalled();
  expect(refreshes).toBe(2);
});

it('closes the session when a rotated refresh token is refused', async () => {
  const expired = vi.fn();
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) return Response.json({code: 'unauthorized'}, {status: 401});
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  const client = new EconomyClient(expired);
  await client.login('signed');
  await expect(client.request('/me')).rejects.toBeInstanceOf(ApiError);
  expect(expired).toHaveBeenCalledTimes(1);
});

it('keeps legacy login responses usable without attempting refresh', async () => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    paths.push(path);
    if (path.endsWith('/telegram')) return Response.json({accessToken: 'legacy', user});
    return Response.json({ok: true});
  });
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  await expect(client.request('/wallet')).resolves.toMatchObject({ok: true});
  expect(paths.some((path) => path.endsWith('/refresh'))).toBe(false);
});

it('waits until a short-lived access token is near expiry before refreshing', async () => {
  const paths: string[] = [];
  const now = Date.now();
  const lifetimeMs = 30_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const expiring = {...pair(), expiresAt: new Date(now + lifetimeMs).toISOString()};
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    paths.push(path);
    if (path.endsWith('/telegram')) return Response.json(expiring);
    if (path.endsWith('/refresh')) {
      expect(path).toContain('/refresh');
      expect(options.headers).not.toHaveProperty('Authorization');
      return Response.json(pair('access-2', 'refresh-2'));
    }
    const expected = Date.now() === now ? 'Bearer access-1' : 'Bearer access-2';
    expect((options.headers as Record<string, string>).Authorization).toBe(expected);
    return Response.json({ok: true});
  });
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  await expect(client.request('/wallet')).resolves.toMatchObject({ok: true});
  clock.mockReturnValue(now + lifetimeMs - 1_000);
  await expect(client.request('/wallet')).resolves.toMatchObject({ok: true});
  expect(paths.filter((path) => path.endsWith('/refresh'))).toHaveLength(1);
});

it('sends logout with the current access token without starting a refresh', async () => {
  const requests: {path: string; options: RequestInit}[] = [];
  const expiredAccess = {...pair(), expiresAt: new Date(Date.now() - 1_000).toISOString()};
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    requests.push({path, options});
    if (path.endsWith('/telegram')) return Response.json(expiredAccess);
    if (path.endsWith('/session')) {
      expect((options.headers as Record<string, string>).Authorization).toBe('Bearer access-1');
      return new Response(null, {status: 204});
    }
    throw new Error('logout must not refresh first');
  });
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  await expect(client.request('/auth/session', 'DELETE')).resolves.toBeUndefined();
  expect(requests.some(({path}) => path.endsWith('/refresh'))).toBe(false);
});

it('does not refresh or retry a logout rejected with 401', async () => {
  const refresh = vi.fn();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    requests.push(path);
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/session')) return Response.json({code: 'unauthorized'}, {status: 401});
    if (path.endsWith('/refresh')) refresh();
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  await expect(client.request('/auth/session', 'DELETE')).rejects.toMatchObject({status: 401});
  expect(refresh).not.toHaveBeenCalled();
  expect(requests.filter((path) => path.endsWith('/session'))).toHaveLength(1);
});

it('waits for a running refresh on logout and does not retry pending commands after logout starts', async () => {
  let releaseRefresh!: (response: Response) => void;
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {markRefreshStarted = resolve;});
  const refreshResponse = new Promise<Response>((resolve) => {releaseRefresh = resolve;});
  const commands: string[] = [];
  const refreshRequests: RequestInit[] = [];
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) {refreshRequests.push(options); markRefreshStarted(); return refreshResponse;}
    if (path.endsWith('/session')) {
      expect((options.headers as Record<string, string>).Authorization).toBe('Bearer access-2');
      return new Response(null, {status: 204});
    }
    commands.push(path);
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  const pendingCommand = client.request('/write', 'POST', {requestId: 'same-key'});
  await refreshStarted;
  const logout = client.request('/auth/session', 'DELETE');
  await expect(client.request('/other')).rejects.toMatchObject({code: 'unauthorized'});
  releaseRefresh(Response.json(pair('access-2', 'refresh-2')));
  await expect(pendingCommand).rejects.toMatchObject({code: 'unauthorized'});
  await expect(logout).resolves.toBeUndefined();
  expect(refreshRequests).toHaveLength(1);
  expect(commands).toEqual(['/api/v1/write']);
});

it('does not install tokens returned after clear while refresh is in flight', async () => {
  let releaseRefresh!: (response: Response) => void;
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {markRefreshStarted = resolve;});
  const refreshResponse = new Promise<Response>((resolve) => {releaseRefresh = resolve;});
  const expired = vi.fn();
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) {markRefreshStarted(); return refreshResponse;}
    if ((options.headers as Record<string, string>).Authorization === 'Bearer access-1')
      return Response.json({code: 'unauthorized'}, {status: 401});
    throw new Error('A cleared client must not issue another protected request');
  });
  const client = new EconomyClient(expired);
  await client.login('signed');
  const pending = client.request('/write', 'POST', {requestId: 'same-key'});
  await refreshStarted;
  client.clear();
  releaseRefresh(Response.json(pair('access-2', 'refresh-2')));
  await expect(pending).rejects.toMatchObject({code: 'unauthorized'});
  expect(expired).not.toHaveBeenCalled();
});

it.each(['before', 'after'])('keeps a newer session when a retry gets 401 %s the refresh reply', async (order) => {
  let retried!: () => void;
  let finish!: (response: Response) => void;
  const waiting = new Promise<void>((resolve) => { retried = resolve; });
  const reply = new Promise<Response>((resolve) => { finish = resolve; });
  let rotated!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { rotated = resolve; });
  const delivery = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  let rotations = 0;
  const expired = vi.fn();
  const refused = (): Response => Response.json({code: 'unauthorized'}, {status: 401});
  vi.stubGlobal('fetch', async (path: string, options: RequestInit): Promise<Response> => {
    if (path.endsWith('/telegram')) return Response.json(pair());
    if (path.endsWith('/refresh')) {
      const version = ++rotations + 1;
      if (version === 3) {
        rotated();
        await delivery;
      }
      return Response.json(pair('access-' + version, 'refresh-' + version));
    }
    const token = (options.headers as Record<string, string>).Authorization;
    if (path.endsWith('/trades')) {
      if (++attempts === 1) return refused();
      retried();
      return reply;
    }
    if (token === 'Bearer access-2') return refused();
    expect(token).toBe('Bearer access-3');
    return Response.json({ok: true});
  });
  const client = new EconomyClient(expired);
  await client.login('signed');
  const operation = client.request('/trades', 'POST', {requestId: 'original'});
  await waiting;
  const wallet = client.request('/wallet');
  await started;
  if (order === 'after') {
    release();
    await wallet;
  }
  finish(refused());
  await expect(operation).rejects.toMatchObject({status: 401});
  release();
  await expect(wallet).resolves.toEqual({ok: true});
  expect(expired).not.toHaveBeenCalled();
  await expect(client.request('/wallet')).resolves.toEqual({ok: true});
  expect(attempts).toBe(2);
  expect(rotations).toBe(2);
});

it('discards the body of an old session even when headers arrived before logout', async () => {
  let reading!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { reading = resolve; });
  const body = new Promise<void>((resolve) => { finish = resolve; });
  const response = Response.json({});
  vi.spyOn(response, 'json').mockImplementation(async () => {
    reading();
    await body;
    return {status: 'confirmed'};
  });
  vi.stubGlobal('fetch', async (path: string): Promise<Response> =>
    path.endsWith('/telegram') ? Response.json(pair()) : response);
  const client = new EconomyClient(vi.fn());
  await client.login('signed');
  const pending = client.request('/trades', 'POST', {requestId: 'original'});
  await started;
  client.clear();
  finish();
  await expect(pending).rejects.toMatchObject({code: 'expired'});
});
