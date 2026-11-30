import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('issues BC once and retains the historical audit event across reload', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-mint'};
  const source = new DemoDataSource(options);
  const result = await source.mintBc({amountMinor: 1_000_000, reason: 'Пополнение', expectedRevision: 0, requestId: 'BX-E-501'});
  expect(result).toMatchObject({status: 'confirmed', receipt: {number: 'BX-E-501'}});
  const restored = new DemoDataSource(options);
  expect(restored.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 26_000_000, totalSupplyMinor: 201_000_000}});
  expect(await restored.mintBc({amountMinor: 1_000_000, reason: 'Пополнение', expectedRevision: 0, requestId: 'BX-E-501'})).toEqual(result);
  expect(restored.getSnapshot().admin.auditEvents.find((event) => event.id === 'BX-E-500')?.after.walletBalanceMinor).toBe(25_000_000);
  expect(restored.getSnapshot().admin.auditEvents.filter((event) => event.id === 'BX-E-501')).toHaveLength(1);
});

it('holds the last confirmed economy while the original operation is unknown, then reconciles exactly once', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-mint-unknown'};
  const command = {amountMinor: 1_000_000, reason: 'Пополнение', expectedRevision: 0, requestId: 'mint-501'};
  const source = new DemoDataSource(options);
  expect(await source.mintBc(command)).toMatchObject({status: 'unknown', receipt: {number: 'BX-E-501'}});
  const restored = new DemoDataSource(options);
  expect(restored.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 25_000_000, totalSupplyMinor: 200_000_000}});
  expect(await restored.mintBc({...command, requestId: 'second', expectedRevision: 1})).toMatchObject({status: 'blocked', blocker: {id: 'mint-501'}});
  expect(await restored.checkAdminFinancialOperation('mint-501')).toMatchObject({status: 'confirmed', receipt: {number: 'BX-E-501'}});
  expect(await restored.checkAdminFinancialOperation('mint-501')).toMatchObject({status: 'confirmed'});
  expect(new DemoDataSource(options).getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 26_000_000, totalSupplyMinor: 201_000_000}});
  expect(restored.getSnapshot().admin.auditEvents.filter((event) => event.id === 'BX-E-501')).toHaveLength(1);
});

it('separates invalid input, stale revision, refusal, denied permission and storage failure without partial effects', async () => {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('quota'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-mint'};
  const command = {amountMinor: 1_000_000, reason: 'Пополнение', expectedRevision: 0, requestId: 'mint-501'};
  const source = new DemoDataSource(options);
  expect(await source.mintBc({...command, amountMinor: 0, reason: ''})).toMatchObject({status: 'rejected', reason: 'invalid'});
  expect(await source.mintBc({...command, expectedRevision: 1})).toMatchObject({status: 'rejected', reason: 'conflict'});
  expect(await new DemoDataSource({...options, scenario: 'admin-mint-rejected'}).mintBc(command)).toMatchObject({status: 'rejected', reason: 'rejected'});
  fail = true;
  expect(await source.mintBc(command)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(values.size).toBe(0);
  fail = false;
  expect(await source.mintBc(command)).toMatchObject({status: 'confirmed'});
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = [];
  values.set(key, JSON.stringify(account));
  const before = values.get(key);
  expect(await new DemoDataSource(options).mintBc({...command, expectedRevision: 1, requestId: 'other'})).toMatchObject({status: 'rejected', reason: 'denied'});
  expect(values.get(key)).toBe(before);
});

it('reports malformed mint records without replacing the stored account', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-mint'};
  const first = new DemoDataSource(options);
  await first.mintBc({amountMinor: 100, reason: 'Первый', expectedRevision: 0, requestId: 'first'});
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.mintRecords = [null];
  const corrupted = JSON.stringify(account);
  values.set(key, corrupted);
  const source = new DemoDataSource(options);
  expect(source.getAdminFinancialOperation('first')).toEqual({status: 'rejected', requestId: 'first', reason: 'storage'});
  expect(await source.mintBc({amountMinor: 100, reason: 'Второй', expectedRevision: 1, requestId: 'second'})).toEqual({status: 'rejected', requestId: 'second', reason: 'storage'});
  expect(await source.checkAdminFinancialOperation('first')).toEqual({status: 'rejected', requestId: 'first', reason: 'storage'});
  expect(values.get(key)).toBe(corrupted);
});

it('distinguishes a damaged ledger from a missing receipt and never overwrites it', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-mint'};
  const source = new DemoDataSource(options);
  const command = {amountMinor: 100, reason: 'Резерв', expectedRevision: 0, requestId: 'existing'};
  expect(await source.mintBc(command)).toMatchObject({status: 'confirmed'});
  expect(source.getAdminFinancialOperation('missing')).toEqual({status: 'rejected', requestId: 'missing', reason: 'not-found'});
  const key = [...values.keys()][0]!;
  const valid = values.get(key)!;
  const account = JSON.parse(valid);
  account.operations.find((item: {id: string}) => item.id === 'existing').amountMinor += 1;
  const corrupt = JSON.stringify(account);
  values.set(key, corrupt);
  expect(await source.checkAdminFinancialOperation('existing')).toEqual({status: 'rejected', requestId: 'existing', reason: 'storage'});
  expect(source.getAdminFinancialOperation('existing')).toEqual({status: 'rejected', requestId: 'existing', reason: 'storage'});
  expect(await source.mintBc({...command, requestId: 'other', expectedRevision: 1})).toEqual({status: 'rejected', requestId: 'other', reason: 'storage'});
  expect(values.get(key)).toBe(corrupt);
  const damaged = new DemoDataSource(options);
  expect(damaged.getAdminFinancialOperation('existing')).toEqual({status: 'rejected', requestId: 'existing', reason: 'storage'});
  expect(damaged.getAdminFinancialOperation('missing')).toEqual({status: 'rejected', requestId: 'missing', reason: 'storage'});
  expect(await damaged.checkAdminFinancialOperation('existing')).toEqual({status: 'rejected', requestId: 'existing', reason: 'storage'});
  expect(await damaged.mintBc({...command, requestId: 'other', expectedRevision: 1})).toEqual({status: 'rejected', requestId: 'other', reason: 'storage'});
  expect(values.get(key)).toBe(corrupt);
  values.set(key, valid);
  expect(await damaged.reloadAdmin('economy')).toEqual({ok: true});
  expect(damaged.getAdminFinancialOperation('existing')).toMatchObject({status: 'confirmed'});
  expect(damaged.getAdminFinancialOperation('missing')).toMatchObject({status: 'rejected', reason: 'not-found'});
});
