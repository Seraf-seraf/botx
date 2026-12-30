import type {MarketDiagnostics, QuoteSourceInfo} from './admin-contracts';
import {daysPerWeek} from './contracts';
import type {MarketIdentity, MarketOrder, MarketPageData, MarketPoint, MarketRange, MarketSeries, PublishedMarket,
  PublishedRating, RankedMarket, SourceStatus, TradingStatus} from './contracts';
import type {EconomyClient} from './economy-client';
import {count, decimal, instant, positiveInt64, record} from './wire-values';

const maxMarketItems = 25;
const minimumRankedVotes = 3n;
const maxHistoryPoints = 480;
const maxSnapshotAttempts = 2;
const legacyPriceFields = ['H', 'S', 'A', 'D', 'L', 'Lwindow', 'windowStart'] as const;

function noLegacyPriceFields(v: Record<string, unknown>): boolean {
  return legacyPriceFields.every((field): boolean => !(field in v));
}

function sourceStatus(value: unknown): value is SourceStatus {
  return value === 'fresh' || value === 'stale' || value === 'unavailable';
}

function marketFields(v: Record<string, unknown>): boolean {
  return positiveInt64(v.marketId) && positiveInt64(v.botId) &&
    typeof v.username === 'string' && /^[a-z0-9_]+$/.test(v.username) &&
    typeof v.ticker === 'string' && /^[A-Z][A-Z0-9]{0,15}$/.test(v.ticker);
}

function identity(v: unknown): v is MarketIdentity {
  return record(v) && marketFields(v) && positiveInt64(v.issuedQuantity);
}

function summary(v: unknown): v is PublishedRating {
  return record(v) && count(v.n) && instant(v.publishedAt) && typeof v.score === 'string' &&
    /^(?:[1-4]\.\d{2}|5\.00)$/.test(v.score) &&
    (BigInt(v.n) < minimumRankedVotes ? v.rank === null : positiveInt64(v.rank));
}

export function weeklyPrices(v: unknown): boolean {
  return v === undefined || (Array.isArray(v) && v.length <= daysPerWeek && v.every(positiveInt64));
}

function leaderboard(v: unknown): v is RankedMarket {
  return record(v) && marketFields(v) && positiveInt64(v.priceMinor) && weeklyPrices(v.weekPricesMinor) &&
    count(v.T24h) && count(v.U24h) && summary(v.voteSummary);
}

function point(v: unknown): v is MarketPoint {
  return record(v) && positiveInt64(v.revision) && positiveInt64(v.priceMinor) && instant(v.asOf);
}

function pricingModel(v: Record<string, unknown>, issued: string): boolean {
  if (v.pricingModel === 'amm') return positiveInt64(v.virtualSharesAtOpen) &&
    BigInt(v.virtualSharesAtOpen) === BigInt(issued) * 2n && v.spreadPercent === '10';
  return v.pricingModel === undefined && v.virtualSharesAtOpen === undefined && v.spreadPercent === undefined &&
    (v.tradingStatus === 'settled' || v.tradingStatus === 'delisted');
}

export function tradingStatus(v: unknown): v is TradingStatus {
  return v === 'awaiting_open' || v === 'listed' || v === 'suspended' || v === 'sell_only' ||
    v === 'settled' || v === 'delisted';
}

