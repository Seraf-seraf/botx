import {describe, expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

function setup(scenario = 'transfer-success') {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const make = (): DemoDataSource => new DemoDataSource({scenario, storage, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}});
  return {make};
}

const input = {recipientId: 'maria', amountMinor: 25000, message: 'за совместный квест'};
describe('transfer execution', () => {
  it('executes duplicate requests once and credits the recipient and fee', async () => {
    const data = setup().make();
    const preview = await data.previewTransfer(input);
    if (!preview.ok) throw new Error('preview failed');
    const command = {...input, requestId: 'request-1', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
    const [a, b] = await Promise.all([data.sendTransfer(command), data.sendTransfer(command)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({status: 'confirmed', receipt: {number: 'BX-T-1048', debitMinor: 25125, balanceAfterMinor: 302875}});
    expect(data.getSnapshot().wallets).toEqual(expect.arrayContaining([{id: 'maria', balanceMinor: 25000}, {id: 'system', balanceMinor: 125}]));
    expect(data.getSnapshot().operations.filter((op) => op.id === command.requestId)).toHaveLength(1);
  });
});

it('requires fresh consent after a fee change and permanently closes the old request', async () => {
  const data = setup('transfer-fee-changed').make();
  const first = await data.previewTransfer(input);
  if (!first.ok) throw new Error('preview failed');
  const old = {...input, requestId: 'old', expectedFeeBps: first.quote.feeBps, expectedQuoteRevision: first.quote.quoteRevision};
  const changed = await data.sendTransfer(old);
  expect(changed).toMatchObject({status: 'terms-changed', quote: {feeBps: 100, debitMinor: 25250}});
  expect(data.getSnapshot().balance).toBe(328000);
  const next = await data.previewTransfer(input);
  if (!next.ok) throw new Error('new preview failed');
  const fresh = {...old, requestId: 'new', expectedFeeBps: next.quote.feeBps, expectedQuoteRevision: next.quote.quoteRevision};
  expect(await data.sendTransfer(fresh)).toMatchObject({status: 'confirmed', receipt: {number: 'BX-T-1049', debitMinor: 25250, balanceAfterMinor: 302750}});
  expect(await data.sendTransfer(old)).toEqual(changed);
  expect(data.getSnapshot().balance).toBe(302750);
});

it('reconciles unknown after reload by the same request and blocks replacements', async () => {
  const {make} = setup('transfer-unknown');
  const data = make();
  const preview = await data.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'uncertain', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  expect(await data.sendTransfer(command)).toMatchObject({status: 'unknown'});
  const reload = make();
  expect(await reload.sendTransfer({...command, requestId: 'replacement'})).toMatchObject({status: 'blocked', blocker: {id: 'uncertain'}});
  expect(await reload.checkTransfer('replacement')).toMatchObject({status: 'rejected'});
  expect(await reload.checkTransfer('uncertain')).toMatchObject({status: 'confirmed', receipt: {requestId: 'uncertain', number: 'BX-T-1048'}});
  expect(reload.getSnapshot().balance).toBe(302875);
  expect((await reload.sendTransfer(command)).status).toBe('confirmed');
  expect(reload.getSnapshot().operations.filter((op) => op.id === 'uncertain')).toHaveLength(1);
});

it('keeps money intact on rejection and accepts a corrected new attempt', async () => {
  const data = setup('transfer-rejected').make();
  const preview = await data.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'rejected', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  expect(await data.sendTransfer(command)).toMatchObject({status: 'rejected', reason: 'recipient'});
  expect(data.getSnapshot().balance).toBe(328000);
  const corrected = {...input, message: 'исправлено'};
  const next = await data.previewTransfer(corrected);
  if (!next.ok) throw new Error('new preview failed');
  expect(await data.sendTransfer({...corrected, requestId: 'retry', expectedFeeBps: next.quote.feeBps, expectedQuoteRevision: next.quote.quoteRevision})).toMatchObject({status: 'confirmed'});
});

it('refuses an ordinary financial write without an exclusive lock', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const data = new DemoDataSource({storage, requireFinancialLock: true, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}});
  const preview = await data.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  expect(await data.sendTransfer({...input, requestId: 'unlocked', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision})).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(data.getSnapshot().balance).toBe(328000);
  expect(values.size).toBe(0);
});

it('rechecks revoked bot rights immediately before execution', async () => {
  const {writeAccount, readAccount} = await import('./storage');
  const fixture = createDemoFixtures(1700000000000);
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const permission = {id: 'permission', grantorWalletId: 'user', granteeBotId: 'telegram-1001', maxAmountMinor: 50000, remainingBudgetMinor: 50000, status: 'active' as const, revision: 1};
  writeAccount(storage, {revision: 0, balance: fixture.balance, holdings: fixture.holdings, operations: fixture.operations, claimedOn: null, extras: {wallets: {totalSupply: null, balances: {system: 0}, permissions: [permission]}}});
  const data = new DemoDataSource({scenario: 'transfer-denied', storage, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}});
  const preview = await data.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const saved = readAccount(storage)!;
  writeAccount(storage, {...saved, revision: 1, extras: {...saved.extras, wallets: {...saved.extras!.wallets!, permissions: [{...permission, status: 'revoked', revision: 2}]}}});
  expect(await data.sendTransfer({...input, requestId: 'revoked', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision})).toMatchObject({status: 'rejected', reason: 'denied'});
  expect(data.getSnapshot().balance).toBe(328000);
});

it.each(['read', 'write', 'lock'] as const)('keeps an unknown result when %s fails during reconciliation', async (failure) => {
  const values = new Map<string, string>();
  let fail = false;
  const storage = {getItem: (key: string): string | null => { if (fail && failure === 'read') throw new Error('read'); return values.get(key) ?? null; }, setItem: (key: string, value: string): void => { if (fail && failure === 'write') throw new Error('write'); values.set(key, value); }};
  const make = (): DemoDataSource => new DemoDataSource({scenario: 'transfer-unknown', storage, initial: createDemoFixtures, now: () => 1700000000000, random: () => 0.5, schedule: () => () => {}, exclusive: async <T>(run: () => T): Promise<T> => { if (fail && failure === 'lock') throw new Error('lock'); return run(); }});
  const data = make();
  const preview = await data.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'unknown-failure', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  expect(await data.sendTransfer(command)).toMatchObject({status: 'unknown'});
  const reload = make();
  fail = true;
  expect(await reload.checkTransfer(command.requestId)).toMatchObject({status: 'unknown', receipt: {requestId: command.requestId}});
  fail = false;
  expect(await make().getTransfer(command.requestId)).toMatchObject({status: 'unknown'});
  expect(await reload.checkTransfer(command.requestId)).toMatchObject({status: 'confirmed', receipt: {requestId: command.requestId}});
  expect(reload.getSnapshot().balance).toBe(302875);
});
