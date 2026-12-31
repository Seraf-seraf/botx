import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {writeAccount} from './storage';

it('sets default fees and initial balance for a new session without changing the seeded trader balance', () => {
  const storage = {getItem: (): null => null, setItem: (): void => {}};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => 0, random: () => 0.5, schedule: () => () => {}});
  expect(source.getSnapshot().fees).toMatchObject({buyBps: 1000, sellBps: 1000, transferBps: 50, serviceBps: 50});
  expect(source.getSnapshot().admin.initialBalance).toEqual({amountMinor: 5_000_000, revision: 0});
  expect(source.getSnapshot().balance).toBe(328_000);
});

it('retains explicitly saved legacy fees and initial balance on reload', () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  writeAccount(storage, {revision: 2, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {fees: {buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}, admin: {context: {actorId: 'admin', permissions: ['economy']}, initialBalance: {amountMinor: 10_000, revision: 3}}}});
  const before = [...values.values()][0];
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => 0, random: () => 0.5, schedule: () => () => {}});
  expect(source.getSnapshot().fees).toMatchObject({buyBps: 500, sellBps: 500});
  expect(source.getSnapshot().admin.initialBalance).toEqual({amountMinor: 10_000, revision: 3});
  expect(source.getSnapshot().balance).toBe(12345);
  expect([...values.values()][0]).toBe(before);
});

it('saves the global gross limit once, persists it and rejects stale or invalid changes', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}};
  const first = new DemoDataSource(options);
  expect(first.getGlobalTradeLimit()).toEqual({ok: true, setting: null});
  expect(await first.setGlobalTradeLimit(0, 'reason', 0, 'invalid')).toEqual({ok: false, reason: 'invalid'});
  const result = await first.setGlobalTradeLimit(1_000_000, 'Обновление лимита', 0, 'limit-1');
  expect(result).toMatchObject({ok: true, setting: {amountMinor: 1_000_000, revision: 1}, event: {action: 'global-trading-limit'}});
  const second = new DemoDataSource(options);
  expect(second.getGlobalTradeLimit()).toEqual({ok: true, setting: {amountMinor: 1_000_000, revision: 1}});
  expect(await second.setGlobalTradeLimit(1_000_000, 'Обновление лимита', 0, 'limit-1')).toEqual(result);
  const saved = [...values.values()][0];
  expect(await second.setGlobalTradeLimit(2_000_000, 'Обновление лимита', 0, 'stale')).toEqual({ok: false, reason: 'conflict'});
  expect([...values.values()][0]).toBe(saved);
});

it('enforces the saved global gross limit on new trades', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource(options);
  expect(await source.setGlobalTradeLimit(20_000, 'Лимит', 0, 'limit')).toMatchObject({ok: true});
  expect(await source.buy({id: 'purchase', symbol: 'QST', quantity: 1, unitPrice: 24_800, feeBps: 1000, quoteRevision: source.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).toEqual({ok: false, reason: 'limit'});
});

it('fails closed on a malformed saved limit without overwriting the account', async () => {
  const {STORAGE_KEY} = await import('./storage');
  const raw = JSON.stringify({version: 2, revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin', permissions: ['economy']}, globalTradeLimit: {amountMinor: -1, revision: 1}}}});
  const values = new Map([[STORAGE_KEY, raw]]);
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  expect(source.getGlobalTradeLimit()).toEqual({ok: false, reason: 'storage'});
  expect(await source.setGlobalTradeLimit(100, 'reason', 0, 'id')).toEqual({ok: false, reason: 'storage'});
  expect(values.get(STORAGE_KEY)).toBe(raw);
});

it('creates the initial system reserve atomically and replays the original request', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-reserve-unconfigured'};
  const source = new DemoDataSource(options);
  const revision = source.getSnapshot().accountRevision;
  if (revision === undefined) throw new Error('Revision unavailable');
  const before = source.getEconomyView();
  if (!before.ok) throw new Error('Economy unavailable');
  const command = {amountMinor: 25_000_000, reason: 'Подготовка', expectedRevision: revision, requestId: 'reserve-1'};
  const result = await source.setupReserve(command);
  expect(result).toMatchObject({status: 'confirmed', receipt: {input: command}});
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getReserveSetup()).toMatchObject({ok: true, setup: {initialReserveMinor: 25_000_000, requestId: 'reserve-1'}});
  expect(reloaded.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: before.view.systemWalletMinor + command.amountMinor}});
  expect(await reloaded.setupReserve(command)).toEqual(result);
  expect(await reloaded.setupReserve({...command, requestId: 'reserve-2'})).toMatchObject({status: 'rejected', reason: 'conflict'});
});

it('reconciles an unknown reserve setup after reload without another emission', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource({...options, scenario: 'admin-reserve-unknown'});
  const revision = source.getSnapshot().accountRevision;
  if (revision === undefined) throw new Error('Revision unavailable');
  const command = {amountMinor: 25_000_000, reason: 'Подготовка', expectedRevision: revision, requestId: 'reserve-unknown'};
  expect(await source.setupReserve(command)).toMatchObject({status: 'unknown'});
  const restored = new DemoDataSource({...options, scenario: 'admin-reserve-unknown'});
  expect(await restored.setupReserve(command)).toMatchObject({status: 'unknown'});
  expect(await restored.checkAdminFinancialOperation(command.requestId)).toMatchObject({status: 'confirmed'});
  const after = new DemoDataSource(options);
  expect(after.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 25_000_000}});
  expect(after.getSnapshot().operations.filter((item) => item.id === command.requestId)).toHaveLength(1);
});

