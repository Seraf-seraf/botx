import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('pauses and resumes QST atomically while retaining assets and rejecting new trades', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-lifecycle'});
  const before = source.getSnapshot();
  const paused = await source.setMarketStatus('QST', 'paused', 'Проверка рыночных условий', 0, 'pause-1');
  expect(paused).toMatchObject({ok: true, market: {status: 'paused', revision: 1}, event: {id: 'BX-A-210'}});
  expect(source.getSnapshot().holdings).toEqual(before.holdings);
  expect(source.getSnapshot().operations).toEqual(before.operations);
  const qst = source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')!;
  expect(qst.tradingStatus).toBe('paused');
  expect((await source.buy({id: 'new-buy', symbol: 'QST', quantity: 1, unitPrice: qst.price, feeBps: before.fees.buyBps})).ok).toBe(false);
  expect((await source.sell({id: 'new-sell', symbol: 'QST', quantity: 1, unitPrice: qst.price, feeBps: before.fees.sellBps})).ok).toBe(false);
  expect(await source.setMarketStatus('QST', 'active', ' ', 1, 'invalid')).toMatchObject({ok: false, reason: 'invalid'});
  expect(await source.setMarketStatus('QST', 'active', 'Проверка завершена', 1, 'resume-1')).toMatchObject({ok: true, market: {status: 'active', revision: 2}, event: {id: 'BX-A-213'}});
  expect(source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.tradingStatus).toBe('active');
  expect((await source.buy({id: 'after-resume', symbol: 'QST', quantity: 1, unitPrice: qst.price, feeBps: before.fees.buyBps, quoteRevision: source.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).ok).toBe(true);
});

it('enforces permissions, revisions, replay and atomic storage failure across reloads', async () => {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('unavailable'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-market-lifecycle'};
  const source = new DemoDataSource(options);
  const first = await source.setMarketStatus('QST', 'paused', 'Проверка', 0, 'request-1');
  expect(first.ok).toBe(true);
  expect(await source.setMarketStatus('QST', 'paused', 'Проверка', 0, 'request-1')).toEqual(first);
  expect(await source.setMarketStatus('QST', 'active', 'Проверка', 0, 'request-2')).toMatchObject({ok: false, reason: 'conflict'});
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.tradingStatus).toBe('paused');
  expect(reloaded.getSnapshot().admin.auditEvents.filter((event) => event.requestId === 'request-1')).toHaveLength(1);
  const before = structuredClone(reloaded.getSnapshot());
  fail = true;
  expect(await reloaded.setMarketStatus('QST', 'active', 'Готово', 1, 'request-3')).toMatchObject({ok: false, reason: 'storage'});
  expect(reloaded.getSnapshot()).toEqual(before);
  fail = false;
  const rawKey = [...values.keys()][0]!;
  const account = JSON.parse(values.get(rawKey)!);
  account.extras.admin.context.permissions = [];
  values.set(rawKey, JSON.stringify(account));
  const denied = new DemoDataSource(options);
  expect(await denied.setMarketStatus('QST', 'active', 'Готово', 1, 'request-4')).toMatchObject({ok: false, reason: 'denied'});
});

it('preserves the status of a newly listed market across reload and rejects both trade sides', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-listed-owner'};
  const source = new DemoDataSource(options);
  expect(source.getSnapshot().admin.markets.find((market) => market.symbol === 'STUDY')).toMatchObject({status: 'active', revision: 0});
  const other = source.getSnapshot().admin.markets.find((market) => market.symbol === 'QST');
  expect(await source.setMarketStatus('STUDY', 'paused', 'Проверка', 0, 'study-pause')).toMatchObject({ok: true});
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().admin.markets.find((market) => market.symbol === 'STUDY')).toMatchObject({status: 'paused', revision: 1});
  expect(reloaded.getSnapshot().admin.markets.find((market) => market.symbol === 'QST')).toEqual(other);
  const quote = reloaded.getSnapshot().quotes.find((item) => item.symbol === 'STUDY')!;
  expect(quote.tradingStatus).toBe('paused');
  expect(await reloaded.buy({id: 'study-buy', symbol: 'STUDY', quantity: 1, unitPrice: quote.price, feeBps: reloaded.getSnapshot().fees.buyBps})).toMatchObject({ok: false});
  expect(await reloaded.sell({id: 'study-sell', symbol: 'STUDY', quantity: 1, unitPrice: quote.price, feeBps: reloaded.getSnapshot().fees.sellBps})).toMatchObject({ok: false});
  expect(await reloaded.setMarketStatus('STUDY', 'active', 'Проверка завершена', 1, 'study-resume')).toMatchObject({ok: true});
  expect((await reloaded.buy({id: 'study-buy-2', symbol: 'STUDY', quantity: 1, unitPrice: quote.price, feeBps: reloaded.getSnapshot().fees.buyBps, quoteRevision: reloaded.getSnapshot().quotes.find(({symbol}) => symbol === 'STUDY')!.execution!.buyRevision})).ok).toBe(true);
  expect((await reloaded.sell({id: 'study-sell-2', symbol: 'STUDY', quantity: 1, unitPrice: quote.price, feeBps: reloaded.getSnapshot().fees.sellBps, quoteRevision: reloaded.getSnapshot().quotes.find(({symbol}) => symbol === 'STUDY')!.execution!.sellRevision})).ok).toBe(true);
});
