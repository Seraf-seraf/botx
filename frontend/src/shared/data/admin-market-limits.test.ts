import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {formatBc, formatBcInput} from '../ui/market';

it('saves a limit with audit, detects stale revision, and rejects trades above the limit', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'};
  const source = new DemoDataSource(options);
  expect(source.getSnapshot().admin.markets.find((market) => market.symbol === 'QST')?.maxOrderGrossMinor).toBe(500_000);
  const result = await source.setMarketLimit('QST', 1_000_000, 'Обновление торгового лимита', 0, 'limit-1');
  expect(result).toMatchObject({ok: true, market: {maxOrderGrossMinor: 1_000_000, revision: 1}, event: {id: 'BX-A-211', before: {limitMinor: 500_000}, after: {limitMinor: 1_000_000}}});
  expect(await source.setMarketLimit('QST', 900_000, 'Изменение', 0, 'limit-2')).toMatchObject({ok: false, reason: 'conflict'});
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().admin.markets.find((market) => market.symbol === 'QST')?.maxOrderGrossMinor).toBe(1_000_000);
  const before = reloaded.getSnapshot();
  const quote = before.quotes.find((item) => item.symbol === 'QST')!;
  expect(await reloaded.buy({id: 'over-limit', symbol: 'QST', quantity: Math.floor(1_000_000 / quote.price) + 1, unitPrice: quote.price, feeBps: before.fees.buyBps, quoteRevision: before.quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).toMatchObject({ok: false, reason: 'limit'});
  expect(reloaded.getSnapshot().balance).toBe(before.balance);
});

