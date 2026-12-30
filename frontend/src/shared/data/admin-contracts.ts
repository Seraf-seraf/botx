import type {ListingApplication, MarketIdentity, PendingFinancialOperation, PublishedMarket, TradingPage, TradingStatus, TradeTerms} from './contracts';
import type {TransferPermission} from './wallet-contracts';
import type {Operation, Symbol} from './contracts';

export interface AdminInitialBalance { readonly amountMinor: number; readonly revision: number }
export type GlobalTradeLimitSetting = AdminInitialBalance;
export type GlobalTradeLimitReadResult = {readonly ok: true; readonly setting: GlobalTradeLimitSetting | null} | {readonly ok: false; readonly reason: 'denied' | 'storage'};
export type AdminSettingsResult = {readonly ok: true; readonly setting: AdminInitialBalance; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
export type AdminScope = 'listings' | 'users' | 'economy';
export interface AdminMarket { readonly symbol: Symbol; readonly status: 'active' | 'paused' | 'sell-only' | 'delisted'; readonly reason: string; readonly revision: number; readonly maxOrderGrossMinor?: number }
export type AdminPermissionResult = {readonly ok: true; readonly permission: TransferPermission; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
export type AdminMarketResult = {readonly ok: true; readonly market: AdminMarket; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
export interface DelistCommand { readonly symbol: Symbol; readonly action: 'start' | 'finalize' | 'resume'; readonly reason: string; readonly expectedRevision: number; readonly requestId: string }
export type DelistResult = {readonly status: 'confirmed' | 'unknown'; readonly market: AdminMarket; readonly event: AuditEvent} | {readonly status: 'rejected'; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage' | 'holders' | 'not-found'};
export interface AdminVoteView { readonly id: string; readonly symbol: Symbol; readonly name: string; readonly value: number; readonly account: 'active' | 'deleted' | 'bot'; readonly status: 'active' | 'excluded'; readonly revision: number; readonly time?: number }
export interface ModerateVoteCommand { readonly symbol: Symbol; readonly voteId: string; readonly reason: string; readonly expectedRevision: number; readonly requestId: string }
export type AdminVoteReadResult = {readonly ok: true; readonly votes: readonly AdminVoteView[]} | {readonly ok: false; readonly reason: 'denied' | 'storage' | 'not-found'};
export type ModerateVoteResult = {readonly ok: true; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage' | 'not-found'};
export type AdminLoadState = 'ready' | 'loading' | 'empty' | 'error' | 'denied';
export interface AdminVote {
  readonly id: string;
  readonly revision: string;
  readonly marketId: string;
  readonly ticker: string;
  readonly userId: string;
  readonly userRevision: string;
  readonly telegramId: string;
  readonly username?: string;
  readonly value: number;
  readonly updatedAt: string;
  readonly status: 'active' | 'blocked' | 'excluded' | 'deleted';
  readonly restrictionId?: string;
  readonly reason?: string;
  readonly n: string;
}

export interface VotePage {
  readonly items: readonly AdminVote[];
  readonly nextCursor?: string;
}

export interface VoteModerationResult {
  userId: string;
  marketId?: string;
  voteId?: string;
  revision?: string;
  restrictionId?: string;
  n?: string;
  excluded: string;
}

export interface AdminContext {
  readonly actorId: string;
  readonly permissions: readonly AdminScope[];
}
export interface AuditEvent {
  readonly id: string;
  readonly requestId: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly time: number;
  readonly reason: string;
  readonly action: 'emission' | 'reserve-setup' | 'adjustment' | 'trading-limit' | 'global-trading-limit' | 'market-status' | 'market-delist-start' | 'market-delist-finalize' | 'market-delist-resume' | 'vote-exclude' | 'permission-revoke' | 'initial-balance' | 'reward-limit' | 'publication-moderation' | 'listing-return' | 'listing-approve' | 'listing-reject';
  readonly subject: string;
  readonly result: 'completed' | 'saved';
  readonly resultListing?: ListingApplication;
  readonly resultMarket?: AdminMarket;
  readonly resultPermission?: TransferPermission;
  readonly before: Readonly<Record<string, string | number>>;
  readonly after: Readonly<Record<string, string | number>>;
}
export interface AdminState {
  readonly context: AdminContext;
  readonly initialBalance?: AdminInitialBalance | undefined;
  readonly auditEvents: readonly AuditEvent[];
  readonly auditStatus: 'ready' | 'error';
  readonly markets: readonly AdminMarket[];
  readonly resources: Readonly<Record<AdminScope, AdminLoadState>>;
}
export type AdminLoadResult = {readonly ok: true} | {readonly ok: false; readonly reason: 'error' | 'denied'};

export type AdminIdentityKind = 'user' | 'bot' | 'owner' | 'connection';
export interface AdminIdentity {
  readonly kind: AdminIdentityKind; readonly id: string; readonly name: string; readonly username?: string;
  readonly status?: string; readonly availableMinor?: number; readonly blockedMinor?: number;
  readonly telegramId?: string; readonly walletId?: string; readonly ownerId?: string; readonly botId?: string; readonly symbol?: Symbol;
  readonly transport?: readonly string[];
  readonly permissions?: {readonly balance: 'read'; readonly payments: boolean; readonly rewards: 'bot-wallet'};
}
export type AdminIdentityResult = {readonly ok: true; readonly identity: AdminIdentity} | {readonly ok: false; readonly reason: 'denied' | 'error' | 'loading' | 'not-found'};
export type AdminIdentitySearchResult = {readonly ok: true; readonly identities: readonly AdminIdentity[]} | {readonly ok: false; readonly reason: 'denied' | 'error' | 'loading'};

export interface AdminActivityFilters { readonly kind?: 'transfer' | 'reward' }
export interface AdminActivityParty { readonly id: string; readonly name: string; readonly username?: string; readonly kind?: 'user' | 'bot' }
export interface AdminActivityItem {
  readonly operation: Operation; readonly displayAmountMinor: number; readonly number: string;
  readonly reason?: string; readonly balanceAfterMinor?: number;
  readonly initiator: AdminActivityParty; readonly sender: AdminActivityParty; readonly recipient: AdminActivityParty;
}
export type AdminActivityResult = {readonly ok: true; readonly items: readonly AdminActivityItem[]; readonly issuedTodayMinor: number} |
  {readonly ok: false; readonly reason: 'denied' | 'error' | 'loading' | 'not-found'};
export type AdminActivityDetailResult = {readonly ok: true; readonly item: AdminActivityItem} |
  {readonly ok: false; readonly reason: 'denied' | 'error' | 'loading' | 'not-found'};

export interface EconomyReserve { readonly symbol: Symbol; readonly name: string; readonly shares: number; readonly priceMinor: number; readonly issuedShares: number; readonly capitalizationMinor: number }
export interface EconomyHistory { readonly asOf: number; readonly buyMinor: number; readonly sellMinor: number; readonly tradeFeesMinor: number; readonly transferVolumeMinor: number; readonly transferFeesMinor: number; readonly reserves: readonly Omit<EconomyReserve, 'capitalizationMinor'>[] }
export interface EconomyView { readonly totalSupplyMinor: number; readonly systemWalletMinor: number; readonly turnover: EconomyHistory & {readonly tradeTotalMinor: number; readonly feesTotalMinor: number}; readonly reserves: readonly EconomyReserve[]; readonly transferFeeBps: number }
export type EconomyResult = {readonly ok: true; readonly view: EconomyView} | {readonly ok: false; readonly reason: 'denied' | 'error' | 'loading' | 'empty'};

export interface AdminMintCommand { readonly amountMinor: number; readonly reason: string; readonly expectedRevision: number; readonly requestId: string }
export type ReserveSetupCommand = AdminMintCommand;
export interface ReserveSetup { readonly initialReserveMinor: number; readonly requestId: string }
export type ReserveSetupReadResult = {readonly ok: true; readonly setup: ReserveSetup | null} | {readonly ok: false; readonly reason: 'denied' | 'storage' | 'unknown'};
export interface AdminMintReceipt { readonly requestId: string; readonly number: string; readonly input: AdminMintCommand; readonly createdAt: number; readonly walletBeforeMinor: number; readonly walletAfterMinor: number; readonly supplyBeforeMinor: number; readonly supplyAfterMinor: number }
export interface AdminAdjustmentCommand extends AdminMintCommand { readonly recipientId: string }
export interface AdminAdjustmentReceipt extends AdminMintReceipt { readonly input: AdminAdjustmentCommand; readonly recipientBeforeMinor: number; readonly recipientAfterMinor: number }
export type AdminFinancialResult = {readonly status: 'confirmed' | 'unknown'; readonly receipt: AdminMintReceipt | AdminAdjustmentReceipt} |
  {readonly status: 'rejected'; readonly requestId: string; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage' | 'rejected' | 'not-found'} |
  {readonly status: 'blocked'; readonly requestId: string; readonly blocker: PendingFinancialOperation} |
  {readonly status: 'rejected'; readonly requestId: string; readonly reason: 'funds'; readonly shortageMinor: number};

export type PublicationModerationDecision = 'approve' | 'return' | 'reject';
export interface EditorialDecision {
  readonly decision: PublicationModerationDecision;
  readonly reason: string;
}
export type ModerationResult = {readonly ok: true; readonly status: 'published' | 'revision' | 'rejected'; readonly auditEventId: string} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};

export interface ExternalQuoteSnapshot {
  readonly status: 'fresh' | 'stale' | 'unavailable';
  readonly lastSuccessAt: number | null;
  readonly lastAttemptAt: number | null;
  readonly nextAttemptAt: number;
  readonly btcChangeBps: number | null;
  readonly gramChangeBps: number | null;
  readonly modifier: number;
}
export type ExternalQuoteResult = {readonly ok: true; readonly snapshot: ExternalQuoteSnapshot} | {readonly ok: false; readonly reason: 'denied'};

export type MarketDiagnostics = {
  readonly basePriceMinor: string;
  readonly baseCapitalizationMinor: string;
  readonly reserveQuantity: string;
} & (
  | (MarketIdentity & {readonly status: 'awaiting_open'})
  | (PublishedMarket & {
      readonly version: 'PriceStrategyV3';
      readonly precisionVersion: 'rat-amm-v1';
      readonly pricingModel: 'amm';
      readonly virtualSharesAtOpen: string;
      readonly spreadPercent: string;
      readonly snapshotId?: string;
      readonly K: string;
      readonly lastGrowthAt?: string;
    })
  | (PublishedMarket & {
      readonly tradingStatus: 'settled' | 'delisted';
      readonly version: 'PriceStrategyV1' | 'PriceStrategyV2';
      readonly precisionVersion: 'rat-decay-v1' | 'rat-decay-v2';
      readonly pricingModel?: undefined;
      readonly virtualSharesAtOpen?: undefined;
      readonly spreadPercent?: undefined;
      readonly snapshotId?: string;
      readonly K: string;
      readonly lastGrowthAt?: string;
    })
);

export type QuoteSourceInfo = {
  readonly provider: 'Bybit';
  readonly K: string;
  readonly attempts: string;
  readonly lastAttemptAt?: string;
  readonly lastError?: string;
} & ({readonly status: 'unavailable'} | {
  readonly status: 'fresh' | 'stale';
  readonly snapshotId: string;
  readonly slot: string;
  readonly btcChangePercent: string;
  readonly gramChangePercent: string;
  readonly btcAt: string;
  readonly gramAt: string;
  readonly lastSuccessAt: string;
});

export interface TradingMarket {
  marketId: string;
  ticker: string;
  status: TradingStatus;
  revision: string;
  issuedQuantity: string;
  reserveQuantity: string;
  maxOrderGrossMinor?: string;
  openingPriceMinor?: string;
  openingCapitalizationMinor?: string;
  openedAt?: string;
  deadline?: string;
  runId?: string;
}
export type MarketAction = 'open' | 'suspend' | 'resume' | 'limits' | 'delisting/start' | 'delisting/finish';
export interface MarketCommand {
  marketId: string;
  action: MarketAction;
  expectedRevision: string;
  reason: string;
  maxOrderGrossMinor?: string;
  clear?: true;
}
export interface MarketResult {
  requestId: string;
  kind: 'market_open' | 'market_suspend' | 'market_resume' | 'market_limits' | 'market_delisting_start' | 'market_delisting_finish';
  status: 'confirmed' | 'rejected';
  createdAt: string;
  code?: string;
  market: TradingMarket;
}
export interface MarketEvent {
  id: string;
  actorId: string;
  marketId: string;
  requestId: string;
  createdAt: string;
  kind: string;
  reason: string;
  previous: TradingMarket;
  result: TradingMarket;
}
export interface MarketTrade extends TradeTerms {
  operationId: string;
  playerId?: string;
  players: string;
  initiator: 'user' | 'agent' | 'admin';
  runId?: string;
  executedAt: string;
}
export interface MarketTrades extends TradingPage<MarketTrade> {
  count: string;
  players: string;
  grossMinor: string;
  feeMinor: string;
  buyMinor: string;
  sellMinor: string;
}
export interface Payout {
  playerId: string;
  receiptId: string;
  quantity: string;
  grossMinor: string;
  feeMinor: string;
  netMinor: string;
  readonly priceMinor?: string;
  readonly priceBasis?: 'unit' | 'average';
}
export interface Delisting extends TradingPage<Payout> {
  market: TradingMarket;
  status: 'none' | 'scheduled' | 'pending_reserve' | 'settled';
  actorId?: string;
  reason?: string;
  startedAt?: string;
  settledAt?: string;
  deficitMinor: string;
  operationId?: string;
  calculation?: TradeTerms & {
    beforePriceMinor: string;
    afterPriceMinor: string;
    version: string;
    calculatedAt: string;
  };
}
