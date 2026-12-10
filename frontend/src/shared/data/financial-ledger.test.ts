import {createElement} from 'react';
import {render} from '@testing-library/react';
import {OperationList} from '../ui/OperationList';
import {describe, expect, it} from 'vitest';
import {getWalletView, prepareWalletOperation, reconcileWalletOperation} from './wallet-operations';
import type {Account} from './storage';

const account: Account = {revision: 0, balance: 1000, holdings: {}, operations: [], claimedOn: null};

describe('wallet ledger', () => {
  it('moves funds once and preserves a separate system fee', () => {
    const command = {requestId: 'transfer-1', kind: 'transfer' as const, initiatorId: 'user', sourceWalletId: 'user', destinationWalletId: 'bot', amountMinor: 200, feeMinor: 10};
    const prepared = prepareWalletOperation(account, command, 1000);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(getWalletView(prepared.account, 'user')?.balanceMinor).toBe(790);
    expect(getWalletView(prepared.account, 'bot')?.balanceMinor).toBe(200);
    expect(getWalletView(prepared.account, 'system')?.balanceMinor).toBe(10);
    expect(prepareWalletOperation(prepared.account, command, 1001)).toMatchObject({ok: true, account: prepared.account});
    expect(prepareWalletOperation(prepared.account, {...command, amountMinor: 201}, 1001)).toEqual({ok: false, reason: 'invalid'});
  });
});

import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readAccount, writeAccount, STORAGE_KEY} from './storage';
import type {AccountStorage} from './storage';
import type {WalletCommand} from './wallet-contracts';

