import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('saves a future registration setting with one audit event and preserves balances and history', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-initial-balance'};
  const source = new DemoDataSource(options);
  const before = source.getSnapshot();
  expect(before.admin.initialBalance).toEqual({amountMinor: 5_000_000, revision: 0});
  const result = await source.setInitialBalance(6_000_000, 'Обновление условий регистрации', 0, 'initial-1');
  expect(result).toMatchObject({ok: true, setting: {amountMinor: 6_000_000, revision: 1}, event: {id: 'BX-A-212'}});
  expect(source.getSnapshot().balance).toEqual(before.balance);
  expect(source.getSnapshot().wallets).toEqual(before.wallets);
  expect(source.getSnapshot().operations).toEqual(before.operations);
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().admin.initialBalance).toEqual({amountMinor: 6_000_000, revision: 1});
  expect(reloaded.getSnapshot().admin.auditEvents).toHaveLength(before.admin.auditEvents.length + 1);
  expect(await reloaded.setInitialBalance(6_000_000, 'Обновление условий регистрации', 0, 'initial-1')).toEqual(result);
});

it('rejects invalid values, conflicting revisions and reused request IDs without writing', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-initial-balance'};
  const source = new DemoDataSource(options);
  for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(await source.setInitialBalance(amount, 'reason', 0, 'id')).toEqual({ok: false, reason: 'invalid'});
  expect(await source.setInitialBalance(1, ' ', 0, 'id')).toEqual({ok: false, reason: 'invalid'});
  expect(await source.setInitialBalance(1, 'reason', 0, '')).toEqual({ok: false, reason: 'invalid'});
  expect(values.size).toBe(0);
  expect(source.getSnapshot().admin.initialBalance).toEqual({amountMinor: 5_000_000, revision: 0});
  expect(await source.setInitialBalance(15_000, 'reason', 0, 'id')).toMatchObject({ok: true});
  const saved = [...values.values()][0];
  expect(await source.setInitialBalance(16_000, 'reason', 0, 'other')).toEqual({ok: false, reason: 'conflict'});
  expect(await source.setInitialBalance(16_000, 'reason', 0, 'id')).toEqual({ok: false, reason: 'conflict'});
  expect([...values.values()][0]).toBe(saved);
  expect(await source.setInitialBalance(1, 'next', 1, 'next')).toMatchObject({ok: true, setting: {amountMinor: 1, revision: 2}});
  expect(await source.setInitialBalance(Number.MAX_SAFE_INTEGER, 'max', 2, 'max')).toMatchObject({ok: true});
});

it('denies missing or insufficient authority and keeps the last committed state on storage failure', async () => {
  const {STORAGE_KEY, writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('quota'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-initial-balance'};
  const source = new DemoDataSource(options);
  fail = true;
  expect(await source.setInitialBalance(15_000, 'reason', 0, 'id')).toEqual({ok: false, reason: 'storage'});
  expect(source.getSnapshot().admin.initialBalance).toEqual({amountMinor: 5_000_000, revision: 0});
  expect(values.size).toBe(0);
  fail = false;
  expect(await source.setInitialBalance(15_000, 'reason', 0, 'id')).toMatchObject({ok: true});
  const account = JSON.parse(values.get(STORAGE_KEY)!);
  account.extras.admin.context.permissions = [];
  writeAccount(storage, account);
  const before = values.get(STORAGE_KEY);
  expect(await new DemoDataSource(options).setInitialBalance(20_000, 'reason', 1, 'id2')).toEqual({ok: false, reason: 'denied'});
  expect(values.get(STORAGE_KEY)).toBe(before);
  delete account.extras.admin;
  writeAccount(storage, account);
  expect(await new DemoDataSource(options).setInitialBalance(20_000, 'reason', 1, 'id2')).toEqual({ok: false, reason: 'denied'});
});

it('isolates the named scenario and rejects stale writers while preserving a prior retry result', async () => {
  const {readScenario} = await import('./demo-scenarios');
  expect(readScenario(new URL('https://example.test/?scenario=admin-initial-balance&session=one#/admin/economy/initial-balance'))).toBe('admin-initial-balance');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-initial-balance'};
  const first = new DemoDataSource(options);
  const stale = new DemoDataSource(options);
  const result = await first.setInitialBalance(15_000, 'first', 0, 'one');
  expect(await stale.setInitialBalance(20_000, 'stale', 0, 'two')).toEqual({ok: false, reason: 'conflict'});
  expect(await stale.setInitialBalance(20_000, 'second', 1, 'two')).toMatchObject({ok: true});
  expect(await first.setInitialBalance(15_000, 'first', 0, 'one')).toEqual(result);
  expect(first.getSnapshot().admin.initialBalance).toEqual({amountMinor: 20_000, revision: 2});
});
