import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

function fixture(scenario = 'admin-adjustment') {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8, 35), random: () => 0.5, schedule: () => () => {}, scenario};
  return {values, options, source: new DemoDataSource(options)};
}
const command = {recipientId: 'U-104', amountMinor: 10_000, reason: 'Исправление начисления', expectedRevision: 0, requestId: 'adjustment-104'};

it('transfers once, persists the audit and preserves supply', async () => {
  const {source, options} = fixture();
  const result = await source.adjustUserBalance(command);
  expect(result).toMatchObject({status: 'confirmed', receipt: {number: 'BX-C-104', walletAfterMinor: 24_990_000, recipientAfterMinor: 338_000, supplyAfterMinor: 200_000_000}});
  const restored = new DemoDataSource(options);
  expect(restored.getSnapshot().balance).toBe(338_000);
  expect(restored.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 24_990_000, totalSupplyMinor: 200_000_000}});
  expect(await restored.adjustUserBalance(command)).toEqual(result);
  expect(await restored.adjustUserBalance({...command, amountMinor: 20_000})).toMatchObject({status: 'rejected', reason: 'conflict'});
  expect(restored.getSnapshot().admin.auditEvents.filter((event) => event.id === 'BX-C-104')).toMatchObject([{reason: command.reason, action: 'adjustment'}]);
});

it('does not debit when insufficient, invalid or stale', async () => {
  const {source, values} = fixture();
  expect(await source.adjustUserBalance({...command, amountMinor: 30_000_000})).toMatchObject({status: 'rejected', reason: 'funds', shortageMinor: 5_000_000});
  expect(await source.adjustUserBalance({...command, reason: ''})).toMatchObject({status: 'rejected', reason: 'invalid'});
  expect(await source.adjustUserBalance({...command, recipientId: 'U-999'})).toMatchObject({status: 'rejected', reason: 'invalid'});
  expect(await source.adjustUserBalance({...command, expectedRevision: 1})).toMatchObject({status: 'rejected', reason: 'conflict'});
  expect(values.size).toBe(0);
});

it('reconciles unknown by original id without another debit', async () => {
  const {source, options} = fixture('admin-adjustment-unknown');
  expect(await source.adjustUserBalance(command)).toMatchObject({status: 'unknown', receipt: {number: 'BX-C-104'}});
  const restored = new DemoDataSource(options);
  expect(restored.getSnapshot().balance).toBe(328_000);
  expect(await restored.adjustUserBalance({...command, requestId: 'second', expectedRevision: 1})).toMatchObject({status: 'blocked', blocker: {id: command.requestId}});
  expect(await restored.checkAdminFinancialOperation(command.requestId)).toMatchObject({status: 'confirmed', receipt: {number: 'BX-C-104'}});
  expect(await restored.checkAdminFinancialOperation(command.requestId)).toMatchObject({status: 'confirmed'});
  expect(restored.getSnapshot().balance).toBe(338_000);
  expect(restored.getSnapshot().admin.auditEvents.filter((event) => event.id === 'BX-C-104')).toHaveLength(1);
});

