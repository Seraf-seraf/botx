import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('reads the economy from the canonical wallet and separate historical aggregates without writes', () => {
  let writes = 0;
  const storage = {getItem: (): string | null => null, setItem: (): void => { writes++; }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'});
  const result = source.getEconomyView();
  expect(result).toMatchObject({ok: true, view: {totalSupplyMinor: 200_000_000, systemWalletMinor: 25_000_000, turnover: {buyMinor: 12_400_000, sellMinor: 6_050_000, tradeFeesMinor: 922_500, transferVolumeMinor: 3_500_000, transferFeesMinor: 17_500, tradeTotalMinor: 18_450_000, feesTotalMinor: 940_000}, reserves: [{symbol: 'QST', shares: 2_500, priceMinor: 24_800, issuedShares: 10_000, capitalizationMinor: 248_000_000}], transferFeeBps: 50}});
  if (!result.ok) throw new Error('Economy unavailable');
  expect(result.view.reserves[0]).not.toHaveProperty('bcMinor');
  expect(result.view.turnover.reserves[0]).not.toHaveProperty('bcMinor');
  expect(writes).toBe(0);
});

it('reflects a persisted wallet operation and keeps the historical period unchanged after reload', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'};
  const source = new DemoDataSource(options);
  expect(await source.executeWalletOperation({requestId: 'economy-test', kind: 'transfer', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: 'system', amountMinor: 1000, feeMinor: 5})).toMatchObject({ok: true});
  const restored = new DemoDataSource(options);
  expect(restored.getEconomyView()).toMatchObject({ok: true, view: {totalSupplyMinor: 200_000_000, systemWalletMinor: 25_001_005, turnover: {tradeTotalMinor: 18_450_000, feesTotalMinor: 940_000}}});
});

it('reads legacy market records without treating their old BC field as a second reserve', async () => {
  const {STORAGE_KEY, writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  writeAccount(storage, {revision: 2, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {
    admin: {context: {actorId: 'admin', permissions: ['economy']}, economy: {asOf: 0, buyMinor: 0, sellMinor: 0, tradeFeesMinor: 0, transferVolumeMinor: 0, transferFeesMinor: 0, reserves: [{symbol: 'QST', name: 'QuestBot', bcMinor: 3000, shares: 2, priceMinor: 100, issuedShares: 10}]}},
    wallets: {totalSupply: 5000, balances: {system: 345}},
  }});
  const before = values.get(STORAGE_KEY);
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => 0, random: () => 0.5, schedule: () => () => {}});
  const result = source.getEconomyView();
  expect(result).toMatchObject({ok: true, view: {systemWalletMinor: 345, reserves: [{symbol: 'QST', shares: 2}]}});
  if (!result.ok) throw new Error('Economy unavailable');
  expect(result.view.reserves[0]).not.toHaveProperty('bcMinor');
  expect(values.get(STORAGE_KEY)).toBe(before);
});

it('distinguishes missing data, denied access, corrupted accounts and overflowing aggregates', async () => {
  const {STORAGE_KEY, writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'};
  const source = new DemoDataSource(options);
  await source.executeWalletOperation({requestId: 'save-economy', kind: 'transfer', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: 'system', amountMinor: 1000, feeMinor: 5});
  const valid = values.get(STORAGE_KEY)!;
  const account = JSON.parse(valid);
  account.extras.admin.context.permissions = [];
  values.set(STORAGE_KEY, JSON.stringify(account));
  expect(new DemoDataSource(options).getEconomyView()).toEqual({ok: false, reason: 'denied'});
  account.extras.admin.context.permissions = ['economy'];
  account.extras.admin.economy.buyMinor = Number.MAX_SAFE_INTEGER;
  values.set(STORAGE_KEY, JSON.stringify(account));
  expect(new DemoDataSource(options).getEconomyView()).toEqual({ok: false, reason: 'error'});
  delete account.extras.admin.economy;
  writeAccount(storage, account);
  expect(new DemoDataSource(options).getEconomyView()).toEqual({ok: false, reason: 'empty'});
  const broken = '{broken';
  values.set(STORAGE_KEY, broken);
  const damaged = new DemoDataSource(options);
  expect(damaged.getEconomyView()).toEqual({ok: false, reason: 'error'});
  expect(values.get(STORAGE_KEY)).toBe(broken);
  values.set(STORAGE_KEY, valid);
  expect(await damaged.reloadAdmin('economy')).toEqual({ok: true});
  expect(damaged.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 25_001_005}});
});

