import type {ModerationResult, PublicationModerationDecision} from './admin-contracts';
import type {AdminAdjustmentCommand, AdminFinancialResult, AdminMintCommand, AdminSettingsResult, EconomyResult} from './admin-contracts';
import type {AdminActivityFilters, AdminActivityResult, AdminActivityDetailResult} from './admin-contracts';
import type {AdminIdentityKind, AdminIdentityResult, AdminIdentitySearchResult, AdminLoadResult, AdminMarketResult, AdminPermissionResult, AdminScope, AdminState} from './admin-contracts';
import type {RewardCommand, RewardResult, RewardPreviewResult, RewardState, RecipientSearchResult, TransferCommand, TransferResult, TransferInput, TransferPreviewResult, TransferState, WalletCommand, WalletResult, WalletView, WalletHistoryItem} from './wallet-contracts';
import type {NewsLoadResult, NewsState, NewsSubscriptionResult, PublicationDraft, PublicationWriteResult} from './news-contracts';
import type {BotMetadataInput, BotMetadataResult, ListingDraftInput, ListingDraftResult, ManagementVerification, OwnerLoadResult, OwnerState, BotVerification, VerificationResult} from './owner-contracts';

export interface McpAccess { readonly connected: boolean }
export type McpAccessResult = {readonly ok: true; readonly access: McpAccess} |
  {readonly ok: false; readonly reason: 'invalid' | 'storage' | 'unknown'};

export type ApiScope = 'quotes' | 'history' | 'rewards' | 'payments' | 'transfers' | 'refunds' | 'publications' | 'dividends';
export interface ApiAccess { readonly connected: boolean; readonly scopes: readonly ApiScope[] }
export type ApiAccessResult = {readonly ok: true; readonly access: ApiAccess} |
  {readonly ok: false; readonly reason: 'invalid' | 'storage' | 'unknown'};

