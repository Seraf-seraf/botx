import {afterEach, expect, it, vi} from 'vitest';
import type {Mock} from 'vitest';
import {EconomyClient} from './economy-client';
import {ListingClient} from './listing-client';
import {ServerSource} from './server-source';

const key = 'cb7d9c6a-7f38-4317-9537-e96d069f6732';
const actor = {id: '41', roles: ['player']};
const draft = {username: 'real_bot', name: 'Бот', description: 'Описание', links: '', category: 'Другое', contact: '@owner'};
const record = {
  id: '36', ownerId: actor.id, revision: '9007199254740993', draft, status: 'draft',
  moderation: {}, verification: {status: 'unverified'}, updatedAt: '2026-01-02T03:04:05Z',
};
const receipt = {requestId: key, status: 'confirmed', code: 'ok', application: record};

async function setup(): Promise<{mock: Mock<typeof fetch>; api: EconomyClient; client: ListingClient; expired: Mock}> {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  const expired = vi.fn();
  const api = new EconomyClient(expired);
  const client = new ListingClient(api);
  mock.mockResolvedValueOnce(Response.json({accessToken: 'secret', user: actor}));
  client.open(await api.login('init'));
  return {mock, api, client, expired};
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('scopes listing reads to the owner and expires the session on wallet 403 but not listing 403', async () => {
  const {mock, api, client, expired} = await setup();
  mock.mockResolvedValueOnce(Response.json({items: [record], nextCursor: '36'}));
  expect(await client.list('39')).toMatchObject({nextCursor: '36', items: [{revision: record.revision}]});
  expect(mock.mock.calls[1]).toMatchObject(['/api/v1/owner/listings?cursor=39', {
    headers: {Authorization: 'Bearer secret'}, method: 'GET', cache: 'no-store',
  }]);
  mock.mockResolvedValueOnce(Response.json({code: 'forbidden'}, {status: 403}));
  await expect(client.detail('36')).rejects.toMatchObject({status: 403});
  expect(expired).not.toHaveBeenCalled();
  mock.mockResolvedValueOnce(Response.json({...record, ownerId: '44'}));
  await expect(client.detail('36')).rejects.toThrow();
  mock.mockResolvedValueOnce(Response.json({code: 'forbidden'}, {status: 403}));
  await expect(api.request('/wallet')).rejects.toThrow();
  expect(expired).toHaveBeenCalledOnce();
});

it('uses a receipt and exact in-memory replay only on 404, leaving financial recovery alone', async () => {
  const {mock, client} = await setup();
  const input = {...draft};
  sessionStorage.setItem('botx.pending.41', 'financial');
  mock.mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValueOnce(Response.json({code: 'not_found'}, {status: 404}))
    .mockResolvedValueOnce(Response.json(receipt));
  const result = client.save('36', input, key, record.revision);
  input.name = 'Изменено позже';
  expect(await result).toEqual(receipt);
  expect(mock.mock.calls[2]?.[0]).toBe('/api/v1/listing/requests/' + key);
  for (const index of [1, 3]) {
    const call = mock.mock.calls[index]!;
    expect(call[0]).toBe('/api/v1/owner/listings/36');
    expect(call[1]?.method).toBe('PATCH');
    expect(JSON.parse(String(call[1]?.body))).toEqual({requestId: key, draft, expectedRevision: record.revision});
  }
  expect(client.pending).toBeUndefined();
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem('botx.pending.41')).toBe('financial');
});

