import type {DividendReceipt} from './dividends-client';
import type {Operation, PendingFinancialOperation, WalletPageData, WalletRef, WalletResultHeader} from './contracts';
import type {Account} from './storage';

export type WalletOperationKind = 'transfer' | 'reward' | 'emission' | 'adjustment';
export interface WalletCommand {
  readonly requestId: string;
  readonly kind: WalletOperationKind;
  readonly initiatorId: string;
  readonly sourceWalletId: string;
  readonly destinationWalletId: string;
  readonly amountMinor: number;
  readonly feeMinor: number;
}
export interface WalletView { readonly id: string; readonly balanceMinor: number }
export interface WalletPending {
  readonly status: 'unknown';
  readonly requestId: string;
  readonly command: WalletCommand;
  readonly fingerprint: string;
  readonly operation: Operation;
  readonly previous: Readonly<Record<string, number>>;
}
export interface Wallets {
  readonly totalSupply: number | null;
  readonly balances: Readonly<Record<string, number>>;
  readonly pending?: readonly WalletPending[] | WalletPending;
  readonly permissions?: readonly TransferPermission[];
}
export type WalletResult = {readonly ok: true; readonly operation: Operation} |
  {readonly ok: false; readonly reason: 'invalid' | 'funds' | 'storage' | 'unknown'} |
  {readonly ok: false; readonly reason: 'blocked'; readonly blocker: PendingFinancialOperation};
export type WalletPreparation = {readonly ok: true; readonly account: Account; readonly operation: Operation} |
  Exclude<WalletResult, {readonly ok: true}>;

export interface Recipient { readonly id: string; readonly kind: 'user' | 'bot'; readonly label: string; readonly username: string; readonly available: boolean }
export type RecipientSearchResult = {readonly ok: true; readonly recipients: readonly Recipient[]} | {readonly ok: false; readonly reason: 'storage'};
export interface TransferPermission { readonly id: string; readonly grantorWalletId: string; readonly granteeBotId: string; readonly maxAmountMinor: number; readonly remainingBudgetMinor: number; readonly status: 'active' | 'revoked'; readonly revision: number }
export interface TransferInput { readonly recipientId: string; readonly amountMinor: number; readonly message: string }
export interface TransferQuote { readonly feeBps: number; readonly feeMinor: number; readonly debitMinor: number; readonly balanceAfterMinor: number; readonly quoteRevision: string }
export type TransferPreviewResult = {readonly ok: true; readonly quote: TransferQuote} |
  {readonly ok: false; readonly reason: 'invalid' | 'recipient' | 'denied' | 'storage'} |
  {readonly ok: false; readonly reason: 'funds'; readonly requiredMinor: number; readonly availableMinor: number; readonly shortfallMinor: number};
export interface TransferState { readonly status: 'ready' | 'error'; readonly blockedMinor: number; readonly actor: {readonly kind: 'user'} | {readonly kind: 'bot'; readonly botId: string}; readonly permissions: readonly TransferPermission[] }

export interface TransferCommand extends TransferInput { readonly requestId: string; readonly expectedFeeBps: number; readonly expectedQuoteRevision: string }
export interface TransferReceipt { readonly requestId: string; readonly number: string; readonly newTerms?: boolean; readonly input: TransferInput; readonly quote: TransferQuote; readonly debitMinor: number; readonly balanceAfterMinor: number; readonly createdAt: number }
export type TransferResult =
  {readonly status: 'confirmed' | 'unknown'; readonly receipt: TransferReceipt} |
  {readonly status: 'terms-changed'; readonly requestId: string; readonly quote: TransferQuote} |
  {readonly status: 'rejected'; readonly requestId: string; readonly reason: 'invalid' | 'recipient' | 'denied' | 'funds' | 'storage'; readonly number?: string} |
  {readonly status: 'blocked'; readonly requestId: string; readonly blocker: PendingFinancialOperation};
export interface TransferRecord { readonly command: TransferCommand; readonly result: TransferResult }

export interface RewardBudget { readonly walletAvailableMinor: number; readonly usedTodayMinor: number; readonly dayKey: string }
export interface RewardHistoryItem { readonly status?: 'confirmed' | 'unknown'; readonly number?: string; readonly id: string; readonly botId: string; readonly recipientId: string; readonly recipientLabel: string; readonly amountMinor: number; readonly reason: string; readonly createdAt: number }
export interface RewardState { readonly budgets: Readonly<Record<string, RewardBudget>>; readonly history: readonly RewardHistoryItem[]; readonly canIssue: boolean }
export type RewardPreviewResult = {readonly ok: true; readonly budget: RewardBudget} |
  {readonly ok: false; readonly reason: 'invalid' | 'recipient' | 'denied' | 'storage' | 'blocked'} |
  {readonly ok: false; readonly reason: 'funds'; readonly availableMinor: number; readonly shortfallMinor: number; readonly budget: RewardBudget};

