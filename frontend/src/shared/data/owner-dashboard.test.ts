import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readAccount, writeAccount} from './storage';
import type {AccountStorage} from './storage';

it('imports the legacy approved Study listing as listed without losing account data', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const initial = createDemoFixtures(Date.now());
  writeAccount(storage, {revision: 1, balance: 12345, holdings: initial.holdings, operations: initial.operations, claimedOn: null,
    extras: {listings: {id: 'study-bot', name: 'Study Bot', username: '@study_bot', status: 'approved', input: {price: 10000, quantity: 20}, requestId: 'old'}}});
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}, migrationWithoutLock: true});
  expect(source.getListingApplications().find((item) => item.id === 'study-bot')?.status).toBe('listed');
  expect(source.getSnapshot().quotes.some((quote) => quote.symbol === 'STUDY')).toBe(true);
  expect(source.getSnapshot().balance).toBe(12345);
  expect(source.getSnapshot().operations).toEqual(initial.operations);
  expect(await source.reloadOwner()).toEqual({ok: true});
  expect(readAccount(storage)?.extras?.owner).toMatchObject({applications: expect.arrayContaining([expect.objectContaining({id: 'study-bot', status: 'listed'})])});
});

it('rereads the current account under the lock before migrating the legacy listing', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const legacy = {revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null,
    extras: {listings: {id: 'study-bot', name: 'Study Bot', username: '@study_bot', status: 'approved', input: {price: 10000, quantity: 20}, requestId: 'old'}}};
  writeAccount(storage, legacy);
  let release = (): void => {};
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const exclusive = async <T>(operation: () => T): Promise<T> => { await barrier; return operation(); };
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}, exclusive});
  source.start();
  writeAccount(storage, {...legacy, revision: 2, balance: 99999});
  release();
  expect(await source.reloadOwner()).toEqual({ok: true});
  expect(readAccount(storage)).toMatchObject({revision: 3, balance: 99999, extras: {owner: {applications: expect.arrayContaining([expect.objectContaining({id: 'study-bot', status: 'listed'})])}}});
  expect(source.getSnapshot().balance).toBe(99999);
  source.stop();
});

it('does not write a legacy migration without a cross-tab lock', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const legacy = {revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null,
    extras: {listings: {id: 'study-bot', name: 'Study Bot', username: '@study_bot', status: 'approved', input: {price: 10000, quantity: 20}, requestId: 'old'}}};
  writeAccount(storage, legacy);
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}});
  expect(await source.reloadOwner()).toEqual({ok: false, reason: 'error'});
  expect(readAccount(storage)).toEqual(legacy);
});

it('cancels a queued migration when the source stops', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const legacy = {revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null,
    extras: {listings: {id: 'study-bot', name: 'Study Bot', username: '@study_bot', status: 'approved', input: {price: 10000, quantity: 20}, requestId: 'old'}}};
  writeAccount(storage, legacy);
  let release = (): void => {};
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const exclusive = async <T>(operation: () => T): Promise<T> => { await barrier; return operation(); };
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}, exclusive});
  source.start();
  source.stop();
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(readAccount(storage)).toEqual(legacy);
});

it('distinguishes an approved application from an open market and preserves pause on reload', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}};
  const approved = new DemoDataSource({...options, scenario: 'owner-approved'});
  expect(approved.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')?.status).toBe('approved');
  expect(approved.getSnapshot().quotes.some((quote) => quote.symbol === 'STUDY')).toBe(false);
  const paused = new DemoDataSource({...options, scenario: 'owner-paused'});
  const before = paused.getSnapshot();
  expect(before.owner.applications.find((item) => item.id === 'quest-bot')?.status).toBe('suspended');
  expect(before.quotes.find((quote) => quote.symbol === 'QST')?.tradingStatus).toBe('paused');
  const {status: _status, ...registry} = before.owner;
  writeAccount(storage, {revision: 1, balance: before.balance, holdings: before.holdings, operations: before.operations, claimedOn: null, extras: {owner: registry}});
  expect(await paused.reloadOwner()).toEqual({ok: true});
  expect(paused.getSnapshot().owner.applications.find((item) => item.id === 'quest-bot')?.status).toBe('suspended');
  expect(paused.getSnapshot().holdings).toEqual(before.holdings);
  expect(paused.getSnapshot().operations).toEqual(before.operations);
  const restored = new DemoDataSource({...options, scenario: 'owner-ready'}).getSnapshot();
  expect(restored.owner.applications.find((item) => item.id === 'quest-bot')?.status).toBe('suspended');
  expect(restored.holdings).toEqual(before.holdings);
  expect(restored.operations).toEqual(before.operations);
});

it('exposes loading, error and denied distinctly and permits recovery from a read failure', async () => {
  let fails = true;
  const storage: AccountStorage = {getItem: () => { if (fails) throw new Error('read failed'); return null; }, setItem: () => {}};
  const options = {storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource({...options, scenario: 'owner-error'});
  expect(source.getSnapshot().owner.status).toBe('error');
  const loading = source.reloadOwner();
  expect(source.getSnapshot().owner.status).toBe('loading');
  expect(await loading).toEqual({ok: false, reason: 'error'});
  expect(source.getSnapshot().owner.status).toBe('error');
  fails = false;
  expect(await source.reloadOwner()).toEqual({ok: true});
  expect(source.getSnapshot().owner.status).toBe('ready');
  const denied = new DemoDataSource({...options, scenario: 'owner-denied'});
  expect(denied.getSnapshot().owner.status).toBe('denied');
  expect(await denied.reloadOwner()).toEqual({ok: true});
  expect(denied.getSnapshot().owner.status).toBe('ready');
});

it('shows ordinary QuestBot as listed and reports an unreadable account as an error', async () => {
  let fails = true;
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => { if (fails) throw new Error('unavailable'); return values.get(key) ?? null; }, setItem: (key, value) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}});
  expect(source.getSnapshot().owner.status).toBe('error');
  fails = false;
  expect(await source.reloadOwner()).toEqual({ok: true});
  expect(source.getSnapshot().owner.applications.find((item) => item.id === 'quest-bot')?.status).toBe('listed');
  const initial = createDemoFixtures(Date.now());
  const {status: _status, ...owner} = initial.owner;
  writeAccount(storage, {revision: 1, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null,
    extras: {owner: {...owner, applications: initial.listings.map((item) => item.id === 'quest-bot' ? {...item, status: 'pending'} : item)}}});
  expect(await source.reloadOwner()).toEqual({ok: true});
  expect(source.getSnapshot().owner.applications.find((item) => item.id === 'quest-bot')?.status).toBe('pending');
});

it('retains other owners in the registry when moderating Study', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const initial = createDemoFixtures(Date.now());
  const {status: _status, ...owner} = initial.owner;
  writeAccount(storage, {revision: 1, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null,
    extras: {admin: {context: initial.admin.context, auditEvents: initial.admin.auditEvents}, owner: {...owner, bots: [...owner.bots, {botId: 'other-bot', ownerId: 'owner-2', applicationId: 'music-bot', name: 'Other', username: '@other'}], applications: initial.listings}}});
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}});
  expect(source.getSnapshot().owner.bots.some((bot) => bot.botId === 'other-bot')).toBe(false);
  expect(await source.approveListing('study-bot', {price: 100, quantity: 1}, 'owner-test')).toMatchObject({ok: true});
  expect(readAccount(storage)?.extras?.owner).toMatchObject({bots: expect.arrayContaining([expect.objectContaining({botId: 'other-bot', ownerId: 'owner-2'})])});
});
