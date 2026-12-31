import type {
  Delisting,
  MarketCommand,
  MarketEvent,
  MarketResult,
  MarketTrade,
  MarketTrades,
  Payout,
  TradingMarket,
} from './admin-contracts';
import type {
  ExecutionQuote,
  PortfolioPosition,
  PersonalReceipt,
  Portfolio,
  TradingPage,
  TradeResult,
  TradeSide,
  TradeTerms,
  Valuation,
} from './contracts';
import {ApiError} from './economy-client';
import type {EconomyClient, Session} from './economy-client';
import {tradingStatus, weeklyPrices} from './pricing-client';
import {walletFee} from './wallet-values';
import {count, decimal, instant, positiveInt64 as positive, record} from './wire-values';

const storageKey = 'botx.pending.trading';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const pageSize = 20;
export type TradingOutcome = TradeResult | MarketResult;
export type TradingCommand = {quote: ExecutionQuote; allowSlippage: boolean} | MarketCommand;
interface Pending {
  userId: string;
  requestId: string;
  command?: TradingCommand;
  missing?: boolean;
}

function invalid(): never {
  throw new Error('Invalid trading response');
}

function integer(value: unknown): value is string {
  return typeof value === 'string' && /^-?(0|[1-9]\d*)$/.test(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function terms(v: unknown, allowZero = false): v is TradeTerms {
  if (
    !record(v) ||
    !positive(v.marketId) ||
    !text(v.ticker) ||
    !positive(v.quantity) ||
    (v.side !== 'buy' && v.side !== 'sell') ||
    !count(v.priceMinor) ||
    !count(v.grossMinor) ||
    !count(v.feeMinor) ||
    !count(v.netMinor)
  )
    return false;
  if (v.priceMinor === '0') {
    if (v.grossMinor !== '0' || v.feeMinor !== '0' || v.netMinor !== '0' || typeof v.rate !== 'string') return false;
    if (!allowZero) return text(v.code) && v.rate === '' && (v.priceBasis === undefined || v.priceBasis === 'unit');
    return v.priceBasis === undefined || v.priceBasis === 'unit' || v.priceBasis === 'average';
  }
  const gross = BigInt(v.grossMinor);
  const fee = BigInt(v.feeMinor);
  if (v.priceBasis !== undefined && v.priceBasis !== 'unit' && v.priceBasis !== 'average') return false;
  const price = BigInt(v.priceMinor);
  const quantity = BigInt(v.quantity);
  const validPrice = v.priceBasis === 'average'
    ? (2n * price - 1n) * quantity <= 2n * gross && 2n * gross < (2n * price + 1n) * quantity
    : price * quantity === gross;
  return (
    typeof v.rate === 'string' &&
    /^\d+(\.\d+)?$/.test(v.rate) &&
    validPrice &&
    (allowZero || walletFee(v.grossMinor, v.rate) === v.feeMinor) &&
    BigInt(v.netMinor) === (v.side === 'buy' ? gross + fee : gross - fee)
  );
}

export function validQuote(v: unknown, historical = false): v is ExecutionQuote {
  if (
    !record(v) ||
    !terms(v) ||
    !instant(v.issuedAt) ||
    (!historical && !instant(v.serverTime)) ||
    (v.serverTime !== undefined && !instant(v.serverTime)) ||
    (v.state !== undefined && !['active', 'executed', 'released', 'canceled', 'rejected'].includes(String(v.state))) ||
    (v.agent !== undefined && typeof v.agent !== 'boolean') ||
    !positive(v.marketRevision) ||
    !positive(v.policyRevision) ||
    !count(v.availableMinor) ||
    !count(v.positionQuantity) ||
    !count(v.reserveQuantity) ||
    !count(v.beforePriceMinor) ||
    !count(v.afterPriceMinor) ||
    (v.deadline !== undefined && !instant(v.deadline)) ||
    (v.tradeLimitMinor !== undefined && !count(v.tradeLimitMinor)) ||
    (v.maxOrderGrossMinor !== undefined && !positive(v.maxOrderGrossMinor))
  )
    return false;
  if (v.code !== undefined) return text(v.code) && v.quoteId === undefined && v.expiresAt === undefined && v.state === undefined;
  const liveModel = v.version === 'PriceStrategyV3' && v.priceBasis === 'average' && v.spreadPercent === '10';
  const historicalModel = historical && (v.version === 'PriceStrategyV1' || v.version === 'PriceStrategyV2') &&
    (v.priceBasis === undefined || v.priceBasis === 'unit') && v.spreadPercent === undefined;
  const preview = v.quoteId === undefined;
  if (preview) return v.expiresAt === undefined && v.state === undefined && text(v.version) && (liveModel || historicalModel);
  return (
    text(v.quoteId) &&
    uuid.test(v.quoteId) &&
    instant(v.expiresAt) &&
    text(v.version) &&
    (liveModel || historicalModel) &&
    (historical ? Date.parse(v.expiresAt) - Date.parse(v.issuedAt) === 30_000 ||
      Date.parse(v.expiresAt) - Date.parse(v.issuedAt) === 3_000 :
      Date.parse(v.expiresAt) - Date.parse(v.issuedAt) === 3_000 && v.state !== undefined) &&
    positive(v.priceMinor) &&
    positive(v.beforePriceMinor) &&
    positive(v.afterPriceMinor) &&
    (v.side === 'buy'
      ? BigInt(v.netMinor) <= BigInt(v.availableMinor) && BigInt(v.quantity) <= BigInt(v.reserveQuantity)
      : BigInt(v.quantity) <= BigInt(v.positionQuantity))
  );
}

function receipt(v: unknown, historical = false): v is PersonalReceipt {
  if (!record(v) || !terms(v, true) || !positive(v.id) || !positive(v.operationId) || !instant(v.executedAt) ||
    !count(v.balanceMinor) || !count(v.costMinor) || !integer(v.realizedMinor) || !count(v.positionQuantity) ||
    !count(v.reserveQuantity) || (v.executionMode !== undefined && v.executionMode !== 'fixed' && v.executionMode !== 'market') ||
    (v.quotedGrossMinor !== undefined && !count(v.quotedGrossMinor)) ||
    (v.quotedFeeMinor !== undefined && !count(v.quotedFeeMinor)) ||
    (v.quotedNetMinor !== undefined && !count(v.quotedNetMinor))) return false;
  const tradeReceipt = v.runId === undefined
    ? text(v.quoteId) && uuid.test(v.quoteId)
    : positive(v.runId) && v.side === 'sell' && v.quoteId === undefined;
  if (!tradeReceipt) return false;
  if (v.executionMode !== undefined && (v.runId !== undefined || walletFee(v.grossMinor, v.rate) !== v.feeMinor)) return false;
  if (historical && v.executionMode === undefined) return true;
  return v.runId !== undefined ||
    (v.executionMode !== undefined && count(v.quotedGrossMinor) && count(v.quotedFeeMinor) && count(v.quotedNetMinor));
}

function valuation(v: unknown): v is Valuation {
  return (
    record(v) &&
    integer(v.costMinor) &&
    integer(v.valueMinor) &&
    integer(v.unrealizedMinor) &&
    integer(v.realizedMinor) &&
    (v.returnPercent === undefined || decimal(v.returnPercent)) &&
    BigInt(v.costMinor) >= 0n &&
    BigInt(v.valueMinor) - BigInt(v.costMinor) === BigInt(v.unrealizedMinor)
  );
}

function holding(v: unknown): v is PortfolioPosition {
  return (
    record(v) &&
    valuation(v) &&
    positive(v.marketId) &&
    text(v.ticker) &&
    text(v.username) &&
    tradingStatus(v.status) &&
    positive(v.quantity) &&
    positive(v.priceMinor) &&
    decimal(v.sharePercent) &&
    decimal(v.issuePercent) &&
    weeklyPrices(v.weekPricesMinor) &&
    (v.buyoutPending === undefined || typeof v.buyoutPending === 'boolean') &&
    BigInt(v.quantity) * BigInt(v.priceMinor) === BigInt(v.valueMinor)
  );
}

function market(v: unknown): v is TradingMarket {
  return (
    record(v) &&
    positive(v.marketId) &&
    text(v.ticker) &&
    positive(v.revision) &&
    tradingStatus(v.status) &&
    positive(v.issuedQuantity) &&
    count(v.reserveQuantity) &&
    BigInt(v.reserveQuantity) <= BigInt(v.issuedQuantity) &&
    (v.maxOrderGrossMinor === undefined || positive(v.maxOrderGrossMinor)) &&
    (v.openedAt === undefined || instant(v.openedAt)) &&
    (v.openingPriceMinor === undefined || positive(v.openingPriceMinor)) &&
    (v.openingCapitalizationMinor === undefined || positive(v.openingCapitalizationMinor)) &&
    (v.deadline === undefined || instant(v.deadline)) &&
    (v.runId === undefined || positive(v.runId)) &&
    (v.status !== 'sell_only' || (instant(v.deadline) && positive(v.runId)))
  );
}

function payout(v: unknown): v is Payout {
  if (
    record(v) &&
    positive(v.playerId) &&
    positive(v.receiptId) &&
    positive(v.quantity) &&
    count(v.grossMinor) &&
    count(v.feeMinor) &&
    count(v.netMinor) &&
    BigInt(v.grossMinor) - BigInt(v.feeMinor) === BigInt(v.netMinor)
  ) {
    if (v.priceBasis === undefined || v.priceBasis === 'unit') return v.priceMinor === undefined ||
      positive(v.priceMinor) && BigInt(v.priceMinor) * BigInt(v.quantity) === BigInt(v.grossMinor);
    if (v.priceBasis !== 'average' || !positive(v.priceMinor)) return false;
    const price = BigInt(v.priceMinor);
    const quantity = BigInt(v.quantity);
    const gross = BigInt(v.grossMinor);
    return (2n * price - 1n) * quantity <= 2n * gross && 2n * gross < (2n * price + 1n) * quantity;
  }
  return false;
}

function delisting(v: unknown, id: string, cursor: string): v is Delisting {
  if (
    !record(v) ||
    !page(v, cursor, payout, (p: Payout): string => p.playerId) ||
    !market(v.market) ||
    v.market.marketId !== id ||
    !count(v.deficitMinor) ||
    (v.status !== 'none' && v.status !== 'scheduled' && v.status !== 'pending_reserve' && v.status !== 'settled') ||
    (v.status !== 'none' &&
      (!instant(v.startedAt) || !positive(v.actorId) || !text(v.reason) || !instant(v.market.deadline))) ||
    (v.status === 'settled' && !instant(v.settledAt)) ||
    (v.operationId !== undefined && !positive(v.operationId))
  )
    return false;
  const c = v.calculation;
  if (
    c !== undefined &&
    (!record(c) ||
      !terms(c) ||
      c.marketId !== id ||
      c.side !== 'sell' ||
      !positive(c.beforePriceMinor) ||
      !positive(c.afterPriceMinor) ||
      !text(c.version) || (c.priceBasis === 'average' && c.version !== 'PriceStrategyV3') ||
      !instant(c.calculatedAt))
  )
    return false;
  return true;
}

function operation(v: unknown): v is MarketTrade {
  return (
    record(v) &&
    terms(v) &&
    positive(v.operationId) &&
    positive(v.players) &&
    instant(v.executedAt) &&
    (v.initiator === 'user' || v.initiator === 'agent' || v.initiator === 'admin') &&
    (v.playerId === undefined || positive(v.playerId)) &&
    (v.runId === undefined || positive(v.runId))
  );
}

function event(v: unknown): v is MarketEvent {
  return (
    record(v) &&
    positive(v.id) &&
    positive(v.actorId) &&
    text(v.requestId) &&
    text(v.kind) &&
    text(v.reason) &&
    instant(v.createdAt) &&
    market(v.previous) &&
    market(v.result) &&
    v.previous.marketId === v.marketId &&
    v.result.marketId === v.marketId
  );
}

function page<T>(
  v: unknown,
  cursor: string,
  valid: (item: unknown) => item is T,
  id: (item: T) => string,
): v is TradingPage<T> {
  if (!record(v) || !Array.isArray(v.items) || v.items.length > pageSize || !v.items.every(valid)) return false;
  const items = v.items;
  const last = items.at(-1);
  return (
    new Set(items.map(id)).size === items.length &&
    (v.nextCursor === undefined || Boolean(last && v.nextCursor === id(last) && v.nextCursor !== cursor))
  );
}

function cursorQuery(cursor: string, id?: string): string {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', checked(cursor));
  if (id) params.set('marketId', checked(id));
  return params.size ? '?' + params : '';
}

function checked(id: string): string {
  return positive(id) ? id : invalid();
}

function adminPath(id: string): string {
  return '/admin/markets/' + checked(id) + '/';
}

function normalizedRate(rate: string): string {
  const [whole, fraction = ''] = rate.split('.');
  return whole!.replace(/^0+(?=\d)/, '') + '.' + fraction.replace(/0+$/, '');
}

function sameOrder(a: TradeTerms, b: TradeTerms): boolean {
  return a.marketId === b.marketId && a.side === b.side && a.quantity === b.quantity && a.ticker === b.ticker;
}

export function validResult(v: unknown, pending: Pending, historical = false): v is TradingOutcome {
  if (
    !record(v) ||
    v.requestId !== pending.requestId ||
    !instant(v.createdAt) ||
    (v.status === 'confirmed' ? v.code !== undefined : v.status !== 'rejected' || !text(v.code))
  )
    return false;
  const command = pending.command;
  if (v.kind === 'trade') {
    if (command && !('quote' in command)) return false;
    const order = command?.quote;
    if (v.status === 'rejected')
      return (
        v.receipt === undefined && (v.quote === undefined || (validQuote(v.quote, historical) && (!order || sameOrder(order, v.quote))))
      );
    const r = v.receipt;
    if (!receipt(r, historical) || r.runId || !order) return !order && receipt(r, historical) && !r.runId;
    if (!sameOrder(order, r) || order.quoteId !== r.quoteId || normalizedRate(order.rate) !== normalizedRate(r.rate) ||
      (r.executionMode !== undefined && (r.quotedGrossMinor !== order.grossMinor ||
        r.quotedFeeMinor !== order.feeMinor || r.quotedNetMinor !== order.netMinor)))
      return false;
    if (!historical && r.executionMode === 'market' && !command.allowSlippage) return false;
    if (r.executionMode === 'fixed' || historical && r.executionMode === undefined) {
      return order.priceBasis === r.priceBasis && order.priceMinor === r.priceMinor &&
        order.grossMinor === r.grossMinor && order.feeMinor === r.feeMinor && order.netMinor === r.netMinor;
    }
    return r.executionMode === 'market' && Boolean(command.allowSlippage);
  }
  return (
    text(v.kind) &&
    /^market_(open|suspend|resume|limits|delisting_start|delisting_finish)$/.test(v.kind) &&
    market(v.market) &&
    (!command ||
      ('action' in command &&
        command.marketId === v.market.marketId &&
        v.kind === 'market_' + command.action.replace('/', '_')))
  );
}

export class TradingClient {
  private userId = '';
  private pending: Pending | undefined;
  private running: Promise<TradingOutcome> | undefined;

  constructor(private readonly api: EconomyClient) {}

  open(user: Session['user']): void {
    this.close();
    this.userId = user.id;
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) return;
      const saved: unknown = JSON.parse(raw);
      if (record(saved) && saved.userId === user.id && text(saved.requestId) && uuid.test(saved.requestId)) {
        // Never reconstruct a command from browser storage.
        this.pending = {userId: user.id, requestId: saved.requestId};
      } else sessionStorage.removeItem(storageKey);
    } catch {
      // Reads remain available if storage is blocked. Writes must save the key first.
    }
  }

  close(): void {
    this.userId = '';
    this.pending = undefined;
    this.running = undefined;
  }

  get unresolved(): boolean {
    return Boolean(this.pending);
  }

  get pendingQuote(): Readonly<ExecutionQuote> | undefined {
    const command = this.pending?.command;
    return command && 'quote' in command ? command.quote : undefined;
  }

  private read(path: string, signal: AbortSignal): Promise<unknown> {
    return this.api.request(path, 'GET', undefined, {signal, keepSessionOnForbidden: true});
  }

  private async requestQuote(path: string, method: 'GET' | 'POST', body: object | undefined,
    signal: AbortSignal, marketId: string, side: TradeSide, quantity: string): Promise<ExecutionQuote> {
    let v: unknown;
    try {
      v = await this.api.request(path, method, body, {signal, keepSessionOnForbidden: true});
    } catch (error: unknown) {
      if (!(error instanceof ApiError) || error.status !== 422 || !record(error.details) || !text(error.details.code))
        throw error;
      v = error.details;
    }
    if (!validQuote(v) || v.marketId !== marketId || v.side !== side || v.quantity !== quantity) invalid();
    return v;
  }

  async preview(marketId: string, side: TradeSide, quantity: string, signal: AbortSignal): Promise<ExecutionQuote> {
    const order = {marketId: checked(marketId), side, quantity: checked(quantity)};
    return this.requestQuote('/trade/preview', 'POST', order, signal, marketId, side, quantity);
  }

  async issueQuote(marketId: string, side: TradeSide, quantity: string, requestId: string,
    signal: AbortSignal): Promise<ExecutionQuote> {
    if (!uuid.test(requestId)) invalid();
    const order = {requestId, marketId: checked(marketId), side, quantity: checked(quantity)};
    const quote = await this.requestQuote('/trade/quotes', 'POST', order, signal, marketId, side, quantity);
    if (!quote.quoteId) invalid();
    return quote;
  }

  async activeQuote(marketId: string, signal: AbortSignal): Promise<ExecutionQuote | undefined> {
    const id = checked(marketId);
    const v = await this.read('/trade/quotes?marketId=' + encodeURIComponent(id), signal);
    if (v === null) return undefined;
    if (!validQuote(v) || v.marketId !== id || v.state !== 'active') invalid();
    return v;
  }

  async cancelQuote(quoteId: string, signal: AbortSignal): Promise<ExecutionQuote> {
    if (!uuid.test(quoteId)) invalid();
    const v = await this.api.request('/trade/quotes/cancel', 'POST', {quoteId},
      {signal, keepSessionOnForbidden: true});
    if (!validQuote(v) || v.quoteId !== quoteId || v.state !== 'canceled' && v.state !== 'released') invalid();
    return v;
  }

  async receipt(id: string, signal: AbortSignal): Promise<PersonalReceipt> {
    const v = await this.read('/trades/' + checked(id), signal);
    return receipt(v, true) && v.id === id ? v : invalid();
  }

  async trades(cursor: string, marketId: string, signal: AbortSignal): Promise<TradingPage<PersonalReceipt>> {
    const v = await this.read('/trades' + cursorQuery(cursor, marketId), signal);
    if (
      !page(v, cursor, (r: unknown): r is PersonalReceipt => receipt(r, true), (r: PersonalReceipt): string => r.id) ||
      (marketId && !v.items.every((r: PersonalReceipt): boolean => r.marketId === marketId))
    )
      invalid();
    return v;
  }

  async portfolio(cursor: string, signal: AbortSignal): Promise<Portfolio> {
    const v = await this.read('/portfolio' + cursorQuery(cursor), signal);
    if (
      !record(v) ||
      !page(v, cursor, holding, (h: PortfolioPosition): string => h.marketId) ||
      !valuation(v) ||
      !count(v.availableMinor)
    )
      invalid();
    return {...v, availableMinor: v.availableMinor};
  }

  async delisting(id: string, cursor: string, signal: AbortSignal): Promise<Delisting> {
    const v = await this.read(adminPath(id) + 'delisting' + cursorQuery(cursor), signal);
    return delisting(v, id, cursor) ? v : invalid();
  }

  async adminTrades(id: string, cursor: string, signal: AbortSignal): Promise<MarketTrades> {
    const v = await this.read(adminPath(id) + 'trades' + cursorQuery(cursor), signal);
    if (
      !record(v) ||
      !page(v, cursor, operation, (op: MarketTrade): string => op.operationId) ||
      !v.items.every((op: MarketTrade): boolean => op.marketId === id) ||
      !count(v.players) ||
      !count(v.count) ||
      !integer(v.grossMinor) ||
      !integer(v.feeMinor) ||
      !integer(v.buyMinor) ||
      !integer(v.sellMinor)
    )
      invalid();
    return {
      ...v,
      players: v.players,
      count: v.count,
      grossMinor: v.grossMinor,
      feeMinor: v.feeMinor,
      buyMinor: v.buyMinor,
      sellMinor: v.sellMinor,
    };
  }

  async events(id: string, cursor: string, signal: AbortSignal): Promise<TradingPage<MarketEvent>> {
    const v = await this.read(adminPath(id) + 'events' + cursorQuery(cursor), signal);
    if (
      !page(v, cursor, event, (e: MarketEvent): string => e.id) ||
      !v.items.every((e: MarketEvent): boolean => e.marketId === id)
    )
      invalid();
    return v;
  }

  private removeStored(pending: Pending): void {
    const stored = JSON.stringify({userId: pending.userId, requestId: pending.requestId});
    if (sessionStorage.getItem(storageKey) === stored) sessionStorage.removeItem(storageKey);
  }

  private clear(pending: Pending): void {
    if (this.pending !== pending) throw new ApiError(401, 'expired');
    this.removeStored(pending);
    this.pending = undefined;
  }

  private async send(pending: Pending): Promise<unknown> {
    const {command, requestId} = pending;
    if (this.pending !== pending || !command) invalid();
    const options = {keepSessionOnForbidden: true};
    if ('quote' in command) {
      return this.api.request('/trades', 'POST', {requestId, quoteId: command.quote.quoteId, allowSlippage: command.allowSlippage}, options);
    }
    const {marketId, action, ...params} = command;
    return this.api.request(adminPath(marketId) + action, 'POST', {...params, requestId}, options);
  }

  get canCancelMissingOrder(): boolean {
    return Boolean(this.pending?.missing && this.pendingQuote);
  }

  async cancelMissingOrder(signal: AbortSignal): Promise<ExecutionQuote> {
    const pending = this.pending;
    if (!pending?.missing || !pending.command || !('quote' in pending.command) || this.running) invalid();
    const {quote} = pending.command;
    if (!quote.quoteId || quote.agent) invalid();
    pending.missing = false;
    const canceled = await this.cancelQuote(quote.quoteId, signal);
    // Execution and cancellation serialize on the server. Only a canceled quote
    // rules out a delayed order, even after its original hold has been released.
    if (canceled.state !== 'canceled' || !sameOrder(quote, canceled)) invalid();
    this.clear(pending);
    return canceled;
  }

  private async reconcile(pending: Pending): Promise<unknown> {
    pending.missing = false;
    try {
      return await this.api.request('/requests/' + pending.requestId, 'GET', undefined, {keepSessionOnForbidden: true});
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 404 && pending.command && this.pending === pending) {
        if (!('quote' in pending.command)) return this.send(pending);
        pending.missing = error.code === 'not_found';
      }
      throw error;
    }
  }

  private async run(pending: Pending, initial: boolean): Promise<TradingOutcome> {
    try {
      let result: unknown;
      if (initial) {
        try {
          result = await this.send(pending);
          if (!validResult(result, pending)) invalid();
        } catch (error: unknown) {
          if (this.pending !== pending) {
            // A direct denial closes the session before the first POST returns.
            // A denial during lookup or replay says nothing about that first POST.
            if (error instanceof ApiError && error.status === 401 && error.code === 'unauthorized')
              this.removeStored(pending);
            throw error;
          }
          if (error instanceof ApiError && error.status < 500) {
            this.clear(pending);
            throw error;
          }
          result = await this.reconcile(pending);
        }
      } else result = await this.reconcile(pending);
      if (!validResult(result, pending, !pending.command)) invalid();
      this.clear(pending);
      return result;
    } finally {
      if (!this.pending || this.pending === pending) this.running = undefined;
    }
  }

  async submit(command: TradingCommand): Promise<TradingOutcome> {
    if (this.pending || this.running || !this.userId) invalid();
    if ('quote' in command && (!validQuote(command.quote) || !command.quote.quoteId || typeof command.allowSlippage !== 'boolean')) invalid();
    const ref = {userId: this.userId, requestId: crypto.randomUUID()};
    sessionStorage.setItem(storageKey, JSON.stringify(ref));
    this.pending = {...ref, command: structuredClone(command)};
    this.running = this.run(this.pending, true);
    return this.running;
  }

  async recover(): Promise<TradingOutcome> {
    if (!this.pending) invalid();
    return (this.running ??= this.run(this.pending, false));
  }
}
