import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('finds stable identities and reads linked wallet and connection data', () => {
  const source = new DemoDataSource({initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-identities'});
  expect(source.searchAdminIdentities('seraf', 'user')).toMatchObject({ok: true, identities: [{id: 'U-104'}]});
  expect(source.getAdminIdentity('user', 'U-104')).toMatchObject({ok: true, identity: {availableMinor: 328000, blockedMinor: 12000}});
  expect(source.searchAdminIdentities('@quest_bot', 'bot')).toMatchObject({ok: true, identities: [{id: 'telegram-1001'}]});
  expect(source.getAdminIdentity('bot', 'telegram-1001')).toMatchObject({ok: true, identity: {telegramId: '6812345678', availableMinor: 1250000, ownerId: 'U-208'}});
  expect(source.getAdminIdentity('owner', 'U-208')).toMatchObject({ok: true, identity: {name: 'Алексей Морозов'}});
  expect(source.getAdminIdentity('connection', 'telegram-1001')).toMatchObject({ok: true, identity: {transport: ['HTTP API', 'MCP'], permissions: {balance: 'read', payments: true, rewards: 'bot-wallet'}}});
  expect(source.getAdminIdentity('user', '@seraf')).toMatchObject({ok: false, reason: 'not-found'});
});

it('reads current wallet state after a transfer and reload without changing audit history', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-identities'};
  const source = new DemoDataSource(options);
  const audit = structuredClone(source.getSnapshot().admin.auditEvents);
  const result = await source.executeWalletOperation({requestId: 'identity-test', kind: 'transfer', initiatorId: 'user', sourceWalletId: 'user', destinationWalletId: 'bot', amountMinor: 100, feeMinor: 0});
  expect(result.ok).toBe(true);
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getAdminIdentity('user', 'U-104')).toMatchObject({ok: true, identity: {availableMinor: 327900}});
  expect(reloaded.getSnapshot().admin.auditEvents).toEqual(audit);
  const before = structuredClone(reloaded.getSnapshot());
  reloaded.searchAdminIdentities('no such user', 'user');
  expect(reloaded.getSnapshot()).toEqual(before);
});

it('does not expose identities without users permission and preserves loading state', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-identities'};
  const source = new DemoDataSource(options);
  await source.setMarketStatus('QST', 'paused', 'Проверка', 0, 'seed');
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = ['economy'];
  values.set(key, JSON.stringify(account));
  const denied = new DemoDataSource(options);
  expect(denied.searchAdminIdentities('Seraf', 'user')).toEqual({ok: false, reason: 'denied'});
  expect(denied.getAdminIdentity('bot', 'telegram-1001')).toEqual({ok: false, reason: 'denied'});
  const loading = new DemoDataSource({initial: createDemoFixtures, now: options.now, random: options.random, schedule: options.schedule, scenario: 'admin-shell-states'});
  expect(loading.searchAdminIdentities('', 'user')).toEqual({ok: false, reason: 'loading'});
});

it('finds each registry bot by stable ID without inventing connection permissions', () => {
  const source = new DemoDataSource({initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-identities'});
  expect(source.searchAdminIdentities('study', 'bot')).toMatchObject({ok: true, identities: [{id: 'telegram-1002', name: 'StudyBot', username: '@study_helper_bot'}]});
  expect(source.getAdminIdentity('bot', 'telegram-1002')).toMatchObject({ok: true, identity: {id: 'telegram-1002', ownerId: 'U-208'}});
  expect(source.getAdminIdentity('connection', 'telegram-1002')).toEqual({ok: false, reason: 'not-found'});
});