it('enforces validation, permissions, replay and atomic storage failure', async () => {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('storage'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'};
  const source = new DemoDataSource(options);
  expect(await source.setMarketLimit('QST', 1_000_000, ' ', 0, 'invalid')).toMatchObject({ok: false, reason: 'invalid'});
  expect(await source.setMarketLimit('QST', 0, 'Причина', 0, 'invalid')).toMatchObject({ok: false, reason: 'invalid'});
  const result = await source.setMarketLimit('QST', 1_000_000, 'Причина', 0, 'same');
  expect(await source.setMarketLimit('QST', 1_000_000, 'Причина', 0, 'same')).toEqual(result);
  expect(await source.setMarketLimit('QST', 900_000, 'Причина', 0, 'same')).toMatchObject({ok: false, reason: 'conflict'});
  const before = structuredClone(source.getSnapshot());
  fail = true;
  expect(await source.setMarketLimit('QST', 900_000, 'Причина', 1, 'failure')).toMatchObject({ok: false, reason: 'storage'});
  expect(source.getSnapshot()).toEqual(before);
  fail = false;
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = [];
  values.set(key, JSON.stringify(account));
  const denied = new DemoDataSource(options);
  expect(await denied.setMarketLimit('QST', 900_000, 'Причина', 1, 'denied')).toMatchObject({ok: false, reason: 'denied'});
});

it('checks gross limits on both sides and preserves the limit when market status changes', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'};
  const source = new DemoDataSource(options);
  const quote = source.getSnapshot().quotes.find((item) => item.symbol === 'QST')!;
  const exact = quote.price * 2;
  expect((await source.setMarketLimit('QST', exact, 'Проверка', 0, 'limit')).ok).toBe(true);
  const before = source.getSnapshot();
  expect(await source.sell({id: 'sell-over', symbol: 'QST', quantity: 3, unitPrice: quote.price, feeBps: before.fees.sellBps, quoteRevision: before.quotes.find(({symbol}) => symbol === 'QST')!.execution!.sellRevision})).toMatchObject({ok: false, reason: 'limit'});
  expect(source.getSnapshot().balance).toBe(before.balance);
  expect((await source.sell({id: 'sell-exact', symbol: 'QST', quantity: 2, unitPrice: quote.price, feeBps: before.fees.sellBps, quoteRevision: before.quotes.find(({symbol}) => symbol === 'QST')!.execution!.sellRevision})).ok).toBe(true);
  expect((await source.buy({id: 'buy-exact', symbol: 'QST', quantity: 2, unitPrice: quote.price, feeBps: before.fees.buyBps, quoteRevision: before.quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).ok).toBe(true);
  expect((await source.setMarketStatus('QST', 'paused', 'Проверка', 1, 'pause')).ok).toBe(true);
  expect(new DemoDataSource(options).getSnapshot().admin.markets.find((market) => market.symbol === 'QST')).toMatchObject({status: 'paused', maxOrderGrossMinor: exact, revision: 2});
});

it('returns the original market for a replay even after a later change and reload', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'};
  const source = new DemoDataSource(options);
  const paused = await source.setMarketStatus('QST', 'paused', 'Пауза', 0, 'pause');
  expect((await source.setMarketLimit('QST', 1_000_000, 'Лимит', 1, 'limit')).ok).toBe(true);
  const reloaded = new DemoDataSource(options);
  expect(await reloaded.setMarketStatus('QST', 'paused', 'Пауза', 0, 'pause')).toEqual(paused);
  const resumed = await reloaded.setMarketStatus('QST', 'active', 'Возобновление', 2, 'resume');
  expect(resumed.ok).toBe(true);
  const limited = await reloaded.setMarketLimit('QST', 900_000, 'Новый лимит', 3, 'new-limit');
  expect((await reloaded.setMarketStatus('QST', 'paused', 'Пауза снова', 4, 'pause-again')).ok).toBe(true);
  expect(await new DemoDataSource(options).setMarketLimit('QST', 900_000, 'Новый лимит', 3, 'new-limit')).toEqual(limited);
});

it('rejects a revision that cannot be increased safely without writing', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'};
  const source = new DemoDataSource(options);
  await source.setMarketLimit('QST', 1_000_000, 'Причина', 0, 'seed');
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.markets.find((item: {symbol: string}) => item.symbol === 'QST').revision = Number.MAX_SAFE_INTEGER;
  values.set(key, JSON.stringify(account));
  const reloaded = new DemoDataSource(options);
  const raw = values.get(key);
  expect(await reloaded.setMarketLimit('QST', 2_000_000, 'Причина', Number.MAX_SAFE_INTEGER, 'overflow-limit')).toMatchObject({ok: false});
  expect(await reloaded.setMarketStatus('QST', 'paused', 'Причина', Number.MAX_SAFE_INTEGER, 'overflow-status')).toMatchObject({ok: false});
  expect(values.get(key)).toBe(raw);
  expect(new DemoDataSource(options).getSnapshot().admin.markets.find((item) => item.symbol === 'QST')).toMatchObject({revision: Number.MAX_SAFE_INTEGER, maxOrderGrossMinor: 1_000_000, status: 'active'});
});

it('replays legacy audit events while their resulting revision is current', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-limits'};
  const source = new DemoDataSource(options);
  const original = await source.setMarketStatus('QST', 'paused', 'Пауза', 0, 'legacy');
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  delete account.extras.admin.auditEvents.find((event: {requestId: string}) => event.requestId === 'legacy').resultMarket;
  values.set(key, JSON.stringify(account));
  const legacy = new DemoDataSource(options);
  const replay = await legacy.setMarketStatus('QST', 'paused', 'Пауза', 0, 'legacy');
  expect(replay.ok && original.ok && replay.market).toEqual(original.ok && original.market);
  expect((await legacy.setMarketLimit('QST', 1_000_000, 'Лимит', 1, 'later')).ok).toBe(true);
  expect(await legacy.setMarketStatus('QST', 'paused', 'Пауза', 0, 'legacy')).toMatchObject({ok: false, reason: 'conflict'});
});

it('formats all safe minor units exactly including negative fractions and the maximum', () => {
  expect(formatBc(-1)).toBe('-0,01 BC');
  expect(formatBcInput(8_000_000_000_000_001)).toBe('80000000000000.01');
  expect(formatBc(Number.MAX_SAFE_INTEGER).replace(/\s/g, ' ')).toBe('90 071 992 547 409,91 BC');
});
