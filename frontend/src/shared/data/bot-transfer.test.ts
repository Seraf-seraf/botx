import {describe, expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readAccount, writeAccount} from './storage';

const now = Date.UTC(2026, 10, 29, 8, 5);
const input = {recipientId: 'telegram-1001', amountMinor: 25000, message: ''};
function setup(scenario = 'transfer-to-bot'): {make: () => DemoDataSource} {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  return {make: () => new DemoDataSource({scenario, storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}})};
}

describe('transfer to bot', () => {
  it('credits the bot wallet exactly once across repeat and reload', async () => {
    const {make} = setup();
    const data = make();
    expect(await data.findTransferRecipients('QuestBot')).toMatchObject({ok: true, recipients: [{id: 'telegram-1001', kind: 'bot', label: 'QuestBot', available: true}]});
    const preview = await data.previewTransfer(input);
    if (!preview.ok) throw new Error('preview failed');
    const command = {...input, requestId: 'bot-transfer', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
    const result = await data.sendTransfer(command);
    expect(result).toMatchObject({status: 'confirmed', receipt: {number: 'BX-T-1050', input, debitMinor: 25125, balanceAfterMinor: 302875}});
    expect(await data.sendTransfer(command)).toEqual(result);
    const reloaded = make();
    expect(await reloaded.checkTransfer(command.requestId)).toEqual(result);
    expect(reloaded.getSnapshot().wallets).toContainEqual({id: 'telegram-1001', balanceMinor: 1275000});
    expect(reloaded.getSnapshot().reward.budgets['telegram-1001']).toMatchObject({walletAvailableMinor: 1275000, usedTodayMinor: 45000, dailyLimitMinor: 200000});
    expect(reloaded.getSnapshot().operations.filter((item) => item.id === command.requestId)).toHaveLength(1);
  });
  it('rejects an unavailable recipient without moving funds', async () => {
    const data = setup().make();
    expect(await data.previewTransfer({...input, recipientId: 'missing-bot'})).toMatchObject({ok: false, reason: 'recipient'});
    expect(await data.sendTransfer({...input, recipientId: 'missing-bot', requestId: 'missing', expectedFeeBps: 50, expectedQuoteRevision: '0:50'})).toMatchObject({status: 'rejected', reason: 'recipient'});
    expect(data.getSnapshot().balance).toBe(328000);
  });
  it('uses an existing bot balance and rechecks its availability before sending', async () => {
    const values = new Map<string, string>();
    const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
    const fixture = createDemoFixtures(now);
    const account = {revision: 0, balance: fixture.balance, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 0, 'telegram-1001': 700000}}}};
    writeAccount(storage, account);
    const data = new DemoDataSource({scenario: 'transfer-to-bot', storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}});
    const preview = await data.previewTransfer(input);
    if (!preview.ok) throw new Error('preview failed');
    const saved = readAccount(storage)!;
    writeAccount(storage, {...saved, revision: saved.revision + 1, extras: {...saved.extras, owner: {...data.getSnapshot().owner, applications: data.getSnapshot().owner.applications.map((listing) => listing.id === 'quest-bot' ? {...listing, status: 'delisted' as const} : listing)}}});
    const command = {...input, requestId: 'unavailable', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
    expect(await data.sendTransfer(command)).toMatchObject({status: 'rejected', reason: 'recipient'});
    expect(readAccount(storage)?.balance).toBe(328000);
    expect(readAccount(storage)?.extras?.wallets?.balances['telegram-1001']).toBe(700000);
  });
  it('credits the saved bot balance instead of the original fixture', async () => {
    const values = new Map<string, string>();
    const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
    const fixture = createDemoFixtures(now);
    writeAccount(storage, {revision: 0, balance: fixture.balance, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 0, 'telegram-1001': 700000}}}});
    const data = new DemoDataSource({scenario: 'transfer-to-bot', storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}});
    const preview = await data.previewTransfer(input);
    if (!preview.ok) throw new Error('preview failed');
    expect(await data.sendTransfer({...input, requestId: 'saved-balance', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision})).toMatchObject({status: 'confirmed'});
    expect(data.getSnapshot().reward.budgets['telegram-1001']?.walletAvailableMinor).toBe(725000);
  });
  it('rejects a bot initiator without permission', async () => {
    const data = setup('transfer-denied').make();
    expect(await data.sendTransfer({...input, requestId: 'denied', expectedFeeBps: 50, expectedQuoteRevision: '0:50'})).toMatchObject({status: 'rejected', reason: 'denied'});
    expect(data.getSnapshot().balance).toBe(328000);
  });
});
