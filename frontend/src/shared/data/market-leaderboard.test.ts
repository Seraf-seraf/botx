import {describe, expect, it} from 'vitest';
import {compareMarketEntries, publishVote, voteScore} from './demo-exchange';

describe('market leaderboard', () => {
  it('uses the Bayesian score and leaves low-count entries last in both directions', () => {
    expect(voteScore(16, 4)).toEqual({numerator: 31, denominator: 9});
    const high = {symbol: 'QST', price: 100, trades: 5, sum: 16, count: 4, tieOrder: 1};
    const low = {...high, symbol: 'MUSE', sum: 10, count: 2};
    expect(compareMarketEntries(high, low, 'votes', 'asc')).toBeLessThan(0);
    expect(compareMarketEntries(high, low, 'votes', 'desc')).toBeLessThan(0);
  });

  it('uses stable symbol order for equal price and trades', () => {
    const qst = {symbol: 'QST', price: 100, trades: 5, sum: 16, count: 4, tieOrder: 1};
    const dice = {...qst, symbol: 'DICE'};
    for (const field of ['price', 'trades'] as const) for (const direction of ['asc', 'desc'] as const) {
      expect(compareMarketEntries(dice, qst, field, direction)).toBeLessThan(0);
    }
  });

  it('replaces an existing vote instead of increasing the count', () => {
    expect(publishVote({sum: 20, count: 5, publishedOwnVote: 5}, 4)).toEqual({sum: 19, count: 5, publishedOwnVote: 4});
    expect(publishVote({sum: 20, count: 5, publishedOwnVote: null}, 4)).toEqual({sum: 24, count: 6, publishedOwnVote: 4});
  });
});

import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readAccount} from './storage';
import type {AccountStorage} from './storage';

it('persists and publishes one vote without changing financial state', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  let now = Date.UTC(2026, 10, 29, 12);
  const make = (): DemoDataSource => new DemoDataSource({storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}});
  let source = make();
  const before = source.getSnapshot();
  expect(await source.saveBotVote('QST', 5)).toEqual({ok: true});
  expect(source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.votes).toMatchObject({ownVote: 5, count: 20, pending: true});
  expect(readAccount(storage)?.extras?.votes).toBeDefined();
  source = make();
  expect(source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.votes?.ownVote).toBe(5);
  now += 900_000;
  source = make();
  expect(source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.votes).toMatchObject({ownVote: 5, count: 21, pending: false});
  expect(await source.saveBotVote('QST', 4)).toEqual({ok: true});
  now += 900_000;
  source = make();
  const after = source.getSnapshot();
  expect(after.quotes.find((quote) => quote.symbol === 'QST')?.votes).toMatchObject({ownVote: 4, count: 21, pending: false});
  expect(after.balance).toBe(before.balance);
  expect(after.holdings).toEqual(before.holdings);
  expect(after.quotes.map(({symbol, price}) => ({symbol, price}))).toEqual(before.quotes.map(({symbol, price}) => ({symbol, price})));
});

it('sorts all three fields in both directions with stable ties', () => {
  const values = [
    {symbol: 'QST', price: 200, trades: 5, sum: 20, count: 5, tieOrder: 2},
    {symbol: 'DICE', price: 100, trades: 10, sum: 24, count: 5, tieOrder: 1},
    {symbol: 'MUSE', price: 50, trades: 0, sum: 10, count: 2, tieOrder: 3},
  ];
  const order = (field: 'price' | 'trades' | 'votes', direction: 'asc' | 'desc'): string[] => [...values].sort((a, b) => compareMarketEntries(a, b, field, direction)).map(({symbol}) => symbol);
  expect(order('price', 'asc')).toEqual(['MUSE', 'DICE', 'QST']);
  expect(order('price', 'desc')).toEqual(['QST', 'DICE', 'MUSE']);
  expect(order('trades', 'asc')).toEqual(['MUSE', 'QST', 'DICE']);
  expect(order('trades', 'desc')).toEqual(['DICE', 'QST', 'MUSE']);
  expect(order('votes', 'asc')).toEqual(['QST', 'DICE', 'MUSE']);
  expect(order('votes', 'desc')).toEqual(['DICE', 'QST', 'MUSE']);
});

it('leaves vote and balance untouched when storage fails', async () => {
  const storage: AccountStorage = {getItem: () => null, setItem: () => { throw new Error('unavailable'); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}});
  const before = source.getSnapshot();
  expect(await source.saveBotVote('QST', 5)).toEqual({ok: false, reason: 'storage'});
  expect(source.getSnapshot()).toBe(before);
  expect(await source.saveBotVote('QST', 6)).toEqual({ok: false, reason: 'invalid'});
});