function availability(v: Record<string, unknown>, issued: string, held: string): boolean {
  if ((v.ownQuantity !== undefined && (!count(v.ownQuantity) || BigInt(v.ownQuantity) > BigInt(held))) ||
      (v.buyoutPending !== undefined && typeof v.buyoutPending !== 'boolean') ||
      (v.buyoutPending && (v.tradingStatus !== 'sell_only' || v.sellEnabled)) ||
      (v.buyoutReceiptId !== undefined && (!positiveInt64(v.buyoutReceiptId) ||
        (v.tradingStatus !== 'settled' && v.tradingStatus !== 'delisted'))) ||
      (v.sellRate !== undefined && (typeof v.sellRate !== 'string' || !/^\d+(\.\d+)?$/.test(v.sellRate)))) return false;
  // A published pre-trading snapshot may have no administrative revision.
  if (v.tradingStatus === undefined) return v.tradingEnabled === false && !v.buyEnabled && !v.sellEnabled;
  if (!tradingStatus(v.tradingStatus) || !positiveInt64(v.marketRevision) || !instant(v.serverTime) ||
      typeof v.buyEnabled !== 'boolean' || typeof v.sellEnabled !== 'boolean' || !count(v.availableToBuy) ||
      (v.deadline !== undefined && !instant(v.deadline))) return false;
  const reserved = v.heldForBuy === undefined ? '0' : v.heldForBuy;
  if (!count(reserved) || BigInt(reserved) > BigInt(issued) - BigInt(held)) return false;
  const playerFields = v.availableToSell !== undefined || v.hasActiveQuote !== undefined;
  if (playerFields && (!count(v.availableToSell) || typeof v.hasActiveQuote !== 'boolean' ||
      !count(v.ownQuantity) || BigInt(v.availableToSell) > BigInt(v.ownQuantity))) return false;
  const listed = v.tradingStatus === 'listed';
  const sale = v.tradingStatus === 'sell_only' && instant(v.deadline);
  const freeShares = BigInt(issued) - BigInt(held) - BigInt(reserved);
  return v.tradingEnabled === (v.buyEnabled || v.sellEnabled) && (!v.buyEnabled || listed) &&
    (!v.sellEnabled || listed || sale) && (v.tradingStatus !== 'sell_only' || sale) &&
    BigInt(v.availableToBuy) === (v.buyEnabled ? freeShares : 0n);
}

function published(v: unknown): v is PublishedMarket {
  return record(v) && noLegacyPriceFields(v) && identity(v) && point(v) && v.status === 'open' && pricingModel(v, v.issuedQuantity) &&
    typeof v.tradingEnabled === 'boolean' &&
    positiveInt64(v.capitalizationMinor) && count(v.turnoverMinor) && count(v.N) && count(v.Q) && count(v.T24h) &&
    count(v.U24h) && typeof v.activityTrusted === 'boolean' && sourceStatus(v.sourceStatus) &&
    (v.activityTrusted ? sourceStatus(v.dataStatus) : v.dataStatus === 'untrusted') &&
    BigInt(v.priceMinor) * BigInt(v.issuedQuantity) === BigInt(v.capitalizationMinor) &&
    BigInt(v.N) <= BigInt(v.Q) && BigInt(v.Q) <= BigInt(v.issuedQuantity) && (v.T24h === '0') === (v.U24h === '0') &&
    weeklyPrices(v.weekPricesMinor) && availability(v, v.issuedQuantity, v.Q) &&
    (v.voteSummary === undefined || summary(v.voteSummary));
}

function diagnostics(v: unknown): v is MarketDiagnostics {
  if (!record(v) || !identity(v) || !positiveInt64(v.basePriceMinor) || !positiveInt64(v.baseCapitalizationMinor) ||
      !count(v.reserveQuantity) || BigInt(v.basePriceMinor) * BigInt(v.issuedQuantity) !== BigInt(v.baseCapitalizationMinor)) return false;
  if (v.status === 'awaiting_open') return v.reserveQuantity === v.issuedQuantity;
  if (!published(v) || BigInt(v.reserveQuantity) + BigInt(v.Q) !== BigInt(v.issuedQuantity) || !decimal(v.K) ||
      (v.snapshotId !== undefined && !positiveInt64(v.snapshotId)) ||
      (v.lastGrowthAt !== undefined && !instant(v.lastGrowthAt))) return false;
  if (v.version === 'PriceStrategyV3') {
    return v.precisionVersion === 'rat-amm-v1' && v.pricingModel === 'amm' &&
      (v.sourceStatus === 'unavailable' ? v.snapshotId === undefined : positiveInt64(v.snapshotId));
  }
  return (v.version === 'PriceStrategyV1' || v.version === 'PriceStrategyV2') &&
    (v.precisionVersion === 'rat-decay-v1' || v.precisionVersion === 'rat-decay-v2') &&
    (v.tradingStatus === 'settled' || v.tradingStatus === 'delisted') &&
    v.pricingModel === undefined && v.virtualSharesAtOpen === undefined && v.spreadPercent === undefined;
}

