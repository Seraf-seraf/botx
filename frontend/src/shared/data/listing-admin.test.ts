import {afterEach, expect, it, vi} from 'vitest';
import {EconomyClient} from './economy-client';
import {ListingClient} from './listing-client';
import {positiveId, validateListingTerms} from './listing-contracts';

const account = {id: '48', roles: ['admin', 'player']};
const actorKey = 'botx.listing.admin.48';

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('parses exact minor prices and rejects a non-ASCII ticker, imprecise input and overflowing issuance', () => {
  expect(validateListingTerms(' abz1 ', '92233720368547758,07', '1').terms).toEqual({
    ticker: 'ABZ1', basePriceMinor: '9223372036854775807', issuedQuantity: '1',
    baseCapitalizationMinor: '9223372036854775807',
  });
  expect(validateListingTerms('A', '0.01', '9223372036854775807').terms?.baseCapitalizationMinor).toBe('9223372036854775807');
  expect(validateListingTerms('X', '100', '10000').terms?.baseCapitalizationMinor).toBe('100000000');
  for (const ticker of ['3X', 'A B', 'ſX', 'Ä', 'ABCDEFGHIJKLMNOPQ']) expect(validateListingTerms(ticker, '1', '1').terms).toBeUndefined();
  for (const value of ['0', '1.234', '1e2', '92233720368547758.08', '-100']) expect(validateListingTerms('X', value, '1').terms).toBeUndefined();
  for (const quantity of ['0', '1.2', '9007199254740993']) expect(validateListingTerms('A', '100', quantity).terms).toBeUndefined();
  expect(positiveId('9223372036854775807')).toBe(true);
  for (const id of ['-2', '0', '03', '9223372036854775808']) expect(positiveId(id)).toBe(false);
});

it('uses the authenticated queue filter, cursor and exact decision payload', async () => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  const api = new EconomyClient(vi.fn());
  const client = new ListingClient(api);
  mock.mockResolvedValueOnce(Response.json({accessToken: 'secret', user: account}))
    .mockResolvedValueOnce(Response.json({items: []}));
  client.open(await api.login('init'));
  await client.admin.list('15', undefined, 'verification');
  expect(mock.mock.calls[1]).toMatchObject(['/api/v1/admin/listings?filter=verification&cursor=15', {
    headers: {Authorization: 'Bearer secret'}, method: 'GET',
  }]);
  const requestId = crypto.randomUUID();
  const decision = {decision: 'return', reason: 'Исправьте описание'} as const;
  mock.mockResolvedValueOnce(Response.json({status: 'rejected', requestId, code: 'stale'}, {status: 409}));
  await expect(client.admin.decide('14', '6', decision, requestId)).resolves.toMatchObject({code: 'stale'});
  expect(mock.mock.calls[2]?.[0]).toBe('/api/v1/admin/listings/14/decision');
  expect(JSON.parse(String(mock.mock.calls[2]?.[1]?.body))).toEqual({...decision, requestId, expectedRevision: '6'});
  expect(client.admin.pending).toBeUndefined();
});

it('isolates an unresolved admin check from owner commands, logout, another actor and role revocation', async () => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  const client = new ListingClient(new EconomyClient(vi.fn()));
  const requestId = crypto.randomUUID();
  const decision = {decision: 'failed', reason: 'Приватная причина'} as const;
  const ownerRequest = {requestId: crypto.randomUUID(), kind: 'submit', target: '14'};
  sessionStorage.setItem('botx.listing.owner.48', JSON.stringify(ownerRequest));
  client.open(account);
  mock.mockRejectedValueOnce(Error('lost')).mockRejectedValueOnce(Error('offline'));
  await expect(client.admin.decide('14', '3', decision, requestId)).rejects.toThrow();
  expect(client.pending).toEqual(ownerRequest);
  expect(JSON.parse(sessionStorage.getItem(actorKey)!)).toEqual({kind: 'check', requestId, target: '14'});
  expect(mock.mock.calls[0]?.[0]).toBe('/api/v1/admin/listings/14/verification');
  client.close();
  client.open({...account, id: '54'});
  expect(client.admin.pending).toBeUndefined();
  client.open({id: account.id, roles: ['player']});
  expect(client.pending).toEqual(ownerRequest);
  expect(client.admin.pending).toBeUndefined();
  await expect(client.admin.recover()).rejects.toThrow();
  await expect(client.admin.detail('14')).rejects.toMatchObject({status: 403});
  expect(() => client.admin.decide('14', '3', decision, requestId)).toThrow();
  expect(mock).toHaveBeenCalledTimes(2);
  client.open(account);
  mock.mockResolvedValueOnce(Response.json({code: 'forbidden'}, {status: 403}))
    .mockResolvedValueOnce(Response.json({code: 'not_found'}, {status: 404}))
    .mockResolvedValueOnce(Response.json({status: 'rejected', code: 'stale', requestId}));
  await expect(client.admin.recover()).rejects.toMatchObject({status: 403});
  await expect(client.admin.recover()).rejects.toMatchObject({status: 404});
  expect(client.admin.pending?.requestId).toBe(requestId);
  await expect(client.admin.recover()).resolves.toMatchObject({code: 'stale'});
  expect(client.pending).toEqual(ownerRequest);
  expect(sessionStorage.getItem(actorKey)).toBeNull();
  expect(mock.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});
