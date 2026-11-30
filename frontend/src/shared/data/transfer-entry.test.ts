import {describe, expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {parseTransferAmount} from './wallet-operations';

function source(scenario = 'transfer-ready'): DemoDataSource {
  const values = new Map<string, string>();
  return new DemoDataSource({scenario, storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}});
}

describe('transfer entry', () => {
  it('searches recipients and quotes available funds without touching the account', async () => {
    const data = source();
    const before = data.getSnapshot();
    const found = await data.findTransferRecipients('Мария');
    expect(found).toMatchObject({ok: true, recipients: [{id: 'maria', label: 'Мария Иванова', available: true}]});
    expect(await data.previewTransfer({recipientId: 'maria', amountMinor: 25000, message: 'Привет'})).toMatchObject({ok: true, quote: {feeBps: 50, feeMinor: 125, debitMinor: 25125, balanceAfterMinor: 302875}});
    expect(await data.previewTransfer({recipientId: 'maria', amountMinor: 400000, message: ''})).toMatchObject({ok: false, reason: 'funds', requiredMinor: 402000, availableMinor: 328000, shortfallMinor: 74000});
    expect(data.getSnapshot()).toEqual(before);
  });
  it('rejects missing and unavailable recipients and denied actor', async () => {
    expect(await source().previewTransfer({recipientId: 'missing', amountMinor: 100, message: ''})).toMatchObject({ok: false, reason: 'recipient'});
    expect(await source('transfer-recipient-unavailable').previewTransfer({recipientId: 'maria', amountMinor: 100, message: ''})).toMatchObject({ok: false, reason: 'recipient'});
    expect(await source('transfer-denied').previewTransfer({recipientId: 'maria', amountMinor: 100, message: ''})).toMatchObject({ok: false, reason: 'denied'});
  });
  it('parses decimal amounts exactly', () => {
    expect(parseTransferAmount('250,05')).toBe(25005);
    expect(parseTransferAmount('0.01')).toBe(1);
    expect(parseTransferAmount('1.001')).toBeNull();
    expect(parseTransferAmount('')).toBeNull();
  });
});

it('honours the actor permission and keeps unrelated data on rejected previews', async () => {
  const fixture = createDemoFixtures(1700000000000);
  const permission = {id: 'permission-1', grantorWalletId: 'user', granteeBotId: 'telegram-1001', maxAmountMinor: 50000, remainingBudgetMinor: 50000, status: 'active' as const, revision: 1};
  const values = new Map<string, string>();
  const store = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const {writeAccount} = await import('./storage');
  writeAccount(store, {revision: 2, balance: fixture.balance, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null, extras: {wallets: {totalSupply: null, balances: {bot: 0, system: 0}, permissions: [permission]}, unrelated: 'kept'}});
  const make = (): DemoDataSource => new DemoDataSource({scenario: 'transfer-denied', storage: store, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}});
  const data = make();
  expect(await data.previewTransfer({recipientId: 'maria', amountMinor: 25000, message: 'saved'})).toMatchObject({ok: true});
  const {readAccount} = await import('./storage');
  const account = readAccount(store)!;
  writeAccount(store, {...account, extras: {...account.extras, wallets: {...account.extras!.wallets!, permissions: [{...permission, status: 'revoked', revision: 2}]}}});
  expect(await make().previewTransfer({recipientId: 'maria', amountMinor: 25000, message: 'saved'})).toEqual({ok: false, reason: 'denied'});
  expect(readAccount(store)?.extras?.unrelated).toBe('kept');
});
