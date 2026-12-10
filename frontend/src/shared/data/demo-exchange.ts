import type {FeeSettings, MarketMetrics, Quote, Symbol, TradeSide, VoteSummary} from './contracts';
import type {Account} from './storage';
import {getWalletView} from './wallet-operations';
import {validAuditEvents} from './demo-admin';

export type MarketSort = 'price' | 'trades' | 'votes';
export type MarketDirection = 'asc' | 'desc';

export interface MarketEntry {
  readonly symbol: string;
  readonly price: number;
  readonly trades: number;
  readonly sum: number;
  readonly count: number;
  readonly tieOrder: number;
}

export interface PublishedVote {
  readonly sum: number;
  readonly count: number;
  readonly publishedOwnVote: number | null;
}

export function voteScore(sum: number, count: number): {numerator: number; denominator: number} {
  return {numerator: sum + 15, denominator: count + 5};
}

export function compareMarketEntries(a: MarketEntry, b: MarketEntry, field: MarketSort, direction: MarketDirection): number {
  let difference: number;
  if (field === 'votes') {
    if ((a.count < 3) !== (b.count < 3)) return a.count < 3 ? 1 : -1;
    if (a.count < 3) return a.tieOrder - b.tieOrder || a.symbol.localeCompare(b.symbol);
    const left = voteScore(a.sum, a.count);
    const right = voteScore(b.sum, b.count);
    difference = left.numerator * right.denominator - right.numerator * left.denominator;
    return (direction === 'asc' ? difference : -difference) || a.tieOrder - b.tieOrder || a.symbol.localeCompare(b.symbol);
  }
  difference = a[field] - b[field];
  return (direction === 'asc' ? difference : -difference) || a.symbol.localeCompare(b.symbol);
}

export function publishVote(published: PublishedVote, ownVote: number): PublishedVote {
  return {sum: published.sum - (published.publishedOwnVote ?? 0) + ownVote,
    count: published.count + (published.publishedOwnVote === null ? 1 : 0), publishedOwnVote: ownVote};
}

export const VOTE_PERIOD_MS = 15 * 60 * 1000;
export interface VoteRecord extends PublishedVote {
  readonly ownVote: number | null;
  readonly ownVotedAt?: number;
  readonly nextUpdateAt: number;
  readonly updatedAt: number;
}

export function validVoteRecords(value: unknown): value is Record<string, VoteRecord> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([symbol, entry]) => {
    if (!['QST', 'DICE', 'MUSE', 'NEKO', 'STUDY'].includes(symbol) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    const vote = (v: unknown): boolean => v === null || typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5;
    return typeof record.count === 'number' && Number.isSafeInteger(record.count) && record.count >= 0 && record.count <= 1_000_000 &&
      typeof record.sum === 'number' && Number.isSafeInteger(record.sum) && record.sum >= record.count && record.sum <= record.count * 5 &&
      vote(record.ownVote) && vote(record.publishedOwnVote) &&
      (record.ownVotedAt === undefined || typeof record.ownVotedAt === 'number' && Number.isSafeInteger(record.ownVotedAt) && record.ownVotedAt >= 0) &&
      (record.publishedOwnVote === null || record.count > 0 && typeof record.publishedOwnVote === 'number' && record.sum - record.publishedOwnVote >= record.count - 1 && record.sum - record.publishedOwnVote <= (record.count - 1) * 5) &&
      typeof record.nextUpdateAt === 'number' && Number.isSafeInteger(record.nextUpdateAt) && record.nextUpdateAt >= 0 &&
      typeof record.updatedAt === 'number' && Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0;
  });
}

export function currentVote(record: VoteRecord, now: number): VoteRecord {
  if (record.ownVote === null || record.ownVote === record.publishedOwnVote || now < record.nextUpdateAt) return record;
  return {...record, ...publishVote(record, record.ownVote), updatedAt: record.nextUpdateAt, nextUpdateAt: (Math.floor(now / VOTE_PERIOD_MS) + 1) * VOTE_PERIOD_MS};
}

const seeds: Readonly<Record<Symbol, {trades: number; sum: number; count: number; tieOrder: number}>> = {
  QST: {trades: 46, sum: 90, count: 20, tieOrder: 1},
  NEKO: {trades: 28, sum: 49, count: 11, tieOrder: 2},
  DICE: {trades: 12, sum: 15, count: 3, tieOrder: 3},
  MUSE: {trades: 0, sum: 9, count: 2, tieOrder: 4},
  STUDY: {trades: 0, sum: 0, count: 0, tieOrder: 5},
};

