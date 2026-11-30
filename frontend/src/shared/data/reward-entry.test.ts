import {describe, expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

function source(scenario = 'reward-ready'): DemoDataSource {
  const values = new Map<string, string>();
  return new DemoDataSource({scenario, storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}});
}

describe('reward entry', () => {
  it('previews against wallet funds and the daily limit without issuing a reward', async () => {
    const data = source();
    const before = data.getSnapshot();
    expect(before.reward.budgets['telegram-1001']).toMatchObject({walletAvailableMinor: 1250000, dailyLimitMinor: 200000, usedTodayMinor: 45000, remainingLimitMinor: 155000, dayKey: '2026-11-29'});
    expect(await data.findRewardRecipients('seraf')).toMatchObject({ok: true, recipients: [{id: 'seraf', username: '@seraf'}]});
    expect(await data.previewReward('telegram-1001', 'seraf', 5000, 'Завершён командный квест')).toMatchObject({ok: true});
    expect(await data.previewReward('telegram-1001', 'seraf', 155000, 'Квест')).toMatchObject({ok: true});
    expect(await data.previewReward('telegram-1001', 'seraf', 155001, 'Квест')).toMatchObject({ok: false, reason: 'limit', shortfallMinor: 1});
    expect(await data.previewReward('telegram-1001', 'unknown', 5000, 'Квест')).toMatchObject({ok: false, reason: 'recipient'});
    expect(await data.previewReward('telegram-1001', 'seraf', 160000, 'Завершён командный квест')).toMatchObject({ok: false, reason: 'limit', shortfallMinor: 5000});
    expect(data.getSnapshot()).toEqual(before);
  });
  it('distinguishes insufficient funds and missing permission', async () => {
    const low = source('reward-low-funds');
    expect(await low.previewReward('telegram-1001', 'seraf', 5000, 'Квест')).toMatchObject({ok: false, reason: 'funds', availableMinor: 2000, shortfallMinor: 3000});
    expect(low.getSnapshot().reward.budgets['telegram-1001']?.walletAvailableMinor).toBe(2000);
    const denied = source('reward-no-permission');
    const before = denied.getSnapshot();
    expect(await denied.previewReward('telegram-1001', 'seraf', 5000, 'Квест')).toMatchObject({ok: false, reason: 'denied'});
    expect(denied.getSnapshot()).toEqual(before);
  });
});

it('uses the UTC+6 calendar day without changing the wallet or history', async () => {
  let now = Date.UTC(2026, 10, 29, 17, 59, 59);
  const values = new Map<string, string>();
  const data = new DemoDataSource({scenario: 'reward-ready', storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}});
  const before = data.getSnapshot();
  expect(await data.previewReward('telegram-1001', 'seraf', 200000, 'Квест')).toMatchObject({ok: false, reason: 'limit'});
  now += 1000;
  expect(await data.previewReward('telegram-1001', 'seraf', 200000, 'Квест')).toMatchObject({ok: true, budget: {dayKey: '2026-11-30', usedTodayMinor: 0, remainingLimitMinor: 200000, walletAvailableMinor: 1250000}});
  expect(data.getSnapshot()).toEqual(before);
  expect(values.size).toBe(0);
});