it('does not create reserve state or ledger entries if storage fails', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (): void => { throw new Error('quota'); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-reserve-unconfigured'});
  const revision = source.getSnapshot().accountRevision;
  if (revision === undefined) throw new Error('Revision unavailable');
  const before = source.getEconomyView();
  expect(await source.setupReserve({amountMinor: 25_000_000, reason: 'Подготовка', expectedRevision: revision, requestId: 'fail'})).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(source.getEconomyView()).toEqual(before);
  expect(source.getReserveSetup()).toEqual({ok: true, setup: null});
  expect(values.size).toBe(0);
});

it('enforces the smaller gross limit regardless of whether it is global or market-specific', async () => {
  for (const [marketLimit, globalLimit] of [[24_800, 49_600], [49_600, 24_800]] as const) {
    const values = new Map<string, string>();
    const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
    const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'});
    expect(await source.setMarketLimit('QST', marketLimit, 'Лимит рынка', 0, 'market')).toMatchObject({ok: true});
    expect(await source.setGlobalTradeLimit(globalLimit, 'Общий лимит', 0, 'global')).toMatchObject({ok: true});
    expect(await source.buy({id: 'above', symbol: 'QST', quantity: 2, unitPrice: 24_800, feeBps: 1000, quoteRevision: source.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).toEqual({ok: false, reason: 'limit'});
    expect(await source.buy({id: 'equal', symbol: 'QST', quantity: 1, unitPrice: 24_800, feeBps: 1000, quoteRevision: source.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).toMatchObject({ok: true});
  }
});


it('keeps the previous implicit initial-balance default for existing v1 and v2 accounts', () => {
  for (const [version, key] of [[1, 'botx.demo.v1'], [2, 'botx.demo.v2']] as const) {
    const raw = JSON.stringify({version, revision: 1, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'admin', permissions: ['economy']}}}});
    const values = new Map<string, string>([[key, raw]]);
    const storage = {getItem: (name: string): string | null => values.get(name) ?? null, setItem: (name: string, value: string): void => { values.set(name, value); }};
    const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => 0, random: () => 0.5, schedule: () => () => {}});
    expect(source.getSnapshot().admin.initialBalance).toEqual({amountMinor: 10_000, revision: 0});
    expect(source.getSnapshot().balance).toBe(12345);
    expect(source.getSnapshot().fees).toMatchObject({buyBps: 500, sellBps: 500});
    expect(values.get(key)).toBe(raw);
  }
});


it('does not assume that a pre-existing funded system wallet is unconfigured', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  expect(source.getReserveSetup()).toEqual({ok: false, reason: 'unknown'});
  expect(await source.setupReserve({amountMinor: 25_000_000, reason: 'Повтор', expectedRevision: 0, requestId: 'legacy'})).toMatchObject({status: 'rejected'});
  expect(values.size).toBe(0);
});

it('uses the same system wallet for initial reserve, further emission and adjustment', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-reserve-unconfigured'};
  const source = new DemoDataSource(options);
  expect(await source.setupReserve({amountMinor: 25_000_000, reason: 'Запуск', expectedRevision: 0, requestId: 'reserve'})).toMatchObject({status: 'confirmed'});
  expect(await source.mintBc({amountMinor: 1_000_000, reason: 'Пополнение', expectedRevision: 1, requestId: 'mint'})).toMatchObject({status: 'confirmed'});
  expect(await source.adjustUserBalance({recipientId: 'U-104', amountMinor: 10_000, reason: 'Корректировка', expectedRevision: 2, requestId: 'adjust'})).toMatchObject({status: 'confirmed'});
  const restored = new DemoDataSource(options);
  expect(restored.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 25_990_000}});
  expect(restored.getReserveSetup()).toMatchObject({ok: true, setup: {initialReserveMinor: 25_000_000}});
});

it('refuses reserve operations without economy access and with missing setup metadata', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-reserve-unconfigured'};
  const source = new DemoDataSource(options);
  expect(await source.setupReserve({amountMinor: 25_000_000, reason: 'Запуск', expectedRevision: 0, requestId: 'reserve'})).toMatchObject({status: 'confirmed'});
  const key = [...values.keys()][0]!;
  const saved = JSON.parse(values.get(key)!);
  const denied = structuredClone(saved);
  denied.extras.admin.context.permissions = [];
  values.set(key, JSON.stringify(denied));
  const restricted = new DemoDataSource(options);
  expect(restricted.getReserveSetup()).toEqual({ok: false, reason: 'denied'});
  expect(await restricted.setupReserve({amountMinor: 100, reason: 'Попытка', expectedRevision: 1, requestId: 'denied'})).toMatchObject({status: 'rejected', reason: 'denied'});
  delete saved.extras.admin.reserveSetup;
  const broken = JSON.stringify(saved);
  values.set(key, broken);
  const restored = new DemoDataSource(options);
  expect(restored.getReserveSetup()).toEqual({ok: false, reason: 'storage'});
  expect(await restored.setupReserve({amountMinor: 100, reason: 'Попытка', expectedRevision: 1, requestId: 'duplicate'})).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(values.get(key)).toBe(broken);
});
