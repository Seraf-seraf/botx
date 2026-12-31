import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource, QUOTE_INTERVAL_MS} from './demo-source';
import type {MarketScenario} from './demo-scenarios';

const now = Date.UTC(2026, 11, 9, 14, 3);
function source(scenario: MarketScenario): DemoDataSource {
  const values = new Map<string, string>();
  return new DemoDataSource({scenario, now: () => now, initial: createDemoFixtures, random: () => 0.5,
    storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, schedule: () => () => {}});
}

it('returns the last external quote, its next attempt and neutral modifier without network access', () => {
  const result = source('admin-quotes-fresh').getExternalQuoteSnapshot();
  expect(result).toMatchObject({ok: true, snapshot: {status: 'fresh', lastSuccessAt: now, nextAttemptAt: Date.UTC(2026, 11, 9, 14, 3, 30), btcChangeBps: 350, gramChangeBps: -150, modifier: 1}});
});

it('distinguishes stale external data from absence of a first snapshot', () => {
  const stale = source('admin-quotes-stale').getExternalQuoteSnapshot();
  expect(stale).toMatchObject({ok: true, snapshot: {status: 'stale', btcChangeBps: 350, gramChangeBps: -150, modifier: 1}});
  const unavailable = source('admin-quotes-unavailable').getExternalQuoteSnapshot();
  expect(unavailable).toMatchObject({ok: true, snapshot: {status: 'unavailable', lastSuccessAt: null, btcChangeBps: null, gramChangeBps: null, modifier: 1}});
  expect(source('admin-quotes-stale').getSnapshot().quotes.find(({symbol}) => symbol === 'QST')?.metrics?.dataStatus).toBe('ready');
});

it('provides market totals from one source and rejects unknown markets', () => {
  const data = source('admin-quotes-fresh');
  expect(data.getAdminMarketMetrics('QST')).toMatchObject({ok: true, metrics: {symbol: 'QST', priceMinor: 24_800, basePriceMinor: 14_000, issuedShares: 10_000, reserveShares: 2_500, heldShares: 7_500, capitalizationMinor: 248_000_000, holders: 20, trades24h: 46, uniqueTraders24h: 10}});
  expect(data.getAdminMarketMetrics('STUDY')).toEqual({ok: false, reason: 'not-found'});
});

it('provides a sample price calculation only for QST', () => {
  const data = source('admin-quotes-fresh');
  expect(data.getAdminMarketMetrics('QST')).toMatchObject({ok: true, metrics: {priceFixture: {holders: '0,5806', activity: '1,3846', crypto: '1,0000', accumulatedDemand: '0,0880', demand: '1,0440', strategy: 'V1'}}});
  const other = data.getAdminMarketMetrics('NEKO');
  expect(other.ok && other.metrics.priceFixture).toBeUndefined();
});

it('keeps the last successful snapshot unchanged across repeated failed refreshes', () => {
  let current = now;
  const data = new DemoDataSource({scenario: 'admin-quotes-stale', now: () => current, initial: createDemoFixtures, random: () => 0.5, schedule: () => () => {}});
  const first = data.getExternalQuoteSnapshot();
  expect(first).toMatchObject({ok: true, snapshot: {status: 'stale', lastSuccessAt: Date.UTC(2026, 11, 9, 14, 2, 30), lastAttemptAt: now}});
  current = Date.UTC(2026, 11, 9, 14, 33);
  const second = data.getExternalQuoteSnapshot();
  expect(second).toMatchObject({ok: true, snapshot: {status: 'stale', lastSuccessAt: Date.UTC(2026, 11, 9, 14, 2, 30), lastAttemptAt: current, nextAttemptAt: Date.UTC(2026, 11, 9, 14, 33, 30)}});
});

it('does not present a future fixture operation as the last completed purchase', () => {
  const values = new Map<string, string>();
  const data = new DemoDataSource({scenario: 'admin-quotes-fresh', now: () => now, initial: (at) => {
    const fixture = createDemoFixtures(at);
    const purchase = fixture.operations.find((item) => item.kind === 'buy')!;
    return {...fixture, operations: [{...purchase, id: 'future', date: at + 60_000}, {...purchase, id: 'past', date: at - 60_000}]};
  }, random: () => 0.5, storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, schedule: () => () => {}});
  expect(data.getAdminMarketMetrics('QST')).toMatchObject({ok: true, metrics: {lastBuyAt: now - 60_000}});
});


it('keeps the sample QST price calculation unchanged when the live quote changes', () => {
  let tick = (): void => {};
  let current = now;
  const values = new Map<string, string>();
  const data = new DemoDataSource({now: () => current, initial: createDemoFixtures, random: () => 1, storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, schedule: (callback) => { tick = callback; return () => {}; }});
  data.start();
  data.setActive(true);
  current += QUOTE_INTERVAL_MS;
  tick();
  const result = data.getAdminMarketMetrics('QST');
  expect(result.ok && result.metrics.priceMinor).not.toBe(24_800);
  expect(result).toMatchObject({ok: true, metrics: {priceFixture: {priceMinor: 24_800, basePriceMinor: 14_000, holders: '0,5806', demand: '1,0440'}}});
  data.stop();
});
