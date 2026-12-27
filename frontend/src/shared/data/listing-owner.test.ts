import {afterEach, expect, it, vi} from 'vitest';
import {EconomyClient} from './economy-client';
import {ListingClient, serverOwnerSource} from './listing-client';
import {ownerApplication, ownerDashboard, validateOwnerDraft} from './listing-contracts';
import type {ListingRecord} from './listing-contracts';

const now = '2026-03-01T10:00:00Z';
const record: ListingRecord = {
  id: '245', ownerId: '44', revision: '9007199254740993', updatedAt: now,
  draft: {username: 'real_bot', name: 'Реальное имя', description: 'Поиск', category: 'Сервисы', links: 't.me/real_bot'},
  status: 'draft', verification: {status: 'unverified'}, moderation: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('maps only server-issued identities, labels, reasons and most recent decision dates', () => {
  const view = ownerDashboard([record]);
  expect(view.bots[0]).toMatchObject({name: record.draft.name, username: '@real_bot'});
  expect(view.bots[0]).not.toHaveProperty('botId');
  expect(view.applications[0]).not.toHaveProperty('verification');
  const current = ownerApplication({
    ...record, status: 'revision', moderation: {reason: 'Исправь ссылку'},
    verification: {status: 'verified', requestedAt: now, decidedAt: now},
    events: ['submitted', 'returned', 'submitted', 'returned'].map((kind, index) => ({
      kind, id: String(index + 1), status: 'revision', revision: String(index + 1),
      verification: 'verified', createdAt: new Date(Date.parse(now) + 1000 * index).toISOString(),
    })),
  });
  expect(current).toMatchObject({
    revision: '9007199254740993', managementVerification: 'verified', reason: 'Исправь ссылку',
    submittedAt: Date.parse(now) + 2000, decisionAt: Date.parse(now) + 3000,
  });
  expect(current.verification).not.toHaveProperty('moderator');
  expect(validateOwnerDraft({...record.draft, username: ' @REAL_bot '})).toEqual({});
  expect(validateOwnerDraft({...record.draft, links: 't.me/'})).toHaveProperty('links');
});

it('sends exact owner command bodies, advances revisions and polls a read-only server verification', async () => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  const client = new ListingClient(new EconomyClient(vi.fn()));
  client.open({id: record.ownerId, roles: ['player']});
  const update = vi.fn();
  const controller = new AbortController();
  const source = serverOwnerSource(client, controller.signal, update, vi.fn(), vi.fn());
  const key = crypto.randomUUID();
  const contact = '@user';
  const next = {...record, revision: '9007199254740994', verification: {status: 'pending', requestedAt: now}};
  mock.mockResolvedValueOnce(Response.json({requestId: key, application: next, code: 'ok', status: 'confirmed'}));
  await source.requestBotVerification(record.id, contact, key, record.revision);
  expect(mock.mock.calls[0]?.[0]).toBe('/api/v1/owner/listings/245/verification');
  expect(JSON.parse(String(mock.mock.calls[0]?.[1]?.body))).toEqual({
    requestId: key, contact, expectedRevision: record.revision,
  });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({managementVerification: 'pending'}));
  mock.mockResolvedValueOnce(Response.json(next));
  await source.checkBotVerification('245');
  expect(mock.mock.calls[1]).toMatchObject(['/api/v1/owner/listings/245', {method: 'GET'}]);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({managementVerification: 'pending'}));
  const submitKey = crypto.randomUUID();
  mock.mockResolvedValueOnce(Response.json({requestId: submitKey, code: 'stale', status: 'rejected'}, {status: 409}));
  await expect(source.submitListing('245', next.revision, submitKey)).rejects.toMatchObject({code: 'stale'});
  expect(JSON.parse(String(mock.mock.calls[2]?.[1]?.body))).toEqual({
    requestId: submitKey, expectedRevision: '9007199254740994',
  });
  expect(client.pending).toBeUndefined();
  mock.mockResolvedValueOnce(Response.json({...next, status: 'pending'}));
  const read = source.checkListingStatus('245');
  controller.abort();
  await expect(read).rejects.toThrow();
  expect(update).toHaveBeenCalledTimes(2);
});

it('requires a valid authority, port and percent escapes before proceeding with a draft link', () => {
  for (const links of [
    'https://example.org:443', 'https://example.org:65535', 'https://example.org/%20?x=%25', '',
    'https://[::1]:443/', 'https://127.0.0.1/', 'https://127.1/', 'https://[::ffff:192.0.2.1]/',
    'https://пример.рф:443/путь%20вперёд?x=%3C#%7D', 'https://[::1]:443/a%2Fb',
    'https://example.org/%7Bdomain%7D?q=abc%2ecom', 'https://user:p%40ss@пример.рф/path',
  ]) {
    expect(validateOwnerDraft({...record.draft, links}), links).toEqual({});
  }
  for (const links of [
    'https://example.org:90000', 'https://example.org:65536', 'https:///example.org',
    'https://example.org/%zz', 'https://example.org/?q=%zz', 'https://[abc]/',
    'https://999.999.999.999/', 'https://[1.2.3.4]/', 'https://test.123/', 'http://[fe80::1%25zone]/',
    'https://<domain>/path', 'https://{domain}/path', 'https://abc%2ecom/', 'https://abc%2Ecom:443/',
    'https://abc%2ecom@{example.org}/', 'https://foo]/', 'https://bad\u00adhost.org/',
    'https://exa\tmple.org/', 'https://exa\u007fmple.org/', 'https://example.org/a\u001f', 'https://example.org/?q=\u0080',
  ]) {
    expect(validateOwnerDraft({...record.draft, links}), links).toHaveProperty('links');
  }
});