function storage(): AccountStorage {
  const values = new Map<string, string>();
  return {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
}
function source(store: AccountStorage, scenario?: string): DemoDataSource {
  return new DemoDataSource({storage: store, initial: createDemoFixtures, now: () => 1_700_000_000_000,
    random: () => 0.5, schedule: () => () => {}, ...(scenario ? {scenario} : {})});
}
const command: WalletCommand = {requestId: 'op-1', kind: 'transfer', initiatorId: 'user', sourceWalletId: 'user', destinationWalletId: 'bot', amountMinor: 200, feeMinor: 10};

describe('persistent wallet operations', () => {
  it.each(['transfer', 'reward', 'emission', 'adjustment'] as const)('roundtrips %s and rejects conflicting replay', async (kind) => {
    const store = storage();
    const data = source(store);
    const input = {...command, kind};
    const original = data.getSnapshot();
    expect(await data.executeWalletOperation(input)).toMatchObject({ok: true, operation: {kind, amount: 200, debitMinor: 210}});
    const saved = readAccount(store)!;
    expect(source(store).getSnapshot().balance).toBe(original.balance - 210);
    expect(await data.executeWalletOperation(input)).toMatchObject({ok: true});
    expect(readAccount(store)).toEqual(saved);
    expect(await data.executeWalletOperation({...input, amountMinor: 201})).toEqual({ok: false, reason: 'invalid'});
    expect(readAccount(store)).toEqual(saved);
  });

  it('rejects invalid inputs and storage failures without changing the snapshot', async () => {
    const store = storage();
    const failing = {getItem: store.getItem, setItem: () => { throw new Error('full'); }};
    const data = source(failing);
    const before = data.getSnapshot();
    expect(await data.executeWalletOperation({...command, amountMinor: Number.NaN})).toEqual({ok: false, reason: 'invalid'});
    expect(await data.executeWalletOperation(command)).toEqual({ok: false, reason: 'storage'});
    expect(data.getSnapshot()).toEqual(before);
    expect(readAccount(store)).toBeUndefined();
  });

  it('blocks user writes for unknown and reconciles the original result only once', async () => {
    const store = storage();
    const initial = createDemoFixtures(1_700_000_000_000);
    const base: Account = {revision: 0, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null};
    const prepared = prepareWalletOperation(base, command, 1_700_000_000_000, true);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    writeAccount(store, prepared.account);
    const data = source(store);
    expect(data.getSnapshot().balance).toBe(initial.balance);
    expect(data.getSnapshot().operations.some(({id}) => id === command.requestId)).toBe(false);
    const blocker = {kind: 'transfer', id: command.requestId};
    expect(await data.buy({id: 'buy-x', symbol: 'QST', quantity: 1, unitPrice: 24_800, feeBps: 500})).toEqual({ok: false, reason: 'blocked', blocker});
    expect(await data.payService('study-bot', 'pay-x', 10_050)).toEqual({ok: false, reason: 'blocked', blocker});
    expect(await data.claimBonus()).toEqual({ok: false, reason: 'blocked', blocker});
    expect(await data.checkWalletOperation(command.requestId)).toMatchObject({ok: true, operation: {id: command.requestId}});
    expect(data.getSnapshot().balance).toBe(initial.balance - 210);
    const saved = readAccount(store);
    expect(await data.checkWalletOperation(command.requestId)).toMatchObject({ok: true});
    expect(readAccount(store)).toEqual(saved);
  });

  it.each([1, 2])('preserves old version %i account through write and reload', (version) => {
    const initial = createDemoFixtures(1_700_000_000_000);
    const legacy = {version, revision: 2, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null,
      extras: {fees: initial.fees, integrations: {api: {connected: true}}, future: 7}};
    const store = storage();
    store.setItem(version === 1 ? 'botx.demo.v1' : STORAGE_KEY, JSON.stringify(legacy));
    const loaded = readAccount(store)!;
    expect(loaded).toEqual({revision: legacy.revision, balance: legacy.balance, holdings: legacy.holdings, operations: legacy.operations, claimedOn: null, extras: legacy.extras});
    writeAccount(store, loaded);
    expect(readAccount(store)).toEqual(loaded);
  });
});

describe('wallet boundaries', () => {
  it('rejects invalid values and preserves unrelated wallets during an unknown result', () => {
    const base: Account = {...account, extras: {wallets: {totalSupply: 2000, balances: {bot: 100, system: 0, other: 500, spare: 0}}}};
    for (const amountMinor of [-1, 0, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(prepareWalletOperation(base, {...command, amountMinor}, 1000)).toEqual({ok: false, reason: 'invalid'});
    }
    const pending = prepareWalletOperation(base, command, 1000, true);
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const independent = prepareWalletOperation(pending.account, {...command, requestId: 'independent', sourceWalletId: 'other', destinationWalletId: 'spare', feeMinor: 0}, 1001);
    expect(independent.ok).toBe(true);
    if (!independent.ok) return;
    expect(getWalletView(independent.account, 'user')?.balanceMinor).toBe(1000);
    expect(getWalletView(independent.account, 'other')?.balanceMinor).toBe(300);
    expect(getWalletView(independent.account, 'spare')?.balanceMinor).toBe(200);
  });

  it('retains a persisted account if a new operation is malformed', () => {
    const store = storage();
    const initial = createDemoFixtures(1_700_000_000_000);
    const base: Account = {revision: 0, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null};
    writeAccount(store, base);
    const raw = store.getItem(STORAGE_KEY)!;
    const invalid = {...JSON.parse(raw), operations: [{id: 'broken', kind: 'transfer', date: 1, amount: -1}]};
    store.setItem(STORAGE_KEY, JSON.stringify(invalid));
    expect(() => readAccount(store)).toThrow('Invalid current account');
    expect(store.getItem(STORAGE_KEY)).toBe(JSON.stringify(invalid));
  });
});

it('loads the isolated unknown scenario and reconciles its original ID', async () => {
  const store = storage();
  const data = source(store, 'wallet-ledger-unknown');
  const balance = data.getSnapshot().balance;
  expect(await data.claimBonus()).toEqual({ok: false, reason: 'blocked', blocker: {kind: 'transfer', id: 'wallet-fixture-unknown'}});
  expect(await data.checkWalletOperation('wallet-fixture-unknown')).toMatchObject({ok: true});
  expect(data.getSnapshot().balance).toBe(balance - 1000);
  expect(source(store, 'wallet-ledger-unknown').getSnapshot().balance).toBe(balance - 1000);
});

it('keeps independent unknown wallet operations and reconciles each separately', () => {
  const base: Account = {...account, extras: {wallets: {totalSupply: 2000, balances: {bot: 100, system: 0, other: 500, spare: 0}}}};
  const first = prepareWalletOperation(base, {...command, feeMinor: 0}, 1000, true);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const second = prepareWalletOperation(first.account, {...command, requestId: 'second', sourceWalletId: 'other', destinationWalletId: 'spare', feeMinor: 0}, 1001, true);
  expect(second.ok).toBe(true);
  if (!second.ok) return;
  const store = storage();
  writeAccount(store, second.account);
  const reloaded = readAccount(store)!;
  expect(reloaded.extras?.wallets?.totalSupply).toBe(2000);
  expect(getWalletView(reloaded, 'user')?.balanceMinor).toBe(1000);
  expect(getWalletView(second.account, 'other')?.balanceMinor).toBe(500);
  const resolved = reconcileWalletOperation(reloaded, command.requestId);
  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;
  expect(getWalletView(resolved.account, 'user')?.balanceMinor).toBe(800);
  expect(getWalletView(resolved.account, 'other')?.balanceMinor).toBe(500);
  expect(reconcileWalletOperation(resolved.account, 'second')).toMatchObject({ok: true, account: {balance: 800, extras: {wallets: {totalSupply: 2000}}}});
});

it('renders wallet movements from the user perspective with their correct debit', () => {
  const outgoing = prepareWalletOperation(account, command, 1000);
  expect(outgoing.ok).toBe(true);
  if (!outgoing.ok) return;
  const incoming = prepareWalletOperation(outgoing.account, {...command, requestId: 'incoming', kind: 'reward', sourceWalletId: 'bot', destinationWalletId: 'user', amountMinor: 100, feeMinor: 0}, 1001);
  expect(incoming.ok).toBe(true);
  if (!incoming.ok) return;
  const view = render(createElement(OperationList, {operations: [outgoing.operation, incoming.operation], now: 1001}));
  expect(view.getByText('Перевод')).toBeTruthy();
  expect(view.getByText('Награда')).toBeTruthy();
  expect(view.getByText('−2,1 BC')).toBeTruthy();
  expect(view.getByText('+1 BC')).toBeTruthy();
  view.unmount();
});

it.each(['trade-unknown', 'payment-unknown'])('shows the same confirmed user balance in wallet view for %s', async (scenario) => {
  const data = source(storage(), scenario);
  const before = data.getSnapshot().balance;
  if (scenario === 'trade-unknown') await data.buy({id: 'unknown-trade', symbol: 'QST', quantity: 1, unitPrice: 24_800, feeBps: 500});
  else await data.payService('study-bot', 'unknown-payment', 10_050);
  expect(data.getSnapshot().balance).toBe(before);
  expect(data.getSnapshot().wallets?.find(({id}) => id === 'user')?.balanceMinor).toBe(before);
  if (scenario === 'trade-unknown') await data.checkTrade('unknown-trade');
  else await data.checkPayment('unknown-payment');
  expect(data.getSnapshot().wallets?.find(({id}) => id === 'user')?.balanceMinor).toBe(data.getSnapshot().balance);
});

it('does not persist a wallet transition when revision cannot increase safely', async () => {
  const store = storage();
  const initial = createDemoFixtures(1_700_000_000_000);
  const base: Account = {revision: Number.MAX_SAFE_INTEGER, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null};
  writeAccount(store, base);
  const raw = store.getItem(STORAGE_KEY);
  const data = source(store);
  const before = data.getSnapshot();
  expect(await data.executeWalletOperation(command)).toEqual({ok: false, reason: 'storage'});
  expect(store.getItem(STORAGE_KEY)).toBe(raw);
  expect(data.getSnapshot()).toEqual(before);
});

it('replays a confirmed wallet request before blocking on a later unknown trade', async () => {
  const store = storage();
  const data = source(store);
  const result = await data.executeWalletOperation(command);
  expect(result.ok).toBe(true);
  const trade = source(store, 'trade-unknown');
  expect(await trade.buy({id: 'later-trade', symbol: 'QST', quantity: 1, unitPrice: 24_800, feeBps: trade.getSnapshot().fees.buyBps})).toEqual({ok: false, reason: 'unknown'});
  expect(await trade.executeWalletOperation(command)).toEqual(result);
  expect(await trade.executeWalletOperation({...command, amountMinor: 201})).toEqual({ok: false, reason: 'invalid'});
});


it('does not persist reconciliation at the revision limit', async () => {
  const store = storage();
  const initial = createDemoFixtures(1_700_000_000_000);
  const base: Account = {revision: Number.MAX_SAFE_INTEGER - 1, balance: initial.balance, holdings: initial.holdings, operations: initial.operations, claimedOn: null};
  const pending = prepareWalletOperation(base, command, 1_700_000_000_000, true);
  expect(pending.ok).toBe(true);
  if (!pending.ok) return;
  writeAccount(store, pending.account);
  const raw = store.getItem(STORAGE_KEY);
  const data = source(store);
  const before = data.getSnapshot();
  expect(await data.checkWalletOperation(command.requestId)).toEqual({ok: false, reason: 'storage'});
  expect(store.getItem(STORAGE_KEY)).toBe(raw);
  expect(data.getSnapshot()).toEqual(before);
});
