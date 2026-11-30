import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readAccount, writeAccount} from './storage';
import type {AccountStorage} from './storage';

it('keeps loading, empty, error and denied distinct and retries the selected resource', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}, scenario: 'admin-shell-states'});
  expect(source.getSnapshot().admin.resources).toMatchObject({listings: 'empty', users: 'loading', economy: 'error'});
  const retry = source.reloadAdmin('economy');
  expect(source.getSnapshot().admin.resources.economy).toBe('loading');
  expect(await retry).toEqual({ok: true});
  expect(source.getSnapshot().admin.resources).toMatchObject({listings: 'empty', users: 'loading', economy: 'ready'});
});

it('reads a legacy account without losing its data or silently granting a saved restricted context', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const old = {revision: 3, balance: 12345, holdings: {}, operations: [], claimedOn: null};
  writeAccount(storage, old);
  const options = {storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource(options);
  expect(source.getSnapshot().admin.context.actorId).toBeTruthy();
  expect(await source.reloadAdmin('listings')).toEqual({ok: true});
  expect(readAccount(storage)).toMatchObject(old);
  writeAccount(storage, {...old, extras: {admin: {context: {actorId: 'limited', permissions: []}}}});
  const restricted = new DemoDataSource(options);
  expect(await restricted.reloadAdmin('listings')).toEqual({ok: false, reason: 'denied'});
  expect(restricted.getSnapshot().admin.resources.listings).toBe('denied');
  expect(readAccount(storage)).toMatchObject({balance: 12345, revision: 3});
});

it('keeps a failed read distinct and recovers without changing unrelated account data', async () => {
  let fail = true;
  const storage: AccountStorage = {getItem: () => { if (fail) throw new Error('unavailable'); return null; }, setItem: () => {}};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}});
  const balance = source.getSnapshot().balance;
  expect(await source.reloadAdmin('economy')).toEqual({ok: false, reason: 'error'});
  expect(source.getSnapshot().admin.resources.economy).toBe('error');
  fail = false;
  expect(await source.reloadAdmin('economy')).toEqual({ok: true});
  expect(source.getSnapshot().balance).toBe(balance);
});