export function initialVote(symbol: Symbol, now: number): VoteRecord {
  const seed = seeds[symbol];
  const nextUpdateAt = (Math.floor(now / VOTE_PERIOD_MS) + 1) * VOTE_PERIOD_MS;
  return {sum: seed.sum, count: seed.count, publishedOwnVote: null, ownVote: null, updatedAt: nextUpdateAt - VOTE_PERIOD_MS, nextUpdateAt};
}

export function projectMarket(quotes: readonly Quote[], records: Readonly<Record<string, VoteRecord>>, now: number, scenario?: string, account?: Account, fees?: FeeSettings): Quote[] {
  const audit = (account?.extras?.admin as {auditEvents?: unknown} | undefined)?.auditEvents;
  const exclusions = validAuditEvents(audit) ? audit.filter((event) => event.action === 'vote-exclude' && event.subject === 'QST' && ['deleted-1', 'bot-1'].includes(String(event.before.voteId)) && event.before.value === 5) : [];
  const entries = quotes.map((quote) => {
    const seed = seeds[quote.symbol];
    const fixture = initialVote(quote.symbol, now);
    const emptyFixture = scenario === 'admin-votes-empty' ? {...fixture, count: 0, sum: 0} : fixture;
    const base = records[quote.symbol] ?? (scenario === 'vote-pending' && quote.symbol === 'QST' ? {...fixture, ownVote: 5} : emptyFixture);
    const published = currentVote(scenario === 'vote-low-count' && quote.symbol === 'QST' ? {...base, count: 2, sum: 9} : base, now);
    const applied = new Set(exclusions.filter((event) => event.subject === quote.symbol && typeof event.after.applyAt === 'number' && event.after.applyAt <= now).map((event) => event.before.voteId));
    const record = {...published, count: Math.max(0, published.count - applied.size), sum: Math.max(0, published.sum - applied.size * 5)};
    const count = scenario === 'market-votes-empty' ? 0 : record.count;
    return {quote, seed, record, count, entry: {symbol: quote.symbol, price: quote.price, trades: seed.trades, sum: record.sum, count, tieOrder: seed.tieOrder}};
  });
  const ordered = [...entries].filter(({count, quote}) => count >= 3 && quote.tradingStatus !== 'delisted').sort((a, b) => compareMarketEntries(a.entry, b.entry, 'votes', 'desc'));
  return entries.map(({quote, seed, record, count}) => {
    const stored = account && validShareReserves(account.extras?.shareReserves, account.holdings) ? account.extras.shareReserves[quote.symbol] : undefined;
    const reserve = stored ?? initialShareReserve(quote.symbol, account?.holdings[quote.symbol]?.quantity ?? 0, scenario, quote.initialIssuance);
    const pending = account?.operations.find((operation) => operation.id === account.extras?.unknownTradeId && operation.symbol === quote.symbol);
    const visibleReserve = reserve.reserveShares + (stored && pending ? (pending.kind === 'buy' ? pending.quantity ?? 0 : -(pending.quantity ?? 0)) : 0);
    const invalidReserve = reserve.issuedShares !== reserve.reserveShares + reserve.externalHeldShares + (account?.holdings[quote.symbol]?.quantity ?? 0) || quote.initialIssuance !== undefined && reserve.issuedShares !== quote.initialIssuance;
    const metrics: MarketMetrics = {basePriceMinor: quote.initialPriceMinor ?? {QST: 14_000, NEKO: 31_200, DICE: 17_600, MUSE: 9_400, STUDY: 10_000}[quote.symbol], issuedShares: reserve.issuedShares, heldShares: reserve.issuedShares - visibleReserve, holders: reserve.issuedShares === visibleReserve ? 0 : quote.symbol === 'QST' ? 20 : 140,
      trades24h: seed.trades, uniqueTraders24h: quote.symbol === 'QST' ? 10 : Math.min(seed.trades, 24), turnoverMinor24h: quote.symbol === 'QST' ? 1_845_000 : seed.trades * quote.price,
      quoteAsOf: quote.history.at(-1)?.at ?? now, dataStatus: invalidReserve ? 'error' : scenario === 'market-stale' ? 'stale' : 'ready'};
    const score = voteScore(record.sum, record.count);
    const votes: VoteSummary = {scoreNumerator: score.numerator, scoreDenominator: score.denominator, count,
      rank: count < 3 ? null : ordered.findIndex((entry) => entry.quote.symbol === quote.symbol) + 1,
      tieOrder: seed.tieOrder, ownVote: record.ownVote, updatedAt: record.updatedAt, nextUpdateAt: record.nextUpdateAt,
      pending: record.ownVote !== record.publishedOwnVote || exclusions.some((event) => event.subject === quote.symbol && typeof event.after.applyAt === 'number' && event.after.applyAt > now), status: scenario === 'market-votes-error' ? 'error' : 'ready'};
    const baseExecution = executionForQuote(quote, fees, account);
    const admin = account?.extras?.admin as {globalTradeLimit?: {amountMinor?: number}; markets?: readonly {symbol: Symbol; maxOrderGrossMinor?: number}[]} | undefined;
    const limits = [admin?.globalTradeLimit?.amountMinor, admin?.markets?.find((market) => market.symbol === quote.symbol)?.maxOrderGrossMinor].filter((value): value is number => typeof value === 'number');
    const reserveBcMinor = account ? getWalletView(account, 'system')?.balanceMinor : undefined;
    const execution = {...baseExecution, reserveShares: visibleReserve, ...(reserveBcMinor === undefined ? {} : {reserveBcMinor}), ...(limits.length ? {maxGrossMinor: Math.min(...limits)} : {})};
    return {...quote, metrics, votes, execution};
  });
}

