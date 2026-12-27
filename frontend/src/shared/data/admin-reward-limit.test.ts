import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {STORAGE_KEY, writeAccount} from './storage';

function setup() {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('quota'); values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8, 50), random: () => 0.5, schedule: () => () => {}, scenario: 'reward-ready'};
  return {values, storage, options, source: new DemoDataSource(options), setFail: (value: boolean): void => { fail = value; }};
}

const botId = 'telegram-1001';
const command = {botId, recipientId: 'seraf', requestId: 'first', amountMinor: 5000, reason: 'Квест'};

it('ignores a saved zero limit, preserving old audit, balances and receipts on restore', async (): Promise<void> => {
  const {source, storage, values, options} = setup();
  const receipt = await source.grantReward(command);
  expect(receipt.status).toBe('confirmed');
  const before = source.getSnapshot();
  const saved = JSON.parse(values.get(STORAGE_KEY)!);
  const event = {
    id: 'BX-A-216', requestId: 'old', actorId: '1', actorName: 'Администратор', time: options.now(), reason: 'Прежняя квота',
    action: 'reward-limit', subject: botId, result: 'saved', before: {amountMinor: 200000, revision: 0},
    after: {amountMinor: 0, revision: 1},
  };
  saved.extras.admin = {...before.admin, rewardLimits: {[botId]: {amountMinor: 0, revision: 1}},
    auditEvents: [...before.admin.auditEvents, event]};
  writeAccount(storage, saved);
  const restored = new DemoDataSource(options);
  expect(restored.getSnapshot().wallets).toEqual(before.wallets);
  expect(restored.getSnapshot().operations).toEqual(before.operations);
  expect(restored.getSnapshot().reward.history).toEqual(before.reward.history);
  expect(restored.getSnapshot().admin.auditEvents).toContainEqual(event);
  expect(await restored.getReward(command.requestId)).toEqual(receipt);
  expect(restored.getSnapshot().reward.budgets[botId]).toEqual({
    walletAvailableMinor: 1245000, usedTodayMinor: 50000, dayKey: '2026-11-29',
  });
  expect('setRewardDailyLimit' in restored).toBe(false);
  expect(await restored.grantReward({...command, requestId: 'second', amountMinor: 250000})).toMatchObject({status: 'confirmed'});
  expect(await restored.getReward(command.requestId)).toEqual(receipt);
  expect(restored.getSnapshot().admin.auditEvents).toContainEqual(event);
});

it('rejects invalid input and storage errors without partial changes', async (): Promise<void> => {
  const {source, values, setFail} = setup();
  const before = source.getSnapshot();
  expect(await source.grantReward({...command, amountMinor: -1})).toMatchObject({status: 'rejected', reason: 'invalid'});
  expect(await source.grantReward({...command, reason: ' '})).toMatchObject({status: 'rejected', reason: 'invalid'});
  setFail(true);
  expect(await source.grantReward(command)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(values.size).toBe(0);
  expect(source.getSnapshot().wallets).toEqual(before.wallets);
});

it('rechecks funds for stale writers and records a single effect', async (): Promise<void> => {
  const {source, options} = setup();
  const stale = new DemoDataSource(options);
  const first = await source.grantReward({...command, amountMinor: 1000000});
  expect(first.status).toBe('confirmed');
  expect(await stale.grantReward({...command, requestId: 'other', amountMinor: 250001})).toMatchObject({status: 'rejected', reason: 'funds'});
  expect(await stale.grantReward({...command, amountMinor: 1000000})).toEqual(first);
  expect(await stale.grantReward(command)).toMatchObject({status: 'rejected', reason: 'invalid'});
  const next = new DemoDataSource({...options, now: () => Date.UTC(2026, 10, 30, 8)});
  expect(next.getSnapshot().reward.budgets[botId]).toMatchObject({usedTodayMinor: 0, walletAvailableMinor: 250000});
});

it('retains the legacy account and its existing fixture authority', async (): Promise<void> => {
  const {options, values} = setup();
  const legacy = JSON.stringify({version: 1, revision: 0, balance: 328000, holdings: {}, operations: [], claimedOn: null});
  values.set('botx.demo.v1', legacy);
  const source = new DemoDataSource(options);
  const before = source.getSnapshot();
  expect(before.admin.context.permissions).toContain('economy');
  expect(await source.previewReward(botId, 'seraf', 205000, 'Квест')).toMatchObject({ok: true});
  expect(values.get('botx.demo.v1')).toBe(legacy);
  expect(source.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
  expect(source.getSnapshot().operations).toEqual(before.operations);
});