it('provides initial economy for a fresh ordinary account without replacing an existing account', async () => {
  const {writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}};
  expect(new DemoDataSource(options).getEconomyView()).toMatchObject({ok: true, view: {totalSupplyMinor: 200_000_000, systemWalletMinor: 25_000_000}});
  writeAccount(storage, {revision: 2, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin', permissions: ['economy']}}, wallets: {totalSupply: null, balances: {system: 345}}}});
  const before = [...values.values()][0];
  const existing = new DemoDataSource(options);
  expect(existing.getEconomyView()).toEqual({ok: false, reason: 'empty'});
  expect(existing.getSnapshot().balance).toBe(12345);
  expect([...values.values()][0]).toBe(before);
});

it('denies a valid old account with no admin context without changing storage', async () => {
  const {STORAGE_KEY} = await import('./storage');
  const raw = JSON.stringify({version: 2, revision: 0, balance: 12345, holdings: {}, operations: [], claimedOn: null});
  const storage = {getItem: (key: string): string | null => key === STORAGE_KEY ? raw : null, setItem: (): void => { throw new Error('unexpected write'); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'});
  expect(source.getEconomyView()).toEqual({ok: false, reason: 'denied'});
  expect(storage.getItem(STORAGE_KEY)).toBe(raw);
});

it('validates the date range before exposing historical values', async () => {
  const {STORAGE_KEY} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'};
  const source = new DemoDataSource(options);
  await source.claimBonus();
  const account = JSON.parse(values.get(STORAGE_KEY)!);
  for (const [asOf, reason] of [[8_640_000_000_000_000, true], [8_640_000_000_000_001, false], [Number.MAX_SAFE_INTEGER, false]] as const) {
    account.extras.admin.economy.asOf = asOf;
    const raw = JSON.stringify(account);
    values.set(STORAGE_KEY, raw);
    const result = new DemoDataSource(options).getEconomyView();
    expect(result.ok).toBe(reason);
    if (!reason) expect(result).toEqual({ok: false, reason: 'error'});
    expect(values.get(STORAGE_KEY)).toBe(raw);
  }
});

it('atomically reflects a bonus in supply and balance, including reload and write failure', async () => {
  const {STORAGE_KEY} = await import('./storage');
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('quota'); values.set(key, value); }};
  let now = Date.UTC(2026, 10, 29, 8);
  const options = {storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'};
  const source = new DemoDataSource(options);
  const balance = source.getSnapshot().balance;
  expect(await source.claimBonus()).toMatchObject({ok: true});
  expect(source.getSnapshot().balance).toBe(balance + 10_000);
  expect(new DemoDataSource(options).getEconomyView()).toMatchObject({ok: true, view: {totalSupplyMinor: 200_010_000}});
  const before = values.get(STORAGE_KEY);
  now += 86_400_000;
  fail = true;
  expect(await source.claimBonus()).toEqual({ok: false, reason: 'storage'});
  expect(values.get(STORAGE_KEY)).toBe(before);
  expect(source.getSnapshot().balance).toBe(balance + 10_000);
  expect(source.getEconomyView()).toMatchObject({ok: true, view: {totalSupplyMinor: 200_010_000}});
  fail = false;
  expect(await source.claimBonus()).toMatchObject({ok: true});
  expect(new DemoDataSource(options).getEconomyView()).toMatchObject({ok: true, view: {totalSupplyMinor: 200_020_000}});
});

it('preserves unknown supply and rejects bonus supply overflow without partial effects', async () => {
  const {STORAGE_KEY, writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-economy'};
  const account = {revision: 0, balance: 20000, holdings: {}, operations: [], claimedOn: null, extras: {wallets: {totalSupply: null as number | null, balances: {system: 345}}}};
  writeAccount(storage, account);
  const unknown = new DemoDataSource(options);
  expect(await unknown.claimBonus()).toMatchObject({ok: true});
  expect(JSON.parse(values.get(STORAGE_KEY)!).extras.wallets.totalSupply).toBeNull();
  account.extras.wallets.totalSupply = Number.MAX_SAFE_INTEGER - 10_000;
  writeAccount(storage, account);
  expect(await new DemoDataSource(options).claimBonus()).toMatchObject({ok: true});
  expect(JSON.parse(values.get(STORAGE_KEY)!).extras.wallets.totalSupply).toBe(Number.MAX_SAFE_INTEGER);
  account.extras.wallets.totalSupply = Number.MAX_SAFE_INTEGER - 9_999;
  writeAccount(storage, account);
  const before = values.get(STORAGE_KEY);
  const overflowing = new DemoDataSource(options);
  expect(await overflowing.claimBonus()).toEqual({ok: false, reason: 'invalid'});
  expect(values.get(STORAGE_KEY)).toBe(before);
  expect(overflowing.getSnapshot().balance).toBe(20000);
});