export interface ShareReserve {
  readonly issuedShares: number;
  readonly reserveShares: number;
  readonly externalHeldShares: number;
}

export function initialShareReserve(symbol: Symbol, held: number, scenario?: string, initialIssuance?: number): ShareReserve {
  if ((scenario === 'admin-delist-ready' || scenario === 'admin-delist-error') && symbol === 'QST') return {issuedShares: 10_000, reserveShares: 10_000, externalHeldShares: 0};
  if (initialIssuance !== undefined) return {issuedShares: initialIssuance, reserveShares: Math.max(0, initialIssuance - held), externalHeldShares: 0};
  const reserveShares = scenario === 'trade-reserve-shares' && symbol === 'QST' ? 2 : symbol === 'QST' ? 2_500 : 6_000;
  const issuedShares = Math.max(10_000, reserveShares + held);
  return {issuedShares, reserveShares, externalHeldShares: issuedShares - reserveShares - held};
}

export function validShareReserves(value: unknown, holdings: Readonly<Partial<Record<Symbol, {readonly quantity: number}>>>): value is Partial<Record<Symbol, ShareReserve>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([symbol, entry]) => {
    if (!['QST', 'DICE', 'MUSE', 'NEKO', 'STUDY'].includes(symbol) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    const whole = (item: unknown): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
    return whole(record.issuedShares) && whole(record.reserveShares) && whole(record.externalHeldShares) &&
      record.issuedShares === record.reserveShares + record.externalHeldShares + (holdings[symbol as Symbol]?.quantity ?? 0);
  });
}

export function selectExecutionPrice(side: TradeSide, before: number, after: number): number {
  return side === 'buy' ? Math.max(before, after) : Math.min(before, after);
}

export function executionForQuote(quote: Quote, fees?: FeeSettings, account?: Account): NonNullable<Quote['execution']> {
  const after = quote.executionAfterMinor ?? quote.price;
  const buyPriceMinor = selectExecutionPrice('buy', quote.price, after);
  const sellPriceMinor = selectExecutionPrice('sell', quote.price, after);
  const admin = account?.extras?.admin as {globalTradeLimit?: {amountMinor?: number; revision?: number}; markets?: readonly {symbol: Symbol; maxOrderGrossMinor?: number; revision?: number}[]} | undefined;
  const market = admin?.markets?.find((item) => item.symbol === quote.symbol);
  const feeSave = account?.extras?.feeSave as {requestId?: string} | undefined;
  const revision = (side: TradeSide, price: number, fee: number): string => JSON.stringify([quote.symbol, side, quote.price, after, quote.history.at(-1)?.at ?? null, price, quote.tradingStatus, fee, feeSave?.requestId ?? null, admin?.globalTradeLimit?.amountMinor ?? null, admin?.globalTradeLimit?.revision ?? null, market?.maxOrderGrossMinor ?? null, market?.revision ?? null]);
  return {buyPriceMinor, sellPriceMinor, buyRevision: revision('buy', buyPriceMinor, fees?.buyBps ?? 500), sellRevision: revision('sell', sellPriceMinor, fees?.sellBps ?? 500)};
}