export type Symbol = 'QST' | 'DICE' | 'MUSE' | 'NEKO' | 'STUDY';
export interface ListingInput { readonly price: number; readonly quantity: number; readonly ticker?: Symbol }
export interface ListingApplication {
  readonly id: string; readonly name: string; readonly username: string; readonly ownerId?: string; readonly ownerName?: string;
  readonly symbol?: Symbol;
  readonly status: 'draft' | 'pending' | 'revision' | 'approved' | 'listed' | 'rejected' | 'suspended' | 'delisted';
  readonly managementVerification?: ManagementVerification; readonly verification?: BotVerification;
  readonly applicationNumber?: string; readonly submittedAt?: number; readonly listedAt?: number;
  readonly input?: ListingInput; readonly reason?: string; readonly requestId?: string;
  readonly revision?: number; readonly submitRequestId?: string; readonly submitExpectedRevision?: number; readonly moderator?: string; readonly decisionAt?: number;
  readonly ticker?: Symbol; readonly initialPriceMinor?: number; readonly issuedQuantity?: number;
  readonly processing?: boolean; readonly draft?: ListingDraftInput; readonly draftRequestId?: string;
}
export type ListingResult = {readonly ok: true; readonly application: ListingApplication} |
  {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage' | 'unknown'};
export type ListingStatusResult = {readonly ok: true; readonly application: ListingApplication} | {readonly ok: false; readonly reason: 'invalid' | 'storage' | 'unknown'};
export type TradeSide = 'buy' | 'sell';
export const MAX_TRADE_QUANTITY = 999;
export const MAX_FEE_BPS = 10_000;

export interface FeeSettings {
  readonly buyBps: number;
  readonly sellBps: number;
  readonly transferBps: number;
  readonly serviceBps: number;
}

export interface FeeSave {
  readonly requestId: string;
  readonly settings: FeeSettings;
  readonly previous: FeeSettings;
  readonly status: 'unknown' | 'saved';
}
export type FeeSaveResult = {readonly ok: true; readonly settings: FeeSettings} |
  {readonly ok: false; readonly reason: 'invalid' | 'storage' | 'unknown'};

export interface TradeBreakdown {
  readonly quantity: number;
  readonly unitPrice: number;
  readonly feeBps: number;
  readonly gross: number;
  readonly fee: number;
  readonly total: number;
}

// Monetary values are integer hundredths of a BC.
export interface PricePoint {
  readonly at: number;
  readonly price: number;
}

export interface MarketMetrics {
  readonly basePriceMinor: number;
  readonly issuedShares: number;
  readonly heldShares: number;
  readonly holders: number;
  readonly trades24h: number;
  readonly uniqueTraders24h: number;
  readonly turnoverMinor24h: number;
  readonly quoteAsOf: number;
  readonly dataStatus: 'ready' | 'error' | 'stale';
}

export interface VoteSummary {
  readonly scoreNumerator: number;
  readonly scoreDenominator: number;
  readonly count: number;
  readonly rank: number | null;
  readonly tieOrder: number;
  readonly ownVote: number | null;
  readonly updatedAt: number;
  readonly nextUpdateAt: number;
  readonly pending: boolean;
  readonly status: 'ready' | 'error';
}

export interface Quote {
  readonly symbol: Symbol;
  readonly name: string;
  readonly metrics?: MarketMetrics;
  readonly initialIssuance?: number;
  readonly initialPriceMinor?: number;
  readonly executionAfterMinor?: number;
  readonly execution?: {readonly buyPriceMinor: number; readonly sellPriceMinor: number; readonly buyRevision: string; readonly sellRevision: string; readonly reserveShares?: number; readonly reserveBcMinor?: number; readonly maxGrossMinor?: number};
  readonly votes?: VoteSummary;
  readonly icon: 'robot' | 'dice-5' | 'brain' | 'cat';
  readonly price: number;
  readonly priorPrice: number;
  readonly isNew: boolean;
  readonly tradingStatus: 'active' | 'paused' | 'sell-only' | 'delisted';
  readonly history: readonly PricePoint[];
}

export interface Holding {
  readonly quantity: number;
  readonly cost: number;
}

export interface Operation {
  readonly id: string;
  readonly kind: TradeSide | 'bonus' | 'payment' | 'transfer' | 'reward' | 'emission' | 'adjustment';
  readonly date: number;
  readonly amount: number;
  readonly symbol?: Symbol;
  readonly quantity?: number;
  readonly breakdown?: TradeBreakdown;
  readonly recipient?: string;
  readonly initiatorId?: string;
  readonly sourceWalletId?: string;
  readonly destinationWalletId?: string;
  readonly amountMinor?: number;
  readonly feeMinor?: number;
  readonly debitMinor?: number;
  readonly createdAt?: number;
  readonly status?: 'confirmed';
  readonly result?: 'confirmed';
  readonly fingerprint?: string;
  readonly parameters?: WalletCommand;
}

export type OperationHistoryResult = {readonly ok: true; readonly operations: readonly Operation[]} |
  {readonly ok: false; readonly reason: 'denied' | 'error' | 'not-found'};

export interface PaymentRequest {
  readonly id: string;
  readonly recipient: string;
  readonly serviceName: string;
  readonly amount: number;
  readonly expiresAt: number;
  readonly status: 'open' | 'pending' | 'paid' | 'canceled' | 'expired' | 'unknown';
  readonly requestId?: string;
  readonly total?: number;
  readonly balanceAfter?: number;
}

export type PaymentResult =
  | {readonly ok: true; readonly request: PaymentRequest}
  | {readonly ok: false; readonly reason: 'blocked'; readonly blocker: PendingFinancialOperation}
  | {readonly ok: false; readonly reason: 'invalid' | 'funds' | 'price-changed' | 'storage' | 'unknown'};

export interface PendingFinancialOperation {
  readonly kind: 'trade' | 'payment' | 'transfer' | 'reward' | 'emission' | 'adjustment';
  readonly id: string;
}

export interface AppSnapshot {
  readonly admin: AdminState;
  readonly accountRevision?: number;
  readonly initialGrant?: {readonly status: 'pending' | 'granted'; readonly requestId: string; readonly amountMinor?: number};
  readonly owner: OwnerState;
  readonly reward: RewardState;
  readonly news: NewsState;
  readonly integrations: {readonly api: ApiAccess; readonly mcp: McpAccess};
  readonly listings: readonly ListingApplication[];
  readonly quotes: readonly Quote[];
  readonly marketStatus: 'loading' | 'ready' | 'error';
  readonly balance: number;
  readonly wallets?: readonly WalletView[];
  readonly walletHistory?: readonly WalletHistoryItem[];
  readonly transfer?: TransferState;
  readonly holdings: Readonly<Partial<Record<Symbol, Holding>>>;
  readonly operations: readonly Operation[];
  readonly bonusClaimed: boolean;
  readonly fees: FeeSettings;
  readonly feeSave?: FeeSave | undefined;
  readonly unknownTradeId?: string | undefined;
  readonly unknownTrade?: Operation | undefined;
  readonly initialTradeQuantity?: number;
  readonly payments: readonly PaymentRequest[];
  readonly now: number;
}

export interface TradeOrder {
  readonly id: string;
  readonly symbol: Symbol;
  readonly quantity: number;
  readonly unitPrice: number;
  readonly feeBps: number;
  readonly quoteRevision?: string;
}

export type OperationResult =
  | {readonly ok: true; readonly operation: Operation}
  | {readonly ok: false; readonly reason: 'blocked'; readonly blocker: PendingFinancialOperation}
  | {readonly ok: false; readonly reason: 'invalid' | 'funds' | 'shares' | 'reserve-shares' | 'reserve-bc' | 'stale' | 'limit' | 'price-changed' | 'claimed' | 'storage' | 'unknown'};

export interface AppDataSource {
  getMarketTradeHistory(symbol: Symbol): OperationHistoryResult;
  getOwnTradeHistory(symbol: Symbol): OperationHistoryResult;
  getOwnerBotHistory(botId: string): OperationHistoryResult;
  checkInitialGrant(): Promise<{readonly ok: true; readonly status: 'pending' | 'granted'} | {readonly ok: false; readonly reason: 'storage'}>;
  saveBotVote(symbol: Symbol, vote: number): Promise<{readonly ok: true} | {readonly ok: false; readonly reason: 'invalid' | 'storage'}>;
  getReserveSetup(): import('./admin-contracts').ReserveSetupReadResult;
  setupReserve(command: import('./admin-contracts').ReserveSetupCommand): Promise<AdminFinancialResult>;
  getGlobalTradeLimit(): import('./admin-contracts').GlobalTradeLimitReadResult;
  setGlobalTradeLimit(amountMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminSettingsResult>;
  getAdminFinancialOperation(requestId: string): AdminFinancialResult;
  adjustUserBalance(command: AdminAdjustmentCommand): Promise<AdminFinancialResult>;
  mintBc(command: AdminMintCommand): Promise<AdminFinancialResult>;
  checkAdminFinancialOperation(requestId: string): Promise<AdminFinancialResult>;
  setInitialBalance(amountMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminSettingsResult>;
  getEconomyView(): EconomyResult;
  getAdminMarketMetrics(symbol: Symbol): {ok: true; metrics: MarketMetrics & {symbol: Symbol; name: string; priceMinor: number; reserveShares: number; capitalizationMinor: number; lastBuyAt?: number; priceFixture?: {priceMinor: number; basePriceMinor: number; holders: string; activity: string; crypto: string; accumulatedDemand: string; demand: string; strategy: string; calculatedAt: string; cryptoAt: string; lastBuyAt: string}}} | {ok: false; reason: 'denied' | 'not-found' | 'error'};
  delistMarket(command: import('./admin-contracts').DelistCommand): Promise<import('./admin-contracts').DelistResult>;
  getPendingDelist(symbol: Symbol): string | undefined;
  checkDelist(requestId: string): Promise<import('./admin-contracts').DelistResult>;
  getAdminVotes(symbol: Symbol): import('./admin-contracts').AdminVoteReadResult;
  excludeVote(command: import('./admin-contracts').ModerateVoteCommand): Promise<import('./admin-contracts').ModerateVoteResult>;
  getExternalQuoteSnapshot(): import('./admin-contracts').ExternalQuoteResult;
  selectAdminActivity(subjectId: string, filters: AdminActivityFilters): AdminActivityResult;
  getAdminActivityOperation(operationId: string): AdminActivityDetailResult;
  getAdminIdentity(kind: AdminIdentityKind, id: string): AdminIdentityResult;
  searchAdminIdentities(query: string, kind: 'user' | 'bot'): AdminIdentitySearchResult;
  revokeTransferPermission(permissionId: string, reason: string, expectedRevision: number, requestId: string): Promise<AdminPermissionResult>;
  setMarketLimit(symbol: Symbol, maxOrderGrossMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminMarketResult>;
  setMarketStatus(symbol: Symbol, nextStatus: 'active' | 'paused', reason: string, expectedRevision: number, requestId: string): Promise<AdminMarketResult>;
  reloadAdmin(scope: AdminScope): Promise<AdminLoadResult>;
  findRewardRecipients(query: string): Promise<RecipientSearchResult>;
  previewReward(botId: string, recipientId: string, amountMinor: number, reason: string): Promise<RewardPreviewResult>;
  grantReward(command: RewardCommand): Promise<RewardResult>;
  checkReward(requestId: string): Promise<RewardResult>;
  getReward(requestId: string): Promise<RewardResult | null>;
  reloadTransfer(): Promise<void>;
  findTransferRecipients(query: string): Promise<RecipientSearchResult>;
  previewTransfer(input: TransferInput): Promise<TransferPreviewResult>;
  sendTransfer(command: TransferCommand): Promise<TransferResult>;
  checkTransfer(requestId: string): Promise<TransferResult>;
  getTransfer(requestId: string): Promise<TransferResult | null>;
  executeWalletOperation(command: WalletCommand): Promise<WalletResult>;
  checkWalletOperation(requestId: string): Promise<WalletResult>;
  submitBotMetadata(botId: string, input: BotMetadataInput, expectedRevision: number, requestId: string): Promise<BotMetadataResult>;
  submitListing(applicationId: string, expectedRevision: number, requestId: string): Promise<ListingResult>;
  checkListingStatus(applicationId: string): Promise<ListingStatusResult>;
  reloadOwner(): Promise<OwnerLoadResult>;
  requestBotVerification(applicationId: string, contact: string, requestId: string): Promise<VerificationResult>;
  checkBotVerification(applicationId: string, requestId: string): Promise<VerificationResult>;
  saveListingDraft(applicationId: string | null, input: ListingDraftInput, requestId: string): Promise<ListingDraftResult>;
  savePublicationDraft(botId: string, publicationId: string | null, draft: PublicationDraft, requestId: string): Promise<PublicationWriteResult>;
  moderatePublication(publicationId: string, revisionId: string, decision: PublicationModerationDecision, reason: string, expectedRevision: number, requestId: string): Promise<ModerationResult>;
  submitPublication(publicationId: string, expectedRevision: number, requestId: string): Promise<PublicationWriteResult>;
  reloadNews(): Promise<NewsLoadResult>;
  setNewsSubscription(botId: string, subscribed: boolean, requestId: string): Promise<NewsSubscriptionResult>;
  saveMcpAccess(requestId: string): Promise<McpAccessResult>;
  revokeMcpAccess(requestId: string): Promise<McpAccessResult>;
  checkMcpAccess(requestId: string): Promise<McpAccessResult>;
  saveApiAccess(scopes: readonly ApiScope[], requestId: string): Promise<ApiAccessResult>;
  revokeApiAccess(requestId: string): Promise<ApiAccessResult>;
  checkApiAccess(requestId: string): Promise<ApiAccessResult>;
  saveFeeSettings(settings: FeeSettings, requestId: string): Promise<FeeSaveResult>;
  checkFeeSettings(requestId: string): Promise<FeeSaveResult>;
  getListingApplications(): readonly ListingApplication[];
  returnListing(applicationId: string, reason: string, expectedRevision: number, requestId: string): Promise<ListingResult>;
  approveListing(id: string, input: ListingInput, requestId: string, expectedRevision?: number): Promise<ListingResult>;
  rejectListing(id: string, reason: string, requestId: string, expectedRevision?: number): Promise<ListingResult>;
  start(): void;
  stop(): void;
  setActive(active: boolean): void;
  reloadMarket(): void;
  getSnapshot(): AppSnapshot;
  subscribe(listener: () => void): () => void;
  buy(order: TradeOrder): Promise<OperationResult>;
  sell(order: TradeOrder): Promise<OperationResult>;
  checkTrade(id: string): Promise<OperationResult>;
  claimBonus(): Promise<OperationResult>;
  getPaymentRequest(id: string): PaymentRequest | undefined;
  payService(id: string, requestId: string, expectedTotal: number): Promise<PaymentResult>;
  cancelPayment(id: string): Promise<PaymentResult>;
  checkPayment(requestId: string): Promise<PaymentResult>;
}

export type MarketRange = '1h' | '1d' | '7d' | '30d';
export const daysPerWeek = 7;
export type SourceStatus = 'fresh' | 'stale' | 'unavailable';

export interface MarketIdentity {
  readonly marketId: string;
  readonly botId: string;
  readonly username: string;
  readonly ticker: string;
  readonly issuedQuantity: string;
}

export interface MarketPoint {
  readonly revision: string;
  readonly asOf: string;
  readonly priceMinor: string;
}

export interface PublishedMarket extends MarketIdentity, MarketPoint {
  readonly status: 'open';
  readonly pricingModel?: 'amm';
  readonly virtualSharesAtOpen?: string;
  readonly spreadPercent?: string;
  readonly voteSummary?: PublishedRating;
  readonly capitalizationMinor: string;
  readonly turnoverMinor: string;
  readonly N: string;
  readonly Q: string;
  readonly T24h: string;
  readonly U24h: string;
  readonly activityTrusted: boolean;
  readonly sourceStatus: SourceStatus;
  readonly dataStatus: SourceStatus | 'untrusted';
  readonly tradingEnabled: boolean;
  readonly tradingStatus?: TradingStatus;
  readonly marketRevision?: string;
  readonly serverTime?: string;
  readonly deadline?: string;
  readonly buyEnabled?: boolean;
  readonly sellEnabled?: boolean;
  readonly availableToBuy?: string;
  readonly heldForBuy?: string;
  readonly availableToSell?: string;
  readonly hasActiveQuote?: boolean;
  readonly ownQuantity?: string;
  readonly weekPricesMinor?: readonly string[];
  readonly buyoutPending?: boolean;
  readonly buyoutReceiptId?: string;
  readonly sellRate?: string;
}

export interface PublishedRating {
  readonly score: string;
  readonly rank: string | null;
  readonly n: string;
  readonly publishedAt: string;
}

export interface OwnVote {
  readonly marketId: string;
  readonly id?: string;
  readonly revision: string;
  readonly value?: number;
  readonly updatedAt?: string;
  readonly blocked: boolean;
  readonly deleted?: boolean;
  readonly reason?: string;
}

export interface MarketOrder {
  top: 'price' | 'trades' | 'votes';
  direction: 'asc' | 'desc';
}

export interface RankedMarket extends Pick<PublishedMarket, 'marketId' | 'botId' | 'username' | 'ticker' | 'priceMinor' | 'weekPricesMinor' | 'T24h' | 'U24h'> {
  readonly voteSummary: PublishedRating;
}

export interface MarketPageData {
  readonly items: readonly (PublishedMarket | RankedMarket)[];
  readonly publishedAt?: string | null;
  readonly nextCursor?: string;
}

export interface MarketSeries {
  readonly marketId: string;
  readonly range: MarketRange;
  readonly asOf: string;
  readonly points: readonly MarketPoint[];
}

export type TradingStatus = 'awaiting_open' | 'listed' | 'suspended' | 'sell_only' | 'settled' | 'delisted';

export interface TradeTerms {
  marketId: string;
  ticker: string;
  side: TradeSide;
  quantity: string;
  priceMinor: string;
  grossMinor: string;
  rate: string;
  feeMinor: string;
  netMinor: string;
  readonly priceBasis?: 'unit' | 'average';
}

export interface ExecutionQuote extends TradeTerms {
  quoteId?: string;
  code?: string;
  issuedAt: string;
  serverTime?: string;
  state?: 'active' | 'executed' | 'released' | 'canceled' | 'rejected';
  agent?: boolean;
  expiresAt?: string;
  deadline?: string;
  version?: string;
  spreadPercent?: string;
  marketRevision: string;
  policyRevision: string;
  beforePriceMinor: string;
  afterPriceMinor: string;
  availableMinor: string;
  positionQuantity: string;
  reserveQuantity: string;
  tradeLimitMinor?: string;
  maxOrderGrossMinor?: string;
}

export interface PersonalReceipt extends TradeTerms {
  id: string;
  operationId: string;
  quoteId?: string;
  runId?: string;
  executedAt: string;
  balanceMinor: string;
  costMinor: string;
  realizedMinor: string;
  positionQuantity: string;
  reserveQuantity: string;
  executionMode?: 'fixed' | 'market';
  quotedGrossMinor?: string;
  quotedFeeMinor?: string;
  quotedNetMinor?: string;
}

export interface TradeResult {
  requestId: string;
  kind: 'trade';
  status: 'confirmed' | 'rejected';
  createdAt: string;
  receipt?: PersonalReceipt;
  code?: string;
  quote?: ExecutionQuote;
}

export interface TradingPage<T> {
  items: T[];
  nextCursor?: string;
}

export interface Valuation {
  valueMinor: string;
  costMinor: string;
  unrealizedMinor: string;
  realizedMinor: string;
  returnPercent?: string;
}

export interface PortfolioPosition extends Valuation {
  marketId: string;
  ticker: string;
  username: string;
  status: TradingStatus;
  quantity: string;
  priceMinor: string;
  sharePercent: string;
  issuePercent: string;
  weekPricesMinor?: readonly string[];
  buyoutPending?: boolean;
}

export interface Portfolio extends TradingPage<PortfolioPosition>, Valuation {
  availableMinor: string;
}

// HTTP identifiers and minor units stay decimal strings across the UI boundary.
export interface WalletRef {
  kind: 'user' | 'bot';
  id: string;
}
export interface WalletRecipient extends WalletRef {
  username: string;
}
export interface WalletPageData<T> {
  items: T[];
  nextCursor?: string;
}
export interface WalletResultHeader {
  requestId: string;
  kind: string;
  status: 'confirmed' | 'rejected';
  code?: string;
  createdAt: string;
}
