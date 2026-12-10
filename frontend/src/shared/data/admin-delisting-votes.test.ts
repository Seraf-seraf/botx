import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('starts sell-only without changing holdings and refuses finalization while shares are held', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 11, 10), random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource(options);
  const holdings = structuredClone(source.getSnapshot().holdings);
  const command = {symbol: 'QST' as const, action: 'start' as const, reason: 'Прекращение поддержки', expectedRevision: 0, requestId: 'delist-1'};
  expect(await source.delistMarket(command)).toMatchObject({status: 'confirmed', market: {status: 'sell-only'}});
  expect(await source.delistMarket(command)).toMatchObject({status: 'confirmed', market: {status: 'sell-only'}});
  expect(source.getSnapshot().holdings).toEqual(holdings);
  expect(await source.delistMarket({...command, action: 'finalize', expectedRevision: 1, requestId: 'delist-2'})).toMatchObject({status: 'rejected', reason: 'holders'});
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().admin.markets.find((market) => market.symbol === 'QST')?.status).toBe('sell-only');
  expect(reloaded.getSnapshot().admin.auditEvents.filter((event) => event.requestId === command.requestId)).toHaveLength(1);
});

it('finalizes only at zero held shares, keeps history, and cannot be reopened by the pause command', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const initial = (at: number) => { const fixture = createDemoFixtures(at); return {...fixture, holdings: {}, quotes: fixture.quotes.map((quote) => quote.symbol === 'QST' ? {...quote, initialIssuance: 100} : quote)}; };
  const options = {storage, initial, now: () => Date.UTC(2026, 11, 10), random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource(options);
  const history = structuredClone(source.getSnapshot().operations);
  expect(await source.delistMarket({symbol: 'QST', action: 'start', reason: 'Закрытие', expectedRevision: 0, requestId: 'start'})).toMatchObject({status: 'confirmed'});
  const command = {symbol: 'QST' as const, action: 'finalize' as const, reason: 'Остатков нет', expectedRevision: 1, requestId: 'final'};
  expect(await source.delistMarket(command)).toMatchObject({status: 'confirmed', market: {status: 'delisted'}});
  expect(source.getSnapshot().operations).toEqual(history);
  expect(await source.setMarketStatus('QST', 'active', 'Вернуть', 2, 'illegal-resume')).toMatchObject({ok: false, reason: 'conflict'});
  const reloaded = new DemoDataSource(options);
  expect(await reloaded.checkDelist('final')).toMatchObject({status: 'confirmed', market: {status: 'delisted'}});
  expect(await reloaded.delistMarket(command)).toMatchObject({status: 'confirmed', market: {status: 'delisted'}});
  expect(reloaded.getSnapshot().admin.auditEvents.filter((event) => event.requestId === 'final')).toHaveLength(1);
});

it('blocks purchases but permits sales after delisting starts, and resumes only by an explicit command', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 11, 10), random: () => 0.5, schedule: () => () => {}});
  expect(await source.delistMarket({symbol: 'QST', action: 'start', reason: 'Закрытие', expectedRevision: 0, requestId: 'begin-trades'})).toMatchObject({status: 'confirmed'});
  const order = {id: 'sell-only-order', symbol: 'QST' as const, quantity: 3, unitPrice: 24_800, feeBps: 1_000};
  expect(await source.buy(order)).toEqual({ok: false, reason: 'invalid'});
  const quoteRevision = source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.execution?.sellRevision;
  expect(quoteRevision).toBeDefined();
  expect(await source.sell({...order, quoteRevision: quoteRevision!})).toMatchObject({ok: true});
  expect(await source.delistMarket({symbol: 'QST', action: 'resume', reason: 'Продолжение торговли', expectedRevision: 1, requestId: 'resume-trades'})).toMatchObject({status: 'confirmed', market: {status: 'active'}});
  expect(source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.tradingStatus).toBe('active');
});

it('excludes only a known invalid vote, publishes the correction later, and leaves money and shares unchanged', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  let now = Date.UTC(2026, 11, 10, 14, 3);
  const options = {storage, initial: createDemoFixtures, now: () => now, random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource(options);
  const before = structuredClone(source.getSnapshot());
  const valid = {symbol: 'QST' as const, voteId: 'player-1', reason: 'Проверка', expectedRevision: 0, requestId: 'vote-1'};
  expect(await source.excludeVote(valid)).toMatchObject({ok: false, reason: 'invalid'});
  const invalid = {...valid, voteId: 'deleted-1', requestId: 'vote-2'};
  expect(await source.excludeVote(invalid)).toMatchObject({ok: true});
  expect(await source.excludeVote(invalid)).toMatchObject({ok: true});
  expect(source.getSnapshot().quotes.find((q) => q.symbol === 'QST')?.votes?.count).toBe(20);
  expect(source.getSnapshot().holdings).toEqual(before.holdings);
  expect(source.getSnapshot().balance).toBe(before.balance);
  expect(source.getSnapshot().operations).toEqual(before.operations);
  expect(source.getSnapshot().fees).toEqual(before.fees);
  expect(source.getSnapshot().wallets).toEqual(before.wallets);
  expect(source.getSnapshot().walletHistory).toEqual(before.walletHistory);
  now = Date.UTC(2026, 11, 10, 14, 16);
  const reloaded = new DemoDataSource(options);
  expect(reloaded.getSnapshot().quotes.find((q) => q.symbol === 'QST')?.votes?.count).toBe(19);
  expect(reloaded.getSnapshot().quotes.find((q) => q.symbol === 'QST')?.votes).toMatchObject({scoreNumerator: 100, scoreDenominator: 24});
  expect(reloaded.getSnapshot().quotes.find((q) => q.symbol === 'QST')?.price).toBe(before.quotes.find((q) => q.symbol === 'QST')?.price);
  expect(reloaded.getSnapshot().admin.auditEvents.filter((event) => event.requestId === 'vote-2')).toHaveLength(1);
});