function sourceInfo(v: unknown): v is QuoteSourceInfo {
  if (!record(v) || v.provider !== 'Bybit' || !sourceStatus(v.status) || !decimal(v.K) || !count(v.attempts) ||
      (v.lastAttemptAt !== undefined && !instant(v.lastAttemptAt)) ||
      (v.lastError !== undefined && typeof v.lastError !== 'string')) return false;
  if (v.status === 'unavailable') return v.K === '1' && v.snapshotId === undefined;
  return positiveInt64(v.snapshotId) && instant(v.slot) && instant(v.btcAt) && instant(v.gramAt) &&
    instant(v.lastSuccessAt) && decimal(v.btcChangePercent) && decimal(v.gramChangePercent);
}

function history(v: unknown, id: string, range: MarketRange): v is MarketSeries {
  if (!record(v) || v.marketId !== id || v.range !== range || !instant(v.asOf) || !Array.isArray(v.points) ||
      !v.points.length || v.points.length > maxHistoryPoints || !v.points.every(point)) return false;
  let previous: MarketPoint | undefined;
  for (const item of v.points) {
    if (previous && (BigInt(item.revision) <= BigInt(previous.revision) || Date.parse(item.asOf) < Date.parse(previous.asOf))) return false;
    previous = item;
  }
  return previous?.asOf === v.asOf;
}

function invalid(): never {
  throw new Error('Invalid pricing response');
}

export interface AssetData {
  quote: PublishedMarket;
  series: MarketSeries;
}

export class PricingClient {
  constructor(private readonly api: EconomyClient) {}

  private get(path: string, signal: AbortSignal): Promise<unknown> {
    return this.api.request(path, 'GET', undefined, {signal, keepSessionOnForbidden: true});
  }

  async list(search: string, cursor: string, signal: AbortSignal, order?: MarketOrder): Promise<MarketPageData> {
    const params = new URLSearchParams();
    if (order) {
      params.set('top', order.top);
      params.set('direction', order.direction);
    }
    if (search.trim()) params.set('search', search.trim());
    if (cursor) params.set('cursor', cursor);
    const value = await this.get('/markets' + (params.size ? '?' + params : ''), signal);
    if (!record(value) || !Array.isArray(value.items) || value.items.length > maxMarketItems) invalid();
    const {items, publishedAt, nextCursor: next} = value;
    let page: MarketPageData;
    if (order) {
      if (!items.every(leaderboard) || (publishedAt !== null && !instant(publishedAt)) ||
        items.some((item: RankedMarket): boolean => item.voteSummary.publishedAt !== publishedAt)) invalid();
      page = {items, publishedAt};
    } else {
      if (!items.every(published)) invalid();
      page = {items};
    }
    if (new Set(page.items.map((item: PublishedMarket | RankedMarket): string => item.marketId)).size !== items.length) invalid();
    if (next === undefined) return page;
    const last = items.at(-1);
    if (!last || typeof next !== 'string' || next === cursor ||
      (order ? !/^[a-zA-Z0-9_-]+$/.test(next) : next !== last.priceMinor + ':' + last.marketId)) invalid();
    return {...page, nextCursor: next};
  }

  async market(id: string, signal: AbortSignal): Promise<PublishedMarket> {
    if (!positiveInt64(id)) invalid();
    const value = await this.get('/markets/' + id, signal);
    if (!published(value) || value.marketId !== id) invalid();
    return value;
  }

  async asset(id: string, range: MarketRange, signal: AbortSignal): Promise<AssetData> {
    if (!positiveInt64(id)) invalid();
    // A server tick can land between the two GETs. Never join two revisions.
    for (let attempt = 0; attempt < maxSnapshotAttempts; attempt++) {
      signal.throwIfAborted();
      const [quote, series] = await Promise.all([
        this.market(id, signal), this.get('/markets/' + id + '/history?range=' + range, signal),
      ]);
      if (!history(series, id, range)) invalid();
      const last = series.points.at(-1);
      if (quote.asOf === series.asOf && last?.revision === quote.revision && last.priceMinor === quote.priceMinor) {
        return {quote, series};
      }
    }
    return invalid();
  }

  async metrics(id: string, signal: AbortSignal): Promise<MarketDiagnostics> {
    if (!positiveInt64(id)) invalid();
    const value = await this.get('/admin/markets/' + id + '/metrics', signal);
    if (!diagnostics(value) || value.marketId !== id) invalid();
    return value;
  }

  async source(signal: AbortSignal): Promise<QuoteSourceInfo> {
    const value = await this.get('/admin/quote-source', signal);
    if (!sourceInfo(value)) invalid();
    return value;
  }
}
