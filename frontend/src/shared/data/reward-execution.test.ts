import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

function setup(scenario = 'reward-success') {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const make = (): DemoDataSource => new DemoDataSource({scenario, storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8, 5), random: () => 0.5, schedule: () => () => {}});
  return {make};
}
const command = {botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Командный квест', requestId: 'reward-208'};

it('grants once, updates both projections and rejects a changed payload', async () => {
  const data = setup().make();
  const result = await data.grantReward(command);
  expect(result).toMatchObject({status: 'confirmed', receipt: {number: 'BX-R-208'}});
  expect(await data.grantReward(command)).toEqual(result);
  expect(await data.grantReward({...command, amountMinor: 5100})).toMatchObject({status: 'rejected', reason: 'invalid'});
  const snapshot = data.getSnapshot();
  expect(snapshot.balance).toBe(307875);
  expect(snapshot.reward.budgets[command.botId]).toMatchObject({walletAvailableMinor: 1245000, usedTodayMinor: 50000, remainingLimitMinor: 150000});
  expect(snapshot.operations.filter((item) => item.id === command.requestId)).toHaveLength(1);
  expect(snapshot.reward.history.filter((item) => item.id === command.requestId)).toHaveLength(1);
});

it('restores unknown without repeating the reward', async () => {
  const {make} = setup('reward-unknown');
  const data = make();
  expect(await data.grantReward(command)).toMatchObject({status: 'unknown', receipt: {number: 'BX-R-208'}});
  const restored = make();
  expect(restored.getSnapshot().reward.budgets[command.botId]?.walletAvailableMinor).toBe(1250000);
  expect(await restored.grantReward({...command, requestId: 'replacement'})).toMatchObject({status: 'blocked'});
  expect(await restored.checkReward(command.requestId)).toMatchObject({status: 'confirmed', receipt: {number: 'BX-R-208'}});
  expect(restored.getSnapshot().balance).toBe(307875);
  expect(restored.getSnapshot().operations.filter((item) => item.id === command.requestId)).toHaveLength(1);
});

 it.each(['reward-received', 'reward-next'])('provides a confirmed, restorable fixture for %s', async (scenario) => {
  const data = setup(scenario).make();
  expect(await data.getReward('reward-208')).toMatchObject({status: 'confirmed', receipt: {number: 'BX-R-208', recipientBalanceAfterMinor: 307875}});
  expect(data.getSnapshot().reward.budgets[command.botId]).toMatchObject({walletAvailableMinor: 1245000, remainingLimitMinor: 150000});
});

it('fails safely when financial locking is unavailable', async () => {
  const values = new Map<string, string>();
  const data = new DemoDataSource({storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, requireFinancialLock: true, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  expect(await data.grantReward(command)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(values.size).toBe(0);
});

it('preserves the account when writing fails and permits a later retry', async () => {
  const values = new Map<string, string>();
  let fail = true;
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { if (fail) throw new Error('write failed'); values.set(key, value); }};
  const data = new DemoDataSource({scenario: 'reward-success', storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  const before = data.getSnapshot();
  expect(await data.grantReward(command)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(data.getSnapshot()).toEqual(before);
  expect(values.size).toBe(0);
  fail = false;
  expect(await data.grantReward(command)).toMatchObject({status: 'confirmed'});
  expect(data.getSnapshot().balance).toBe(307875);
});

it('serializes the same request across two sources and persists only one operation', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  let tail = Promise.resolve();
  const exclusive = <T>(run: () => T): Promise<T> => { const next = tail.then(run); tail = next.then(() => undefined); return next; };
  const make = (): DemoDataSource => new DemoDataSource({scenario: 'reward-success', storage, exclusive, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  const first = make();
  const second = make();
  const [a, b] = await Promise.all([first.grantReward(command), second.grantReward(command)]);
  expect(a).toEqual(b);
  expect(make().getSnapshot().operations.filter((item) => item.id === command.requestId)).toHaveLength(1);
  expect(make().getSnapshot().balance).toBe(307875);
});

it('records a newly issued unknown reward and restores it after a reload', async () => {
  const {writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const fixture = createDemoFixtures(Date.UTC(2026, 10, 29, 8));
  writeAccount(storage, {revision: 0, balance: 302875, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null});
  const make = (): DemoDataSource => new DemoDataSource({scenario: 'reward-unknown', storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
  const data = make();
  expect(await data.grantReward(command)).toMatchObject({status: 'unknown', receipt: {recipientBalanceAfterMinor: 307875}});
  expect(data.getSnapshot().balance).toBe(302875);
  expect(data.getSnapshot().reward.budgets[command.botId]).toMatchObject({walletAvailableMinor: 1250000, usedTodayMinor: 45000});
  const restored = make();
  expect(await restored.checkReward(command.requestId)).toMatchObject({status: 'confirmed'});
  expect(restored.getSnapshot().reward.budgets[command.botId]).toMatchObject({walletAvailableMinor: 1245000, usedTodayMinor: 50000});
  expect(await restored.grantReward(command)).toMatchObject({status: 'confirmed'});
});