it('shows the current player vote instead of attributing a fixture vote to that player', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 11, 10), random: () => 0.5, schedule: () => () => {}});
  expect(source.getAdminVotes('QST')).toMatchObject({ok: true, votes: expect.not.arrayContaining([expect.objectContaining({name: '@seraf'})])});
  expect(await source.saveBotVote('QST', 2)).toEqual({ok: true});
  expect(source.getAdminVotes('QST')).toMatchObject({ok: true, votes: expect.arrayContaining([expect.objectContaining({name: '@seraf', value: 2, account: 'active', time: Date.UTC(2026, 11, 10)})])});
});

it('keeps the empty moderation list consistent with the rating count', () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 11, 10), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-votes-empty'});
  expect(source.getAdminVotes('QST')).toEqual({ok: true, votes: []});
  expect(source.getSnapshot().quotes.find((quote) => quote.symbol === 'QST')?.votes).toMatchObject({count: 0, rank: null});
});

it('returns only the selected market trades and the owner bot wallet history, preserving both after reload', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29, 8), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-activity'};
  const source = new DemoDataSource(options);
  const market = source.getMarketTradeHistory('QST');
  const bot = source.getOwnerBotHistory('telegram-1001');
  expect(market).toMatchObject({ok: true});
  expect(bot).toMatchObject({ok: true, operations: expect.arrayContaining([expect.objectContaining({id: 'BX-R-190'})])});
  if (!market.ok || !bot.ok) throw new Error('history unavailable');
  expect(market.operations.every((item) => item.symbol === 'QST' && (item.kind === 'buy' || item.kind === 'sell'))).toBe(true);
  expect(bot.operations.every((item) => item.sourceWalletId === 'telegram-1001' || item.destinationWalletId === 'telegram-1001')).toBe(true);
  expect(source.getOwnerBotHistory('missing')).toEqual({ok: false, reason: 'not-found'});
  const restored = new DemoDataSource(options);
  expect(restored.getMarketTradeHistory('QST')).toEqual(market);
  expect(restored.getOwnerBotHistory('telegram-1001')).toEqual(bot);
  expect(await source.saveBotVote('QST', 4)).toEqual({ok: true});
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = [];
  values.set(key, JSON.stringify(account));
  const restricted = new DemoDataSource(options);
  expect(restricted.getMarketTradeHistory('QST')).toEqual({ok: false, reason: 'denied'});
  expect(restricted.getOwnTradeHistory('QST')).toEqual(market);
  expect(restricted.getOwnerBotHistory('telegram-1001')).toMatchObject({ok: true, operations: expect.arrayContaining([expect.objectContaining({id: 'BX-R-190'})])});
});

it('does not present an unresolved trade as a completed market operation', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'trade-unknown'});
  const order = {id: 'history-pending', symbol: 'QST' as const, quantity: 3, unitPrice: 24_800, feeBps: 1_000};
  expect(await source.buy(order)).toEqual({ok: false, reason: 'unknown'});
  expect(source.getMarketTradeHistory('QST')).toMatchObject({ok: true, operations: expect.not.arrayContaining([expect.objectContaining({id: order.id})])});
  expect(await source.checkTrade(order.id)).toMatchObject({ok: true});
  expect(source.getMarketTradeHistory('QST')).toMatchObject({ok: true, operations: expect.arrayContaining([expect.objectContaining({id: order.id})])});
});

it('checks an unknown result after reload and handles denied and failed storage without duplicating audit', async () => {
  const values = new Map<string, string>();
  const storage = {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
  const options = {storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 11, 10), random: () => 0.5, schedule: () => () => {}, scenario: 'admin-delist-unknown'};
  const source = new DemoDataSource(options);
  const command = {symbol: 'QST' as const, action: 'start' as const, reason: 'Проверка', expectedRevision: 0, requestId: 'unknown-start'};
  expect(await source.delistMarket(command)).toMatchObject({status: 'unknown'});
  const reloaded = new DemoDataSource(options);
  expect(await reloaded.delistMarket(command)).toMatchObject({status: 'unknown'});
  expect(await reloaded.checkDelist(command.requestId)).toMatchObject({status: 'confirmed', market: {status: 'sell-only'}});
  expect(await reloaded.delistMarket(command)).toMatchObject({status: 'confirmed'});
  expect(reloaded.getSnapshot().admin.auditEvents.filter((event) => event.requestId === command.requestId)).toHaveLength(1);
  const key = [...values.keys()][0]!;
  const account = JSON.parse(values.get(key)!);
  account.extras.admin.context.permissions = [];
  values.set(key, JSON.stringify(account));
  expect(await new DemoDataSource(options).delistMarket({...command, action: 'resume', expectedRevision: 1, requestId: 'denied'})).toMatchObject({status: 'rejected', reason: 'denied'});
  const errorSource = new DemoDataSource({...options, storage: {getItem: () => null, setItem: () => {}}, scenario: 'admin-delist-error'});
  expect(await errorSource.delistMarket({...command, action: 'finalize', expectedRevision: 1, requestId: 'failure'})).toMatchObject({status: 'rejected', reason: 'storage'});
});