it('recovers the stored outcome of a lost response and rejects receipt substitution', async () => {
  const {mock, client} = await setup();
  mock.mockResolvedValueOnce(Response.json({code: 'storage'}, {status: 503}))
    .mockResolvedValueOnce(Response.json({...receipt, requestId: crypto.randomUUID()}))
    .mockResolvedValueOnce(Response.json({...receipt, application: {...record, id: '81'}}))
    .mockResolvedValueOnce(Response.json({...receipt, application: {...record, status: 'pending'}}));
  await expect(client.submit(record.id, record.revision, key)).rejects.toThrow();
  await expect(client.recover()).rejects.toThrow();
  expect(client.pending?.requestId).toBe(key);
  expect(await client.recover()).toMatchObject({application: {status: 'pending'}});
  expect(mock.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(2); // login + submission
  expect(sessionStorage.length).toBe(0);
});

it('does not persist payloads or replay after a reload or an account change', async () => {
  const {mock, client, api} = await setup();
  mock.mockRejectedValueOnce(Error('lost')).mockRejectedValueOnce(Error('offline'));
  await expect(client.save(null, {...draft, verificationComment: 'приватный текст'}, key)).rejects.toThrow();
  expect(JSON.parse(sessionStorage.getItem('botx.listing.owner.41')!)).toEqual({requestId: key, kind: 'create'});
  client.close();
  const restored = new ListingClient(api);
  restored.open({...actor, id: '42'});
  expect(restored.pending).toBeUndefined();
  restored.open(actor);
  mock.mockResolvedValueOnce(Response.json({code: 'not_found'}, {status: 404}));
  await expect(restored.recover()).rejects.toMatchObject({status: 404});
  expect(restored.pending?.requestId).toBe(key);
  expect(() => restored.save(null, draft, crypto.randomUUID())).toThrow();
  expect(mock).toHaveBeenCalledTimes(4);
  mock.mockResolvedValueOnce(Response.json(receipt));
  expect(await restored.recover()).toEqual(receipt);
  expect(restored.pending).toBeUndefined();
});

it('neither settles nor replays an old request after logout', async () => {
  const {client, mock} = await setup();
  mock.mockRejectedValueOnce(Error('timeout'));
  const lost = client.submit('36', '1', key);
  client.close();
  client.open({...actor, id: '42'});
  await expect(lost).rejects.toThrow();
  expect(mock).toHaveBeenCalledTimes(2);
  expect(client.pending).toBeUndefined();
  client.open(actor);
  expect(client.pending?.requestId).toBe(key);
});

it('drops an observed late receipt when another account has started recovery', async () => {
  const {client, mock} = await setup();
  const next = crypto.randomUUID();
  sessionStorage.setItem('botx.listing.owner.41', JSON.stringify({kind: 'create', requestId: key}));
  sessionStorage.setItem('botx.listing.owner.42', JSON.stringify({kind: 'create', requestId: next}));
  let finish!: (response: Response) => void;
  mock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
  client.open(actor);
  const lookup = client.recover();
  expect(client.activeRequest).toBe(lookup);
  client.open({...actor, id: '42'});
  expect(client.activeRequest).toBeUndefined();
  let complete!: (response: Response) => void;
  mock.mockReturnValueOnce(new Promise<Response>((resolve) => { complete = resolve; }));
  const current = client.recover();
  finish(Response.json(receipt));
  await expect(lookup).rejects.toMatchObject({status: 401});
  expect(client.pending?.requestId).toBe(next);
  expect(client.activeRequest).toBe(current);
  complete(Response.json({...receipt, requestId: next, application: {...record, ownerId: '42'}}));
  await expect(current).resolves.toMatchObject({requestId: next, status: 'confirmed'});
  expect(sessionStorage.getItem('botx.listing.owner.41')).toContain(key);
  expect(sessionStorage.getItem('botx.listing.owner.42')).toBeNull();
});

it('keeps login and wallet working if listing storage cannot be read, but expires on listing 401', async () => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  const storage = vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => { throw Error('unavailable'); });
  mock.mockResolvedValueOnce(Response.json({accessToken: 'secret', user: actor}))
    .mockResolvedValueOnce(Response.json({availableMinor: '100', lockedMinor: '0', granted: true, ready: true}))
    .mockResolvedValueOnce(Response.json({code: 'expired'}, {status: 401}));
  const source = new ServerSource('signed');
  try {
    await source.start();
    expect(source.snapshot().wallet?.availableMinor).toBe('100');
    await expect(source.listing.list()).rejects.toMatchObject({status: 401});
    expect(source.snapshot().expired).toBe(true);
    expect(source.snapshot().user).toBeUndefined();
  } finally {
    storage.mockRestore();
  }
});

