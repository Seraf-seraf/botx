import {describe, expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {tradePreview} from './trade-preview';
import type {AccountStorage} from './storage';

function memory(): AccountStorage {
  const values = new Map<string, string>();
  return {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
}
function source(storage: AccountStorage, scenario?: string): DemoDataSource {
  return new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, ...(scenario ? {scenario} : {})});
}
const order = {id: 'trade-reserve-test', symbol: 'QST' as const, quantity: 3, unitPrice: 24_800, feeBps: 1_000};

describe('exchange trades', () => {
  it('uses 10% and rounds in minor units', () => {
    expect(tradePreview('buy', 3, 24_800, 1_000)).toEqual({gross: 74_400, fee: 7_440, total: 81_840});
    expect(tradePreview('sell', 3, 24_800, 1_000)).toEqual({gross: 74_400, fee: 7_440, total: 66_960});
    expect(tradePreview('buy', 14, 24_800, 1_000)).toEqual({gross: 347_200, fee: 34_720, total: 381_920});
  });
  it('refuses an unavailable share reserve without changing account data', async () => {
    const data = source(memory(), 'trade-reserve-shares');
    const before = data.getSnapshot();
    expect(await data.buy(order)).toEqual({ok: false, reason: 'reserve-shares'});
    expect(data.getSnapshot()).toEqual(before);
  });
  it('refuses a sale without enough system BC', async () => {
    const data = source(memory(), 'trade-reserve-bc');
    const before = data.getSnapshot();
    expect(await data.sell(order)).toEqual({ok: false, reason: 'reserve-bc'});
    expect(data.getSnapshot()).toEqual(before);
  });
  it('moves buy proceeds into the common system wallet once', async () => {
    const storage = memory();
    const data = source(storage);
    const before = data.getSnapshot();
    const system = before.wallets?.find(({id}) => id === 'system')?.balanceMinor;
    expect(system).toBeDefined();
    expect(await data.buy(order)).toMatchObject({ok: true});
    expect(data.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')?.metrics?.heldShares).toBe(7_503);
    expect(data.getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe(system! + 81_840);
    expect(await data.buy(order)).toMatchObject({ok: true});
    expect(source(storage).getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe(system! + 81_840);
  });
});

it('hides both sides of an unknown trade until the original request is checked', async () => {
  const storage = memory();
  const data = source(storage, 'trade-unknown');
  const before = data.getSnapshot();
  expect(await data.buy(order)).toEqual({ok: false, reason: 'unknown'});
  expect(data.getSnapshot().balance).toBe(before.balance);
  expect(data.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')?.metrics?.heldShares).toBe(before.quotes.find(({symbol}) => symbol === 'QST')?.metrics?.heldShares);
  expect(data.getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe(before.wallets?.find(({id}) => id === 'system')?.balanceMinor);
  expect(await data.buy({...order, id: 'concurrent-trade'})).toMatchObject({ok: false, reason: 'blocked', blocker: {kind: 'trade', id: order.id}});
  expect(await data.mintBc({requestId: 'concurrent-mint', amountMinor: 100, reason: 'Пополнение', expectedRevision: 0})).toMatchObject({status: 'blocked', blocker: {kind: 'trade', id: order.id}});
  const restored = source(storage, 'trade-unknown');
  expect(restored.getSnapshot().balance).toBe(before.balance);
  expect(restored.getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe(before.wallets?.find(({id}) => id === 'system')?.balanceMinor);
  expect(await restored.checkTrade(order.id)).toMatchObject({ok: true});
  expect(restored.getSnapshot().balance).toBe(before.balance - 81_840);
  expect(restored.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')?.metrics?.heldShares).toBe(7_503);
  expect(restored.getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe((before.wallets?.find(({id}) => id === 'system')?.balanceMinor ?? 0) + 81_840);
  expect(await restored.checkTrade(order.id)).toMatchObject({ok: true});
});

it('pays a sale from the same system wallet and does not add its fee twice', async () => {
  const storage = memory();
  const data = source(storage);
  const before = data.getSnapshot();
  const system = before.wallets?.find(({id}) => id === 'system')?.balanceMinor ?? 0;
  expect(await data.sell(order)).toMatchObject({ok: true});
  expect(data.getSnapshot().balance).toBe(before.balance + 66_960);
  expect(data.getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe(system - 66_960);
  expect(source(storage).getSnapshot().wallets?.find(({id}) => id === 'system')?.balanceMinor).toBe(system - 66_960);
});

it('grants the initial balance once only after the system reserve is funded', async () => {
  const storage = memory();
  const data = source(storage, 'initial-grant-pending');
  expect(data.getSnapshot().balance).toBe(0);
  expect(await data.checkInitialGrant()).toMatchObject({ok: true, status: 'pending'});
  expect(data.getSnapshot().balance).toBe(0);
  const setup = await data.setupReserve({requestId: 'setup-initial', amountMinor: 100, reason: 'Стартовый резерв', expectedRevision: 0});
  expect(setup.status).toBe('confirmed');
  expect(await data.checkInitialGrant()).toMatchObject({ok: true, status: 'pending'});
  const minted = await data.mintBc({requestId: 'fund-initial', amountMinor: 4_999_900, reason: 'Пополнение резерва', expectedRevision: 1});
  expect(minted.status).toBe('confirmed');
  expect(await data.checkInitialGrant()).toMatchObject({ok: true, status: 'granted'});
  expect(data.getSnapshot().balance).toBe(5_000_000);
  expect(await data.checkInitialGrant()).toMatchObject({ok: true, status: 'granted'});
  const restored = source(storage, 'initial-grant-pending');
  expect(restored.getSnapshot().balance).toBe(5_000_000);
  expect(restored.getSnapshot().operations.filter(({id}) => id === 'initial-grant-1')).toHaveLength(1);
});

it('uses the conservative execution price and rejects stale quote revisions', async () => {
  const {selectExecutionPrice} = await import('./demo-exchange');
  expect(selectExecutionPrice('buy', 24_800, 26_000)).toBe(26_000);
  expect(selectExecutionPrice('sell', 24_800, 24_000)).toBe(24_000);
  const data = source(memory());
  const before = data.getSnapshot();
  expect(await data.buy({...order, quoteRevision: 'stale'})).toEqual({ok: false, reason: 'price-changed'});
  expect(data.getSnapshot()).toEqual(before);
  const revision = before.quotes.find(({symbol}) => symbol === 'QST')?.execution?.buyRevision;
  expect(revision).toBeDefined();
  expect(await data.buy({...order, quoteRevision: revision!})).toMatchObject({ok: true});
});

it('requires a current revision after conditions change, including after reload', async () => {
  const storage = memory();
  const data = source(storage);
  const oldRevision = data.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision;
  expect(await data.setGlobalTradeLimit(1_000_000, 'Лимит', 0, 'new-limit')).toMatchObject({ok: true});
  const before = data.getSnapshot();
  expect(await data.buy(order)).toEqual({ok: false, reason: 'price-changed'});
  expect(await data.buy({...order, quoteRevision: oldRevision})).toEqual({ok: false, reason: 'price-changed'});
  expect(data.getSnapshot()).toEqual(before);
  const restored = source(storage);
  expect(await restored.buy(order)).toEqual({ok: false, reason: 'price-changed'});
  const revision = restored.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision;
  expect(await restored.buy({...order, quoteRevision: revision})).toMatchObject({ok: true});
});

it('invalidates an old revision when fees change and then return to their original values', async () => {
  const data = source(memory());
  const oldRevision = data.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision;
  const fees = data.getSnapshot().fees;
  expect(await data.saveFeeSettings({...fees, buyBps: 500}, 'fee-change')).toMatchObject({ok: true});
  expect(await data.saveFeeSettings(fees, 'fee-restore')).toMatchObject({ok: true});
  expect(await data.buy({...order, quoteRevision: oldRevision})).toEqual({ok: false, reason: 'price-changed'});
  expect(await data.buy(order)).toEqual({ok: false, reason: 'price-changed'});
});

it('invalidates an older quote when its timestamp changes without a price movement', async () => {
  let now = Date.UTC(2026, 10, 29);
  let tick: (() => void) | undefined;
  const data = new DemoDataSource({storage: memory(), initial: createDemoFixtures, now: () => now, random: () => 0.5,
    schedule: (callback) => { tick = callback; return () => {}; }});
  data.setActive(true);
  data.start();
  const oldRevision = data.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision;
  now += 60_000;
  expect(tick).toBeDefined();
  tick!();
  expect(data.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.price).toBe(order.unitPrice);
  expect(await data.buy({...order, quoteRevision: oldRevision})).toEqual({ok: false, reason: 'price-changed'});
  expect(await data.buy(order)).toEqual({ok: false, reason: 'price-changed'});
});