it('separates denied access and storage failure without partial writes', async () => {
  const {values, options, source} = fixture();
  const failing = new DemoDataSource({...options, storage: {...options.storage, setItem: () => { throw new Error('quota'); }}});
  expect(await failing.adjustUserBalance(command)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(values.size).toBe(0);
  expect(await source.adjustUserBalance(command)).toMatchObject({status: 'confirmed'});
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = [];
  values.set(key, JSON.stringify(account));
  const before = values.get(key);
  const denied = new DemoDataSource(options);
  expect(await denied.adjustUserBalance({...command, requestId: 'other', expectedRevision: 1})).toMatchObject({status: 'rejected', reason: 'denied'});
  expect(await denied.checkAdminFinancialOperation(command.requestId)).toMatchObject({status: 'rejected', reason: 'denied'});
  expect(values.get(key)).toBe(before);
});

it('rejects damaged adjustment history without overwriting it', async () => {
  const {values, options, source} = fixture();
  await source.adjustUserBalance(command);
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.operations.find((item: {id: string}) => item.id === command.requestId).amountMinor += 1;
  const corrupt = JSON.stringify(account);
  values.set(key, corrupt);
  const restored = new DemoDataSource(options);
  expect(restored.getAdminFinancialOperation(command.requestId)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(await restored.checkAdminFinancialOperation(command.requestId)).toMatchObject({status: 'rejected', reason: 'storage'});
  expect(values.get(key)).toBe(corrupt);
});


it('adjusts the selected owner wallet without changing the current user balance', async () => {
  const {source, options} = fixture();
  const ownerCommand = {...command, recipientId: 'U-208', requestId: 'owner-adjustment'};
  expect(source.getAdminIdentity('user', 'U-208')).toMatchObject({ok: true, identity: {walletId: 'U-208'}});
  const result = await source.adjustUserBalance(ownerCommand);
  expect(result).toMatchObject({status: 'confirmed', receipt: {input: {recipientId: 'U-208'}, recipientBeforeMinor: 0, recipientAfterMinor: 10_000, walletAfterMinor: 24_990_000, supplyAfterMinor: 200_000_000}});
  const restored = new DemoDataSource(options);
  expect(restored.getSnapshot().balance).toBe(328_000);
  expect(restored.getAdminIdentity('user', 'U-208')).toMatchObject({ok: true, identity: {availableMinor: 10_000}});
  expect(restored.getSnapshot().operations.find((item) => item.id === ownerCommand.requestId)).toMatchObject({destinationWalletId: 'U-208', amountMinor: 10_000});
  expect(restored.getSnapshot().admin.auditEvents.find((item) => item.requestId === ownerCommand.requestId)).toMatchObject({subject: 'U-208', reason: ownerCommand.reason});
  expect(await restored.adjustUserBalance(ownerCommand)).toEqual(result);
});

it('preserves existing owner balance and isolates unknown outcome until its original ID is checked', async () => {
  const {source, options} = fixture('admin-adjustment-unknown');
  const ownerCommand = {...command, recipientId: 'U-208', requestId: 'owner-unknown'};
  expect(await source.adjustUserBalance(ownerCommand)).toMatchObject({status: 'unknown', receipt: {recipientBeforeMinor: 0, recipientAfterMinor: 10_000}});
  const restored = new DemoDataSource(options);
  expect(restored.getAdminIdentity('user', 'U-208')).toMatchObject({ok: true, identity: {availableMinor: 0}});
  expect(restored.getSnapshot().balance).toBe(328_000);
  expect(await restored.checkAdminFinancialOperation(ownerCommand.requestId)).toMatchObject({status: 'confirmed'});
  expect(await restored.checkAdminFinancialOperation(ownerCommand.requestId)).toMatchObject({status: 'confirmed'});
  const again = new DemoDataSource({...options, scenario: 'admin-adjustment'});
  expect(again.getAdminIdentity('user', 'U-208')).toMatchObject({ok: true, identity: {availableMinor: 10_000}});
  const next = {...ownerCommand, amountMinor: 5_000, expectedRevision: 2, requestId: 'owner-next'};
  expect(await again.adjustUserBalance(next)).toMatchObject({status: 'confirmed', receipt: {recipientBeforeMinor: 10_000, recipientAfterMinor: 15_000}});
  expect(again.getSnapshot().balance).toBe(328_000);
  expect(again.getSnapshot().admin.auditEvents.filter((event) => event.subject === 'U-208')).toHaveLength(2);
  expect(again.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 24_985_000, totalSupplyMinor: 200_000_000}});
});

