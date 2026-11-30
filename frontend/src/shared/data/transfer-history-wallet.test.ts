import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {readScenario} from './demo-scenarios';
import {DemoDataSource} from './demo-source';

const now = Date.UTC(2026, 10, 29, 8);
function setup(scenario: string) {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const make = (): DemoDataSource => new DemoDataSource({scenario, storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}});
  return {make};
}

it('registers the history scenarios and isolates their initial state', () => {
  for (const scenario of ['wallet-history-empty', 'wallet-history-filter-empty', 'wallet-after-transfer', 'wallet-after-reward', 'wallet-transfer-unknown', 'wallet-after-reprice']) {
    expect(readScenario(new URL(`https://example.com/?scenario=${scenario}`))).toBe(scenario);
  }
  expect(setup('wallet-history-empty').make().getSnapshot().walletHistory).toEqual([]);
  expect(setup('wallet-after-transfer').make().getSnapshot().walletHistory).toMatchObject([{id: 'transfer-1048', kind: 'transfer', status: 'confirmed', amountMinor: 25125, number: 'BX-T-1048'}]);
  expect(setup('wallet-after-reward').make().getSnapshot().walletHistory).toMatchObject([{id: 'reward-208', kind: 'reward', status: 'confirmed', amountMinor: 5000}, {id: 'transfer-1048', kind: 'transfer', status: 'confirmed', amountMinor: 25125}]);
});

it('retains the unknown operation and blocks a replacement across reload until check', async () => {
  const {make} = setup('wallet-transfer-unknown');
  const source = make();
  expect(source.getSnapshot().balance).toBe(328000);
  expect(source.getSnapshot().walletHistory).toMatchObject([{id: 'transfer-1048', status: 'unknown', number: 'BX-T-1048'}]);
  const input = {recipientId: 'maria', amountMinor: 25000, message: ''};
  const quote = await source.previewTransfer(input);
  if (!quote.ok) throw new Error('preview failed');
  expect(await source.sendTransfer({...input, requestId: 'other', expectedFeeBps: quote.quote.feeBps, expectedQuoteRevision: quote.quote.quoteRevision})).toMatchObject({status: 'blocked'});
  const restored = make();
  expect(restored.getSnapshot().walletHistory).toMatchObject([{id: 'transfer-1048', status: 'unknown'}]);
  expect(await restored.checkTransfer('transfer-1048')).toMatchObject({status: 'confirmed'});
  expect(make().getSnapshot()).toMatchObject({balance: 302875, walletHistory: [{id: 'transfer-1048', status: 'confirmed', amountMinor: 25125}]});
});

it('preserves the completed receipt when current fees change', async () => {
  const source = setup('wallet-after-reprice').make();
  expect(source.getSnapshot().balance).toBe(302750);
  expect(source.getSnapshot().fees.transferBps).toBe(100);
  expect(await source.getTransfer('transfer-1048')).toMatchObject({status: 'confirmed', receipt: {debitMinor: 25250, quote: {feeMinor: 250, feeBps: 100}}});
});

it('projects real transfer and reward once and keeps the original receipt after fee update', async () => {
  const {make} = setup('wallet-history-empty');
  const source = make();
  const input = {recipientId: 'maria', amountMinor: 25000, message: 'квест'};
  const quote = await source.previewTransfer(input);
  if (!quote.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'actual-transfer', expectedFeeBps: quote.quote.feeBps, expectedQuoteRevision: quote.quote.quoteRevision};
  expect(await source.sendTransfer(command)).toMatchObject({status: 'confirmed', receipt: {number: 'BX-T-1048', debitMinor: 25125}});
  expect(await source.sendTransfer(command)).toMatchObject({status: 'confirmed'});
  expect(source.getSnapshot().walletHistory).toMatchObject([{id: 'actual-transfer', amountMinor: 25125}]);
  const receipt = await source.getTransfer('actual-transfer');
  expect(await source.saveFeeSettings({...source.getSnapshot().fees, transferBps: 100}, 'new-fee')).toMatchObject({ok: true});
  expect(await source.getTransfer('actual-transfer')).toEqual(receipt);
  expect(await source.grantReward({botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Командный квест', requestId: 'actual-reward'})).toMatchObject({status: 'confirmed'});
  const restored = make().getSnapshot();
  expect(restored.balance).toBe(307875);
  expect(restored.walletHistory).toEqual(expect.arrayContaining([expect.objectContaining({id: 'actual-transfer', amountMinor: 25125}), expect.objectContaining({id: 'actual-reward', amountMinor: 5000})]));
  expect(restored.walletHistory).toHaveLength(2);
});
