import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('projects one ledger into user and bot histories without writes', () => {
  const values = new Map<string, string>();
  let writes = 0;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { writes++; values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-activity'};
  const source = new DemoDataSource(options);
  const before = structuredClone(source.getSnapshot());
  const user = source.selectAdminActivity('U-104', {});
  const bot = source.selectAdminActivity('telegram-1001', {});
  expect(user).toMatchObject({ok: true, items: expect.arrayContaining([
    expect.objectContaining({operation: expect.objectContaining({id: 'BX-T-1002', amountMinor: 5000, feeMinor: 25, debitMinor: 5025}), displayAmountMinor: 5025}),
    expect.objectContaining({operation: expect.objectContaining({id: 'BX-R-190', sourceWalletId: 'telegram-1001', destinationWalletId: 'user', amountMinor: 10000, feeMinor: 0}), displayAmountMinor: 10000}),
  ])});
  expect(bot).toMatchObject({ok: true, issuedTodayMinor: 45000, items: expect.arrayContaining([
    expect.objectContaining({operation: expect.objectContaining({id: 'BX-R-190'}), displayAmountMinor: 10000}),
  ])});
  if (!user.ok || !bot.ok) throw new Error('history unavailable');
  expect(user.items.find((item) => item.operation.id === 'BX-R-190')?.operation).toEqual(bot.items.find((item) => item.operation.id === 'BX-R-190')?.operation);
  expect(source.getAdminActivityOperation('BX-T-1002')).toMatchObject({ok: true, item: {operation: {amountMinor: 5000, feeMinor: 25, debitMinor: 5025}}});
  expect(source.selectAdminActivity('missing', {})).toEqual({ok: false, reason: 'not-found'});
  expect(source.selectAdminActivity('U-104', {kind: 'reward'})).toMatchObject({ok: true, items: [expect.objectContaining({operation: expect.objectContaining({id: 'BX-R-190'})})]});
  expect(source.getSnapshot()).toEqual(before);
  expect(writes).toBe(0);
});

it('preserves history and receipts after permission revocation and reload, and denies access without users scope', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-activity'};
  const source = new DemoDataSource(options);
  const before = source.selectAdminActivity('U-104', {});
  expect(before).toMatchObject({ok: true, items: expect.arrayContaining([
    expect.objectContaining({number: 'BX-T-1002', balanceAfterMinor: 318000}),
    expect.objectContaining({number: 'BX-R-190', balanceAfterMinor: 328000, reason: 'Награда за квест'}),
  ])});
  expect(await source.revokeTransferPermission('permission-u104-quest', 'Больше не требуется', 0, 'revoke-activity')).toMatchObject({ok: true});
  const restored = new DemoDataSource(options);
  expect(restored.selectAdminActivity('U-104', {})).toEqual(before);
  expect(restored.getAdminActivityOperation('missing')).toEqual({ok: false, reason: 'not-found'});
  const key = [...values.keys()][0]!;
  const saved = JSON.parse(values.get(key)!);
  saved.extras.admin.context.permissions = ['economy'];
  values.set(key, JSON.stringify(saved));
  const denied = new DemoDataSource(options);
  expect(denied.selectAdminActivity('U-104', {})).toEqual({ok: false, reason: 'denied'});
  expect(denied.getAdminActivityOperation('BX-R-190')).toEqual({ok: false, reason: 'denied'});
});

it('distinguishes invalid storage from an empty ledger and preserves raw data', async () => {
  const {STORAGE_KEY, writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  let writes = 0;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { writes++; values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-activity'};
  const base = createDemoFixtures(options.now());
  writeAccount(storage, {revision: 0, balance: base.balance, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin', permissions: ['users']}}}});
  const empty = new DemoDataSource(options);
  expect(empty.selectAdminActivity('U-104', {})).toMatchObject({ok: true, items: []});
  expect(empty.getAdminActivityOperation('BX-R-190')).toEqual({ok: false, reason: 'not-found'});
  const raw = JSON.stringify({version: 2, revision: 0, balance: 0, holdings: {}, operations: [{id: 'bad'}], claimedOn: null});
  values.set(STORAGE_KEY, raw);
  const broken = new DemoDataSource(options);
  const priorWrites = writes;
  expect(broken.selectAdminActivity('U-104', {})).toEqual({ok: false, reason: 'error'});
  expect(broken.getAdminActivityOperation('BX-R-190')).toEqual({ok: false, reason: 'error'});
  expect(await broken.reloadAdmin('users')).toEqual({ok: false, reason: 'error'});
  expect(values.get(STORAGE_KEY)).toBe(raw);
  expect(writes).toBe(priorWrites);
  values.delete(STORAGE_KEY);
  values.set('botx.demo.v1', '{broken legacy');
  const legacyBroken = new DemoDataSource(options);
  expect(legacyBroken.selectAdminActivity('U-104', {})).toEqual({ok: false, reason: 'error'});
  expect(legacyBroken.getAdminActivityOperation('BX-R-190')).toEqual({ok: false, reason: 'error'});
  expect(values.get('botx.demo.v1')).toBe('{broken legacy');
  values.delete('botx.demo.v1');
  writeAccount(storage, {revision: 0, balance: base.balance, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}}}});
  expect(await broken.reloadAdmin('users')).toEqual({ok: false, reason: 'denied'});
  expect(broken.selectAdminActivity('U-104', {})).toEqual({ok: false, reason: 'denied'});
  expect(broken.getAdminActivityOperation('BX-R-190')).toEqual({ok: false, reason: 'denied'});
});

it('rejects an unrepresentable daily total while accepting the exact safe boundary', async () => {
  const {prepareWalletOperation} = await import('./wallet-operations');
  const {writeAccount} = await import('./storage');
  const now = Date.UTC(2026, 10, 29, 8);
  const base = {revision: 0, balance: 0, holdings: {}, operations: [], claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 0, 'telegram-1001': Number.MAX_SAFE_INTEGER, maria: 0}}}};
  const makeOperation = (id: string, amountMinor: number) => {
    const result = prepareWalletOperation(base, {requestId: id, kind: 'reward', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: 'maria', amountMinor, feeMinor: 0}, now);
    if (!result.ok) throw new Error('fixture failed');
    return result.operation;
  };
  const large = makeOperation('large', Number.MAX_SAFE_INTEGER - 1);
  const one = makeOperation('one', 1);
  const two = makeOperation('two', 2);
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}, scenario: 'admin-activity'};
  writeAccount(storage, {...base, operations: [large, one]});
  expect(new DemoDataSource(options).selectAdminActivity('telegram-1001', {})).toMatchObject({ok: true, issuedTodayMinor: Number.MAX_SAFE_INTEGER});
  writeAccount(storage, {...base, operations: [large, two]});
  expect(new DemoDataSource(options).selectAdminActivity('telegram-1001', {})).toEqual({ok: false, reason: 'error'});
});