export interface RewardCommand { readonly botId: string; readonly recipientId: string; readonly amountMinor: number; readonly reason: string; readonly requestId: string }
export interface RewardReceipt { readonly requestId: string; readonly number: string; readonly input: RewardCommand; readonly recipientLabel: string; readonly botLabel: string; readonly createdAt: number; readonly walletAfterMinor: number; readonly recipientBalanceAfterMinor: number }
export type RewardResult = {readonly status: 'confirmed' | 'unknown'; readonly receipt: RewardReceipt} |
  {readonly status: 'rejected'; readonly requestId: string; readonly reason: 'invalid' | 'recipient' | 'denied' | 'funds' | 'storage'} |
  {readonly status: 'blocked'; readonly requestId: string; readonly blocker: PendingFinancialOperation};
export interface RewardRecord { readonly command: RewardCommand; readonly result: RewardResult }

export interface WalletHistoryItem { readonly id: string; readonly kind: 'transfer' | 'reward'; readonly status: 'confirmed' | 'unknown'; readonly number: string; readonly amountMinor: number; readonly createdAt: number; readonly label: string; readonly recipientKind?: 'user' | 'bot'; readonly description: string }

export interface WalletTerms {
  sender: WalletRef;
  recipient: WalletRef;
  amountMinor: string;
  message: string;
  rate: string;
  feeMinor: string;
  totalMinor: string;
  initiator: 'user' | 'owner' | 'bot' | '';
  initiatorId: string;
  paymentId?: string;
}
export interface WalletQuote extends WalletTerms {
  availableMinor: string;
  afterMinor: string;
  shortfallMinor?: string;
  code?: string;
  confirmation?: string;
}
export interface WalletReceipt extends WalletResultHeader {
  kind: 'transfer' | 'reward' | 'payment';
  quote: WalletQuote;
  operationId?: string;
}
export interface WalletEntry {
  dividend?: DividendReceipt;
  operationId: string;
  originalOperationId?: string;
  refundOperationId?: string;
  kind: string;
  amountMinor: string;
  feeMinor?: string;
  afterMinor: string;
  createdAt: string;
  transfer?: WalletTerms;
}
export interface BotBalance {
  botId: string;
  username: string;
  availableMinor: string;
  lockedMinor: string;
  revision: string;
}
export interface BotPermission {
  id: string;
  userId: string;
  botId: string;
  username: string;
  perTransferMinor: string;
  budgetMinor: string;
  spentMinor: string;
  remainingMinor: string;
  revision: string;
  status: 'active' | 'paused' | 'revoked' | '';
  updatedAt: string;
}
export interface BotPermissions extends WalletPageData<BotPermission> {
  total: string;
  active: string;
  transferRate: string;
  transferEnabled: boolean;
}
export interface PermissionReceipt extends WalletResultHeader {
  kind: 'permission_grant' | 'permission_update' | 'permission_pause' | 'permission_resume' | 'permission_revoke' | 'permission_admin_revoke';
  permission: BotPermission;
}
export interface PermissionEvent {
  id: string;
  actorId: string;
  permissionId: string;
  createdAt: string;
  reason: string;
  previous: BotPermission;
  result: PermissionReceipt;
}
export type TransferOutcome = WalletReceipt | PermissionReceipt;
export type TransferAction =
  | {kind: 'transfer'; quote: WalletQuote}
  | {kind: 'permission_grant' | 'permission_update'; botId: string; expectedRevision: string; perTransferMinor: string; budgetMinor: string}
  | {kind: 'permission_pause' | 'permission_resume'; botId: string; expectedRevision: string}
  | {kind: 'permission_revoke'; botId: string; expectedRevision: string}
  | {kind: 'permission_admin_revoke'; id: string; expectedRevision: string; reason: string};

export interface Invoice {
  id: string;
  providerBotId: string;
  providerUsername: string;
  payer: WalletRef;
  purpose: string;
  amountMinor: string;
  createdAt: string;
  expiresAt: string;
  revision: string;
  status: 'open' | 'paid' | 'refunded' | 'canceled' | 'expired' | '';
  eventId?: string;
  operationId?: string;
  refundOperationId?: string;
  quote?: WalletQuote;
  rate?: string;
  feeMinor: string;
  totalMinor: string;
  balanceAfterMinor?: string;
}
export interface InvoiceResult extends WalletResultHeader {
  kind: 'payment_create' | 'payment_cancel';
  payment: Invoice;
}
export interface RewardPage extends BotBalance, WalletPageData<WalletEntry> {
  todayMinor: string;
  dayKey: string;
  rewardRate: string;
  enabled: boolean;
}
export type PaymentOutcome = WalletReceipt | InvoiceResult;
export type PaymentAction =
  | {kind: 'payment' | 'payment_cancel'; invoice: Invoice}
  | {kind: 'payment_create'; botId: string; payer: WalletRef; amountMinor: string; purpose: string; expiresAt: string}
  | {kind: 'reward'; botId: string; recipientId: string; amountMinor: string; reason: string; expectedRate: string};
