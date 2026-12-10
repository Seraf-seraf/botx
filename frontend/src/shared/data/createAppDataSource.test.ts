import {createElement} from 'react';
import {render, renderHook, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {App} from '../../app/App';
import {createDemoFixtures} from './demo-fixtures';
import type {AppDataSource} from './contracts';
import {createAppDataSource} from './createAppDataSource';
import {useAppSnapshot} from './useAppSnapshot';

const ordinaryKey = 'botx.demo.v1';

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  Reflect.deleteProperty(window.navigator, 'locks');
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

describe('scenario data source', () => {
  it('isolates admin scenario sessions and preserves ordinary account storage', async () => {
    window.history.replaceState(null, '', '/?scenario=admin-shell-states&session=admin-one#/admin');
    const first = createAppDataSource();
    expect(first.getSnapshot().admin.resources.economy).toBe('error');
    await first.reloadAdmin('economy');
    expect(first.getSnapshot().admin.resources.economy).toBe('ready');
    window.history.replaceState(null, '', '/?scenario=admin-shell-states&session=admin-two#/admin');
    expect(createAppDataSource().getSnapshot().admin.resources.economy).toBe('error');
    expect(window.localStorage.getItem(ordinaryKey)).toBeNull();
    window.history.replaceState(null, '', '/#/market?demo=loading');
    expect(createAppDataSource().getSnapshot().marketStatus).toBe('loading');
  });
  it('isolates adjustment sessions from each other and the ordinary account', async () => {
    window.history.replaceState(null, '', '/?scenario=admin-adjustment&session=adjustment-one#/admin');
    const first = createAppDataSource();
    expect(await first.adjustUserBalance({recipientId: 'U-104', amountMinor: 10_000, reason: 'Исправление начисления', expectedRevision: 0, requestId: 'adjustment-test'})).toMatchObject({status: 'confirmed'});
    expect(createAppDataSource().getSnapshot().balance).toBe(338_000);
    window.history.replaceState(null, '', '/?scenario=admin-adjustment&session=adjustment-two#/admin');
    expect(createAppDataSource().getSnapshot().balance).toBe(328_000);
    expect(window.localStorage.getItem(ordinaryKey)).toBeNull();
    expect(window.localStorage.getItem('botx.demo.v2')).toBeNull();
  });
  it('isolates owner scenarios while retaining legacy aliases', () => {
    window.history.replaceState(null, '', '/?scenario=owner-ready&session=owner-one#/owner/bots');
    const ready = createAppDataSource().getSnapshot().owner;
    expect(ready.applications.find((item) => item.id === 'study-bot')?.status).toBe('draft');
    window.history.replaceState(null, '', '/?scenario=owner-empty&session=owner-two#/owner/bots');
    expect(createAppDataSource().getSnapshot().owner.bots).toEqual([]);
    window.history.replaceState(null, '', '/?scenario=owner-loading&session=owner-three#/owner/bots');
    expect(createAppDataSource().getSnapshot().owner.status).toBe('loading');
    window.history.replaceState(null, '', '/#/market?demo=loading');
    expect(createAppDataSource().getSnapshot().marketStatus).toBe('loading');
  });
  it('preserves the receiver when invoking injected class-style source methods', async () => {
    Object.defineProperty(navigator, 'locks', {configurable: true, value: {request: async (_name: string, run: () => unknown) => run()}});
    const delegate = createAppDataSource();
    const source = new Proxy(delegate, {
      get(target, property, receiver) {
        if (property === 'payService' || property === 'cancelPayment' || property === 'checkPayment') {
          return function(this: AppDataSource, ...args: unknown[]): unknown {
            expect(this).toBe(source);
            return Reflect.apply(Reflect.get(target, property), target, args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const {result, unmount} = renderHook(() => useAppSnapshot(source));
    const {payService, checkPayment, cancelPayment} = result.current;
    expect(await payService('study-bot', 'class-adapter', 10_050)).toMatchObject({ok: true});
    expect(await checkPayment('class-adapter')).toMatchObject({ok: true});
    expect(await cancelPayment('study-bot')).toEqual({ok: false, reason: 'invalid'});
    unmount();
  });
  it('rejects trades while localStorage is unavailable and can recover without losing the order', async () => {
    Object.defineProperty(navigator, 'locks', {configurable: true, value: {request: async (_name: string, run: () => unknown) => run()}});
    const getter = vi.spyOn(window, 'localStorage', 'get');
    getter.mockImplementation(() => { throw new Error('storage unavailable'); });
    const source = createAppDataSource();
    const order = {id: 'storage-order', symbol: 'QST', quantity: 3, unitPrice: 24_800, feeBps: 1000} as const;
    expect(await source.buy(order)).toEqual({ok: false, reason: 'storage'});
    expect(source.getSnapshot().balance).toBe(328_000);
    getter.mockRestore();
    expect(createAppDataSource().getSnapshot().balance).toBe(328_000);
    expect(await source.buy(order)).toMatchObject({ok: true, operation: {id: order.id}});
    expect(createAppDataSource().getSnapshot().balance).toBe(246_160);
  });
  it('renders an injected source and releases it on unmount', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {configurable: true, value: vi.fn()});
    const snapshot = createDemoFixtures(Date.now());
    const source: AppDataSource = {
      checkInitialGrant: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      saveBotVote: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      getReserveSetup: vi.fn(() => ({ok: true as const, setup: null})),
      setupReserve: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      getGlobalTradeLimit: vi.fn(() => ({ok: true as const, setting: null})),
      setGlobalTradeLimit: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      getAdminFinancialOperation: vi.fn(() => ({status: 'rejected' as const, requestId: 'test', reason: 'not-found' as const})),
      adjustUserBalance: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      mintBc: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      checkAdminFinancialOperation: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      setRewardDailyLimit: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      setInitialBalance: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      getEconomyView: vi.fn(() => ({ok: false as const, reason: 'empty' as const})),
      getAdminMarketMetrics: vi.fn(() => ({ok: false as const, reason: 'denied' as const})),
      delistMarket: vi.fn(async () => ({status: 'rejected' as const, reason: 'denied' as const})),
      getPendingDelist: vi.fn(() => undefined),
      checkDelist: vi.fn(async () => ({status: 'rejected' as const, reason: 'denied' as const})),
      getAdminVotes: vi.fn(() => ({ok: false as const, reason: 'denied' as const})),
      excludeVote: vi.fn(async () => ({ok: false as const, reason: 'denied' as const})),
      getExternalQuoteSnapshot: vi.fn(() => ({ok: false as const, reason: 'denied' as const})),
      selectAdminActivity: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getMarketTradeHistory: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getOwnTradeHistory: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getOwnerBotHistory: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getAdminActivityOperation: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getAdminIdentity: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      searchAdminIdentities: vi.fn(() => ({ok: true as const, identities: []})),
      revokeTransferPermission: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
    setMarketLimit: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
      setMarketStatus: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
      reloadAdmin: vi.fn(async () => ({ok: true} as const)),
      grantReward: vi.fn(async (command) => ({status: 'rejected' as const, requestId: command.requestId, reason: 'invalid' as const})), checkReward: vi.fn(async (requestId) => ({status: 'rejected' as const, requestId, reason: 'invalid' as const})), getReward: vi.fn(async () => null),
      findRewardRecipients: vi.fn(async () => ({ok: true as const, recipients: []})), previewReward: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})), sendTransfer: vi.fn(async (command) => ({status: 'rejected' as const, requestId: command.requestId, reason: 'invalid' as const})),
      getTransfer: vi.fn(async () => null),
      checkTransfer: vi.fn(async (requestId) => ({status: 'rejected' as const, requestId, reason: 'invalid' as const})),
      reloadTransfer: vi.fn(async () => {}),
      findTransferRecipients: vi.fn(async () => ({ok: true as const, recipients: []})),
      previewTransfer: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
      executeWalletOperation: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkWalletOperation: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      savePublicationDraft: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      moderatePublication: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      submitPublication: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      submitBotMetadata: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      submitListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkListingStatus: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      requestBotVerification: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkBotVerification: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), reloadOwner: vi.fn(async () => ({ok: true} as const)),
      saveListingDraft: vi.fn(async () => ({ok: false, reason: 'invalid', errors: {}} as const)),
      reloadNews: vi.fn(async () => ({ok: true} as const)), setNewsSubscription: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      saveMcpAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), revokeMcpAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkMcpAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      saveApiAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), revokeApiAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkApiAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      start: vi.fn(), stop: vi.fn(), setActive: vi.fn(), reloadMarket: vi.fn(),
      getSnapshot: () => snapshot,
      saveFeeSettings: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkFeeSettings: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      getListingApplications: () => snapshot.listings, returnListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), approveListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), rejectListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      subscribe: vi.fn(() => vi.fn()),
      buy: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      sell: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      checkTrade: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      claimBonus: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      getPaymentRequest: vi.fn(), payService: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      cancelPayment: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkPayment: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
    };
    window.history.replaceState(null, '', '/#/');
    const view = render(createElement(App, {source}));
    expect(screen.getByRole('link', {name: /QuestBot/})).toBeVisible();
    expect(source.start).toHaveBeenCalledTimes(1);
    const unsubscribe = vi.mocked(source.subscribe).mock.results[0]?.value;
    view.unmount();
    expect(source.stop).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('does not open a trade receipt for a payment from an injected source', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {configurable: true, value: vi.fn()});
    const initial = createDemoFixtures(Date.now());
    const snapshot = {...initial, operations: [{id: 'payment-one', kind: 'payment', symbol: 'QST', date: Date.now(), amount: 10_050} as const]};
    const source: AppDataSource = {
      checkInitialGrant: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      saveBotVote: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      getReserveSetup: vi.fn(() => ({ok: true as const, setup: null})),
      setupReserve: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      getGlobalTradeLimit: vi.fn(() => ({ok: true as const, setting: null})),
      setGlobalTradeLimit: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      getAdminFinancialOperation: vi.fn(() => ({status: 'rejected' as const, requestId: 'test', reason: 'not-found' as const})),
      adjustUserBalance: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      mintBc: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      checkAdminFinancialOperation: vi.fn(async () => ({status: 'rejected' as const, requestId: 'test', reason: 'storage' as const})),
      setRewardDailyLimit: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      setInitialBalance: vi.fn(async () => ({ok: false as const, reason: 'storage' as const})),
      getEconomyView: vi.fn(() => ({ok: false as const, reason: 'empty' as const})),
      getAdminMarketMetrics: vi.fn(() => ({ok: false as const, reason: 'denied' as const})),
      delistMarket: vi.fn(async () => ({status: 'rejected' as const, reason: 'denied' as const})),
      getPendingDelist: vi.fn(() => undefined),
      checkDelist: vi.fn(async () => ({status: 'rejected' as const, reason: 'denied' as const})),
      getAdminVotes: vi.fn(() => ({ok: false as const, reason: 'denied' as const})),
      excludeVote: vi.fn(async () => ({ok: false as const, reason: 'denied' as const})),
      getExternalQuoteSnapshot: vi.fn(() => ({ok: false as const, reason: 'denied' as const})),
      selectAdminActivity: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getMarketTradeHistory: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getOwnTradeHistory: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getOwnerBotHistory: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getAdminActivityOperation: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      getAdminIdentity: vi.fn(() => ({ok: false as const, reason: 'not-found' as const})),
      searchAdminIdentities: vi.fn(() => ({ok: true as const, identities: []})),
      revokeTransferPermission: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
    setMarketLimit: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
      setMarketStatus: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
      reloadAdmin: vi.fn(async () => ({ok: true} as const)),
      grantReward: vi.fn(async (command) => ({status: 'rejected' as const, requestId: command.requestId, reason: 'invalid' as const})), checkReward: vi.fn(async (requestId) => ({status: 'rejected' as const, requestId, reason: 'invalid' as const})), getReward: vi.fn(async () => null),
      findRewardRecipients: vi.fn(async () => ({ok: true as const, recipients: []})), previewReward: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})), sendTransfer: vi.fn(async (command) => ({status: 'rejected' as const, requestId: command.requestId, reason: 'invalid' as const})),
      getTransfer: vi.fn(async () => null),
      checkTransfer: vi.fn(async (requestId) => ({status: 'rejected' as const, requestId, reason: 'invalid' as const})),
      reloadTransfer: vi.fn(async () => {}),
      findTransferRecipients: vi.fn(async () => ({ok: true as const, recipients: []})),
      previewTransfer: vi.fn(async () => ({ok: false as const, reason: 'invalid' as const})),
      executeWalletOperation: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkWalletOperation: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      savePublicationDraft: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      moderatePublication: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      submitPublication: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      submitBotMetadata: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      submitListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkListingStatus: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      requestBotVerification: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkBotVerification: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), reloadOwner: vi.fn(async () => ({ok: true} as const)),
      saveListingDraft: vi.fn(async () => ({ok: false, reason: 'invalid', errors: {}} as const)),
      reloadNews: vi.fn(async () => ({ok: true} as const)), setNewsSubscription: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      saveMcpAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), revokeMcpAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkMcpAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      saveApiAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), revokeApiAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkApiAccess: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      start: vi.fn(), stop: vi.fn(), setActive: vi.fn(), reloadMarket: vi.fn(),
      getSnapshot: () => snapshot, subscribe: vi.fn(() => vi.fn()),
      saveFeeSettings: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkFeeSettings: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      getListingApplications: () => snapshot.listings, returnListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), approveListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), rejectListing: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      buy: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      sell: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      checkTrade: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      claimBonus: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      getPaymentRequest: vi.fn(), payService: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
      cancelPayment: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)), checkPayment: vi.fn(async () => ({ok: false, reason: 'invalid'} as const)),
    };
    window.history.replaceState(null, '', '/#/asset/QST/receipt?id=payment-one');
    const view = render(createElement(App, {source}));
    expect(screen.queryByText(/Продано|Куплено/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', {name: /QuestBot/})).toBeVisible();
    view.unmount();
  });

  it('isolates accounts and restores operation IDs in a session', async () => {
    window.localStorage.setItem(ordinaryKey, 'ordinary');
    window.localStorage.setItem('botx.demo.v2', 'ordinary-v2');
    window.history.replaceState(null, '', '/?scenario=market-paused#/');
    const first = createAppDataSource();
    const session = new URL(window.location.href).searchParams.get('session');
    expect(session).toBeTruthy();
    const quote = first.getSnapshot().quotes.find(({tradingStatus}) => tradingStatus === 'active');
    expect(quote).toBeDefined();
    if (!quote) throw new Error('active fixture missing');
    const order = {id: 'scenario-order', symbol: quote.symbol, quantity: 1, unitPrice: quote.price, feeBps: 1000};
    const result = await first.buy(order);
    expect(result.ok).toBe(true);
    const restored = createAppDataSource();
    expect(await restored.buy(order)).toEqual(result);
    expect(restored.getSnapshot().balance).toBe(first.getSnapshot().balance);
    expect(window.localStorage.getItem(ordinaryKey)).toBe('ordinary');
    window.history.replaceState(null, '', '/?scenario=market-paused#/');
    const fresh = createAppDataSource();
    expect(new URL(window.location.href).searchParams.get('session')).not.toBe(session);
    expect(fresh.getSnapshot().balance).not.toBe(first.getSnapshot().balance);
    expect(window.localStorage.getItem(ordinaryKey)).toBe('ordinary');
    expect(window.localStorage.getItem('botx.demo.v2')).toBe('ordinary-v2');
  });

  it('normalizes legacy loading and completes it through the source', () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/#/?demo=loading');
    const source = createAppDataSource();
    expect(new URL(window.location.href).searchParams.get('scenario')).toBe('market-loading');
    expect(new URL(window.location.href).searchParams.get('session')).toBeTruthy();
    expect(source.getSnapshot().marketStatus).toBe('loading');
    source.start();
    vi.runAllTimers();
    expect(source.getSnapshot().marketStatus).toBe('ready');
    source.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a paused asset visible but rejects its trade', async () => {
    window.history.replaceState(null, '', '/?scenario=market-paused#/');
    const source = createAppDataSource();
    const paused = source.getSnapshot().quotes.find(({tradingStatus}) => tradingStatus === 'paused');
    expect(paused).toBeDefined();
    if (!paused) throw new Error('paused fixture missing');
    const order = {id: 'paused-order', symbol: paused.symbol, quantity: 1, unitPrice: paused.price, feeBps: 500};
    expect(await source.buy(order)).toEqual({ok: false, reason: 'invalid'});
    expect(await source.sell(order)).toEqual({ok: false, reason: 'invalid'});
  });

  it('retries an error and cleans up the loading timer', () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/?scenario=market-error#/');
    const source = createAppDataSource();
    source.start();
    expect(source.getSnapshot().marketStatus).toBe('error');
    source.reloadMarket();
    expect(source.getSnapshot().marketStatus).toBe('loading');
    vi.runAllTimers();
    expect(source.getSnapshot().marketStatus).toBe('ready');
    source.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('does not write financial data in shared storage without an exclusive lock', async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', {configurable: true, value: undefined});
  window.history.replaceState(null, '', '/#/balance');
  const one = createAppDataSource();
  const two = createAppDataSource();
  const before = one.getSnapshot();
  expect(await one.claimBonus()).toEqual({ok: false, reason: 'storage'});
  expect(await one.buy({id: 'no-lock-buy', symbol: 'QST', quantity: 1, unitPrice: 24_800, feeBps: 500})).toEqual({ok: false, reason: 'storage'});
  expect(await one.payService('study-bot', 'no-lock-pay', 10_050)).toEqual({ok: false, reason: 'storage'});
  expect(await one.executeWalletOperation({requestId: 'no-lock-wallet', kind: 'transfer', initiatorId: 'user', sourceWalletId: 'user', destinationWalletId: 'bot', amountMinor: 100, feeMinor: 0})).toEqual({ok: false, reason: 'storage'});
  expect(await two.claimBonus()).toEqual({ok: false, reason: 'storage'});
  expect(one.getSnapshot()).toEqual(before);
  expect(window.localStorage.getItem('botx.demo.v2')).toBeNull();
  window.history.replaceState(null, '', '/?scenario=wallet-ledger-ready&session=isolated#/balance');
  expect(await createAppDataSource().claimBonus()).toMatchObject({ok: true});
  if (original) Object.defineProperty(navigator, 'locks', original);
  else Reflect.deleteProperty(navigator, 'locks');
});
