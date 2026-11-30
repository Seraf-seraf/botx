import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readScenario} from './demo-scenarios';
import {STORAGE_KEY, writeAccount} from './storage';

function setup() {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('quota'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8, 50), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-reward-limit'};
  return {values, storage, options, source: new DemoDataSource(options), setFail: (value: boolean): void => { fail = value; }};
}

it('saves the shared budget atomically and preserves issued rewards and wallets across reload and retry', async () => {
  const {source, options} = setup();
  expect(readScenario(new URL('https://example.test/?scenario=admin-reward-limit&session=one#/admin/bots/telegram-1001/reward-limit'))).toBe('admin-reward-limit');
  const before = source.getSnapshot();
  expect(before.reward.budgets['telegram-1001']).toMatchObject({dailyLimitMinor: 200_000, usedTodayMinor: 45_000, remainingLimitMinor: 155_000, walletAvailableMinor: 1_250_000, revision: 0});
  const result = await source.setRewardDailyLimit('telegram-1001', 250_000, 'Расширение программы наград', 0, 'limit-1');
  expect(result).toMatchObject({ok: true, setting: {amountMinor: 250_000, revision: 1}, event: {id: 'BX-A-216'}});
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().reward.budgets['telegram-1001']).toMatchObject({dailyLimitMinor: 250_000, usedTodayMinor: 45_000, remainingLimitMinor: 205_000, walletAvailableMinor: 1_250_000, revision: 1});
  expect(reloaded.getSnapshot().wallets).toEqual(before.wallets);
  expect(reloaded.getSnapshot().operations).toEqual(before.operations);
  expect(reloaded.getSnapshot().admin.auditEvents).toHaveLength(before.admin.auditEvents.length + 1);
  expect(await reloaded.setRewardDailyLimit('telegram-1001', 250_000, 'Расширение программы наград', 0, 'limit-1')).toEqual(result);
  expect(await reloaded.previewReward('telegram-1001', 'seraf', 205_000, 'Квест')).toMatchObject({ok: true});
});

it('permits a limit below issued and rejects a new reward', async () => {
  const {source} = setup();
  const wallet = source.getSnapshot().reward.budgets['telegram-1001']?.walletAvailableMinor;
  expect(await source.setRewardDailyLimit('telegram-1001', 40_000, 'Изменение', 0, 'low')).toMatchObject({ok: true});
  expect(source.getSnapshot().reward.budgets['telegram-1001']).toMatchObject({usedTodayMinor: 45_000, remainingLimitMinor: 0, walletAvailableMinor: wallet});
  expect(await source.previewReward('telegram-1001', 'seraf', 1, 'Квест')).toMatchObject({ok: false, reason: 'limit'});
  expect(await source.grantReward({botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 1, reason: 'Квест', requestId: 'reward-low'})).toMatchObject({status: 'rejected', reason: 'limit'});
});

it('distinguishes invalid input, stale revision, storage failure and denied authority without partial writes', async () => {
  const {source, values, storage, options, setFail} = setup();
  expect(await source.setRewardDailyLimit('telegram-1001', -1, 'reason', 0, 'id')).toEqual({ok: false, reason: 'invalid'});
  expect(await source.setRewardDailyLimit('telegram-1001', 1, ' ', 0, 'id')).toEqual({ok: false, reason: 'invalid'});
  setFail(true);
  expect(await source.setRewardDailyLimit('telegram-1001', 1, 'reason', 0, 'id')).toEqual({ok: false, reason: 'storage'});
  expect(values.size).toBe(0);
  setFail(false);
  expect(await source.setRewardDailyLimit('telegram-1001', 1, 'reason', 0, 'id')).toMatchObject({ok: true});
  const saved = values.get(STORAGE_KEY);
  expect(await source.setRewardDailyLimit('telegram-1001', 2, 'reason', 0, 'other')).toEqual({ok: false, reason: 'conflict'});
  expect(await source.setRewardDailyLimit('telegram-1001', 2, 'reason', 0, 'id')).toEqual({ok: false, reason: 'conflict'});
  expect(values.get(STORAGE_KEY)).toBe(saved);
  const account = JSON.parse(saved!);
  account.extras.admin.context.permissions = [];
  writeAccount(storage, account);
  const denied = values.get(STORAGE_KEY);
  expect(await new DemoDataSource(options).setRewardDailyLimit('telegram-1001', 2, 'reason', 1, 'other')).toEqual({ok: false, reason: 'denied'});
  expect(values.get(STORAGE_KEY)).toBe(denied);
});