it('blocks a correction to the active user wallet while a trade or payment result is unknown', async () => {
  const tradeFixture = fixture('trade-unknown');
  const pendingTrade = {id: 'unknown-purchase', symbol: 'QST' as const, quantity: 3, unitPrice: 24_800, feeBps: tradeFixture.source.getSnapshot().fees.buyBps, quoteRevision: tradeFixture.source.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision};
  expect(await tradeFixture.source.buy(pendingTrade)).toMatchObject({ok: false, reason: 'unknown'});
  const tradeRevision = tradeFixture.source.getSnapshot().accountRevision!;
  expect(await tradeFixture.source.adjustUserBalance({...command, requestId: 'after-unknown-trade', expectedRevision: tradeRevision})).toMatchObject({
    status: 'blocked', blocker: {kind: 'trade', id: pendingTrade.id},
  });
  expect(tradeFixture.source.getSnapshot().balance).toBe(328_000);
  expect(tradeFixture.source.getSnapshot().admin.auditEvents.some((event) => event.requestId === 'after-unknown-trade')).toBe(false);

  const paymentFixture = fixture('payment-unknown');
  expect(await paymentFixture.source.payService('study-bot', 'unknown-payment', 10_050)).toMatchObject({ok: false, reason: 'unknown'});
  const paymentRevision = paymentFixture.source.getSnapshot().accountRevision!;
  expect(await paymentFixture.source.adjustUserBalance({...command, requestId: 'after-unknown-payment', expectedRevision: paymentRevision})).toMatchObject({
    status: 'blocked', blocker: {kind: 'payment', id: 'unknown-payment'},
  });
  expect(paymentFixture.source.getSnapshot().balance).toBe(328_000);
  expect(paymentFixture.source.getSnapshot().admin.auditEvents.some((event) => event.requestId === 'after-unknown-payment')).toBe(false);
});

it('rejects inconsistent audit fields and ledger metadata without changing stored data', async () => {
  const {source, values, options} = fixture();
  await source.adjustUserBalance(command);
  const key = [...values.keys()][0]!;
  const original = values.get(key)!;
  const changes: Array<(account: any) => void> = [
    (account) => { account.extras.admin.auditEvents.at(-1).subject = 'U-208'; },
    (account) => { account.extras.admin.auditEvents.at(-1).actorId = 'other'; },
    (account) => { account.extras.admin.auditEvents.at(-1).actorName = 'Другой администратор'; },
    (account) => { account.extras.admin.auditEvents.at(-1).time += 1; },
    (account) => { account.extras.admin.auditEvents.at(-1).after.totalSupplyMinor += 1; },
    (account) => { account.extras.admin.auditEvents.at(-1).before.revision += 1; },
    (account) => { account.operations.find((item: {id: string}) => item.id === command.requestId).createdAt += 1; },
  ];
  for (const change of changes) {
    const account = JSON.parse(original);
    change(account);
    const corrupt = JSON.stringify(account);
    values.set(key, corrupt);
    const restored = new DemoDataSource(options);
    expect(restored.getSnapshot().admin.auditStatus).toBe('error');
    expect(restored.getSnapshot().admin.auditEvents).toEqual([]);
    expect(restored.getAdminFinancialOperation(command.requestId)).toMatchObject({status: 'rejected', reason: 'storage'});
    expect(await restored.adjustUserBalance({...command, requestId: 'other', expectedRevision: 1})).toMatchObject({status: 'rejected', reason: 'storage'});
    expect(values.get(key)).toBe(corrupt);
  }
  values.set(key, original);
  const recovering = new DemoDataSource(options);
  const damaged = JSON.parse(original);
  damaged.extras.admin.auditEvents.at(-1).subject = 'U-208';
  values.set(key, JSON.stringify(damaged));
  const failed = new DemoDataSource(options);
  expect(await failed.reloadAdmin('users')).toEqual({ok: false, reason: 'error'});
  values.set(key, original);
  expect(await failed.reloadAdmin('users')).toEqual({ok: true});
  expect(failed.getSnapshot().admin.auditEvents).toEqual(recovering.getSnapshot().admin.auditEvents);
  const valid = new DemoDataSource(options);
  expect(valid.getSnapshot().admin.auditStatus).toBe('ready');
  expect(valid.getSnapshot().admin.auditEvents.find((event) => event.id === 'BX-E-500')).toBeDefined();
  expect(valid.getAdminFinancialOperation(command.requestId)).toMatchObject({status: 'confirmed'});
});