it.each(['initial', 'lookup', 'replay'] as const)('expires a real session but only discards a directly denied first write on 401 during %s', async (step) => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  const login = async (): Promise<ServerSource> => {
    mock.mockResolvedValueOnce(Response.json({accessToken: 'secret', user: actor}))
      .mockResolvedValueOnce(Response.json({availableMinor: '100', lockedMinor: '0', granted: true, ready: true}));
    const source = new ServerSource('signed');
    await source.start();
    return source;
  };
  const source = await login();
  if (step !== 'initial') mock.mockRejectedValueOnce(Error('lost'));
  if (step === 'replay') mock.mockResolvedValueOnce(Response.json({code: 'not_found'}, {status: 404}));
  mock.mockResolvedValueOnce(Response.json({code: 'unauthorized'}, {status: 401}));
  await expect(source.listing.save(null, draft, key)).rejects.toMatchObject({status: 401});
  expect(source.snapshot().expired).toBe(true);
  const restored = await login();
  if (step === 'initial') {
    expect(restored.listing.pending).toBeUndefined();
    mock.mockResolvedValueOnce(Response.json(receipt));
    await expect(restored.listing.save(null, draft, key)).resolves.toEqual(receipt);
  } else {
    expect(restored.listing.pending?.requestId).toBe(key);
    mock.mockResolvedValueOnce(Response.json(receipt));
    await expect(restored.listing.recover()).resolves.toEqual(receipt);
  }
  expect(sessionStorage.length).toBe(0);
});

it('does not erase a replacement command when a delayed unauthorized response arrives', async () => {
  const {client, mock} = await setup();
  const next = JSON.stringify({kind: 'create', requestId: crypto.randomUUID()});
  mock.mockResolvedValueOnce(Response.json({code: 'unauthorized'}, {status: 401}));
  const denied = client.save(null, draft, key);
  sessionStorage.setItem('botx.listing.owner.41', next);
  await expect(denied).rejects.toMatchObject({status: 401});
  expect(sessionStorage.getItem('botx.listing.owner.41')).toBe(next);
});

it('ends recovery for a definitively oversized immutable body after a lost request and missing receipt', async () => {
  const {client, mock} = await setup();
  mock.mockRejectedValueOnce(Error('network'))
    .mockResolvedValueOnce(Response.json({code: 'not_found'}, {status: 404}))
    .mockResolvedValueOnce(Response.json({code: 'payload_too_large'}, {status: 413}));
  await expect(client.save(null, {...draft, description: 'x'.repeat(66_000)}, key)).rejects.toMatchObject({status: 413});
  expect(mock.mock.calls[1]?.[1]?.body === mock.mock.calls[3]?.[1]?.body).toBe(true);
  expect(client.pending).toBeUndefined();
  expect(sessionStorage.length).toBe(0);
});

it('canonicalizes UUID case in requests, stored recovery and receipts while rejecting an unrelated UUID', async () => {
  const {client, mock} = await setup();
  mock.mockResolvedValueOnce(Response.json(receipt));
  await expect(client.save(null, draft, key.toUpperCase())).resolves.toEqual(receipt);
  expect(JSON.parse(String(mock.mock.calls[1]?.[1]?.body)).requestId).toBe(key);
  sessionStorage.setItem('botx.listing.owner.41', JSON.stringify({requestId: key.toUpperCase(), kind: 'create'}));
  client.open(actor);
  expect(client.pending?.requestId).toBe(key);
  mock.mockResolvedValueOnce(Response.json({...receipt, requestId: crypto.randomUUID()}))
    .mockResolvedValueOnce(Response.json({...receipt, requestId: key.toUpperCase()}));
  await expect(client.recover()).rejects.toThrow();
  expect(client.pending?.requestId).toBe(key);
  await expect(client.recover()).resolves.toMatchObject({status: 'confirmed'});
  expect(mock.mock.calls[2]?.[0]).toBe('/api/v1/listing/requests/' + key);
  expect(sessionStorage.length).toBe(0);
});
