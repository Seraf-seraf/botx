import type {ListingApplication, PendingFinancialOperation} from './contracts';
import type {TransferPermission} from './wallet-contracts';
import type {Operation, Symbol} from './contracts';

export interface AdminInitialBalance { readonly amountMinor: number; readonly revision: number }
export type AdminSettingsResult = {readonly ok: true; readonly setting: AdminInitialBalance; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
export type AdminScope = 'listings' | 'users' | 'economy';
export interface AdminMarket { readonly symbol: Symbol; readonly status: 'active' | 'paused'; readonly reason: string; readonly revision: number; readonly maxOrderGrossMinor?: number }
export type AdminPermissionResult = {readonly ok: true; readonly permission: TransferPermission; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
export type AdminMarketResult = {readonly ok: true; readonly market: AdminMarket; readonly event: AuditEvent} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
export type AdminLoadState = 'ready' | 'loading' | 'empty' | 'error' | 'denied';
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
  readonly action: 'emission' | 'adjustment' | 'trading-limit' | 'market-status' | 'permission-revoke' | 'initial-balance' | 'reward-limit' | 'publication-moderation' | 'listing-return' | 'listing-approve' | 'listing-reject';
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
  readonly dailyLimitMinor?: number; readonly remainingLimitMinor?: number;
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

export interface EconomyReserve { readonly symbol: Symbol; readonly name: string; readonly bcMinor: number; readonly shares: number; readonly priceMinor: number; readonly issuedShares: number; readonly capitalizationMinor: number }
export interface EconomyHistory { readonly asOf: number; readonly buyMinor: number; readonly sellMinor: number; readonly tradeFeesMinor: number; readonly transferVolumeMinor: number; readonly transferFeesMinor: number; readonly reserves: readonly Omit<EconomyReserve, 'capitalizationMinor'>[] }
export interface EconomyView { readonly totalSupplyMinor: number; readonly systemWalletMinor: number; readonly turnover: EconomyHistory & {readonly tradeTotalMinor: number; readonly feesTotalMinor: number}; readonly reserves: readonly EconomyReserve[]; readonly transferFeeBps: number }
export type EconomyResult = {readonly ok: true; readonly view: EconomyView} | {readonly ok: false; readonly reason: 'denied' | 'error' | 'loading' | 'empty'};

export interface AdminMintCommand { readonly amountMinor: number; readonly reason: string; readonly expectedRevision: number; readonly requestId: string }
export interface AdminMintReceipt { readonly requestId: string; readonly number: string; readonly input: AdminMintCommand; readonly createdAt: number; readonly walletBeforeMinor: number; readonly walletAfterMinor: number; readonly supplyBeforeMinor: number; readonly supplyAfterMinor: number }
export interface AdminAdjustmentCommand extends AdminMintCommand { readonly recipientId: string }
export interface AdminAdjustmentReceipt extends AdminMintReceipt { readonly input: AdminAdjustmentCommand; readonly recipientBeforeMinor: number; readonly recipientAfterMinor: number }
export type AdminFinancialResult = {readonly status: 'confirmed' | 'unknown'; readonly receipt: AdminMintReceipt | AdminAdjustmentReceipt} |
  {readonly status: 'rejected'; readonly requestId: string; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage' | 'rejected' | 'not-found'} |
  {readonly status: 'blocked'; readonly requestId: string; readonly blocker: PendingFinancialOperation} |
  {readonly status: 'rejected'; readonly requestId: string; readonly reason: 'funds'; readonly shortageMinor: number};

export type PublicationModerationDecision = 'approve' | 'return' | 'reject';
export type ModerationResult = {readonly ok: true; readonly status: 'published' | 'revision' | 'rejected'; readonly auditEventId: string} | {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