it('rejects stale writers and resets issued amount on the next calendar day', async () => {
  const {source, options} = setup();
  const stale = new DemoDataSource(options);
  const first = await source.setRewardDailyLimit('telegram-1001', 40_000, 'Первый', 0, 'first');
  expect(await stale.setRewardDailyLimit('telegram-1001', 50_000, 'Второй', 0, 'second')).toEqual({ok: false, reason: 'conflict'});
  expect(await stale.setRewardDailyLimit('telegram-1001', 0, 'Второй', 1, 'second')).toMatchObject({ok: true});
  expect(await source.setRewardDailyLimit('telegram-1001', 40_000, 'Первый', 0, 'first')).toEqual(first);
  expect(source.getSnapshot().reward.budgets['telegram-1001']).toMatchObject({dailyLimitMinor: 0, usedTodayMinor: 45_000, remainingLimitMinor: 0, revision: 2});
  const nextDay = new DemoDataSource({...options, now: () => Date.UTC(2026, 10, 30, 8)});
  expect(nextDay.getSnapshot().reward.budgets['telegram-1001']).toMatchObject({dailyLimitMinor: 0, usedTodayMinor: 0, remainingLimitMinor: 0, revision: 2});
});

it('preserves an existing reward receipt and wallet balances when the limit changes', async () => {
  const {source, options} = setup();
  const receipt = await source.grantReward({botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5_000, reason: 'Задание', requestId: 'existing-reward'});
  expect(receipt).toMatchObject({status: 'confirmed'});
  const before = source.getSnapshot();
  expect(await source.setRewardDailyLimit('telegram-1001', 250_000, 'Расширение', 0, 'limit-after-reward')).toMatchObject({ok: true});
  const after = new DemoDataSource(options);
  expect(after.getSnapshot().wallets).toEqual(before.wallets);
  expect(after.getSnapshot().operations).toEqual(before.operations);
  expect(after.getSnapshot().reward.history).toEqual(before.reward.history);
  expect(await after.getReward('existing-reward')).toEqual(receipt);
  expect(after.getSnapshot().reward.budgets['telegram-1001']).toMatchObject({usedTodayMinor: 50_000, remainingLimitMinor: 200_000});
});

it('uses the established fixture authority for a legacy account and preserves its data', async () => {
  const legacy = JSON.stringify({version: 1, revision: 0, balance: 328000, holdings: {}, operations: [], claimedOn: null});
  const values = new Map<string, string>([['botx.demo.v1', legacy]]);
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  const audit = source.getSnapshot().admin.auditEvents;
  expect(source.getSnapshot().admin.context.permissions).toContain('economy');
  expect(await source.setRewardDailyLimit('telegram-1001', 250_000, 'Причина', 0, 'legacy')).toMatchObject({ok: true});
  expect(values.get('botx.demo.v1')).toBe(legacy);
  const saved = JSON.parse(values.get(STORAGE_KEY)!);
  expect(saved).toMatchObject({revision: 1, balance: 328000, holdings: {}, operations: [], claimedOn: null});
  expect(saved.extras.admin.auditEvents.slice(0, audit.length)).toEqual(audit);
  expect(saved.extras.admin.auditEvents).toHaveLength(audit.length + 1);
});
