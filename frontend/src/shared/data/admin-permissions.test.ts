import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('revokes the shared permission once and preserves its audit across reload', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-permissions'};
  const source = new DemoDataSource(options);
  const permission = source.getSnapshot().transfer!.permissions[0]!;
  expect(permission).toMatchObject({status: 'active', maxAmountMinor: 30000, remainingBudgetMinor: 100000});
  const input = {recipientId: 'maria', amountMinor: 1000, message: ''};
  const preview = await source.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'transfer-after-revoke', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  expect(await source.revokeTransferPermission(permission.id, '', permission.revision, 'invalid')).toEqual({ok: false, reason: 'invalid'});
  expect(source.getSnapshot().transfer!.permissions[0]).toEqual(permission);
  const oldAudit = structuredClone(source.getSnapshot().admin.auditEvents);
  const result = await source.revokeTransferPermission(permission.id, 'Доступ больше не требуется', permission.revision, 'revoke-1');
  expect(result).toMatchObject({ok: true, permission: {status: 'revoked', revision: permission.revision + 1}, event: {id: 'BX-A-214'}});
  expect(await source.revokeTransferPermission(permission.id, 'Доступ больше не требуется', permission.revision, 'revoke-1')).toEqual(result);
  expect(await source.sendTransfer(command)).toMatchObject({status: 'rejected', reason: 'denied'});
  expect(await source.revokeTransferPermission(permission.id, 'другая причина', permission.revision, 'revoke-1')).toEqual({ok: false, reason: 'conflict'});
  expect(await source.revokeTransferPermission(permission.id, 'Причина', permission.revision, 'other')).toEqual({ok: false, reason: 'conflict'});
  expect(source.getSnapshot().admin.auditEvents.slice(0, oldAudit.length)).toEqual(oldAudit);
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().transfer!.permissions[0]).toMatchObject({status: 'revoked'});
  expect(reloaded.getSnapshot().admin.auditEvents).toContainEqual(expect.objectContaining({id: 'BX-A-214', reason: 'Доступ больше не требуется'}));
});


it('rejects denied or failed writes without changing the permission or audit', async () => {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('storage'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-permissions'};
  const source = new DemoDataSource(options);
  const before = structuredClone(source.getSnapshot());
  fail = true;
  expect(await source.revokeTransferPermission('permission-u104-quest', 'Причина', 0, 'fail')).toEqual({ok: false, reason: 'storage'});
  expect(source.getSnapshot().transfer).toEqual(before.transfer);
  expect(source.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
  fail = false;
  await source.setMarketStatus('QST', 'paused', 'Сохранить контекст', 0, 'seed');
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = ['economy'];
  values.set(key, JSON.stringify(account));
  const denied = new DemoDataSource(options);
  expect(await denied.revokeTransferPermission('permission-u104-quest', 'Причина', 0, 'denied')).toEqual({ok: false, reason: 'denied'});
  expect(denied.getSnapshot().transfer!.permissions[0]).toMatchObject({status: 'active'});
});

it('loads the default grant for ordinary and legacy accounts without restoring explicit revoked grants', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}};
  expect(new DemoDataSource(options).getSnapshot().transfer!.permissions).toContainEqual(expect.objectContaining({id: 'permission-u104-quest', status: 'active'}));
  const {writeAccount} = await import('./storage');
  const fixture = createDemoFixtures(options.now());
  writeAccount(storage, {revision: 4, balance: fixture.balance, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 10}}, marker: 'preserve'}});
  const legacy = new DemoDataSource(options);
  expect(legacy.getSnapshot().transfer!.permissions).toContainEqual(expect.objectContaining({id: 'permission-u104-quest', status: 'active'}));
  const revoked = await legacy.revokeTransferPermission('permission-u104-quest', 'Причина', 0, 'legacy-revoke');
  expect(revoked.ok).toBe(true);
  expect(new DemoDataSource(options).getSnapshot().transfer!.permissions).toContainEqual(expect.objectContaining({id: 'permission-u104-quest', status: 'revoked'}));
  const saved = JSON.parse([...values.values()][0]!);
  expect(saved.extras.marker).toBe('preserve');
  delete saved.extras.wallets.permissions;
  values.set([...values.keys()][0]!, JSON.stringify(saved));
  expect(new DemoDataSource(options).getSnapshot().transfer!.permissions).toEqual([]);
  saved.extras.admin.auditEvents = 'corrupt';
  values.set([...values.keys()][0]!, JSON.stringify(saved));
  expect(new DemoDataSource(options).getSnapshot().transfer!.permissions).toEqual([]);
});

it('charges only the permission used for the quote, including boundary revisions', async () => {
  const {writeAccount, readAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const fixture = createDemoFixtures(1700000000000);
  const one = {id: 'one', grantorWalletId: 'user', granteeBotId: 'telegram-1001', maxAmountMinor: 30000, remainingBudgetMinor: 50000, status: 'active' as const, revision: 0};
  const two = {...one, id: 'two', remainingBudgetMinor: 1};
  writeAccount(storage, {revision: 0, balance: fixture.balance, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 0}, permissions: [one, two]}}});
  const source = new DemoDataSource({scenario: 'transfer-denied', storage, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}});
  const input = {recipientId: 'maria', amountMinor: 1000, message: ''};
  const preview = await source.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  expect(await source.sendTransfer({...input, requestId: 'one-transfer', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision})).toMatchObject({status: 'confirmed'});
  expect(readAccount(storage)!.extras!.wallets!.permissions).toEqual([{...one, revision: 1, remainingBudgetMinor: 48995}, two]);
  const account = readAccount(storage)!;
  writeAccount(storage, {...account, revision: account.revision + 1, extras: {...account.extras, wallets: {...account.extras!.wallets!, permissions: [{...one, revision: Number.MAX_SAFE_INTEGER}, two]}}});
  const preview2 = await source.previewTransfer(input);
  if (!preview2.ok) throw new Error('second preview failed');
  expect(await source.sendTransfer({...input, requestId: 'overflow', expectedFeeBps: preview2.quote.feeBps, expectedQuoteRevision: preview2.quote.quoteRevision})).toMatchObject({status: 'rejected'});
  expect(readAccount(storage)!.operations.some((item) => item.id === 'overflow')).toBe(false);
});
