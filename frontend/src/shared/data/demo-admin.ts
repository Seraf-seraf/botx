import type {AdminContext, AdminScope, AdminState, AuditEvent} from './admin-contracts';

const VOTE_PUBLICATION_INTERVAL_MS = 15 * 60 * 1000;

const scopes: readonly AdminScope[] = ['listings', 'users', 'economy'];

export function validAdminData(value: unknown): value is {readonly context: AdminContext; readonly auditEvents?: unknown} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const context = (value as {context?: unknown}).context;
  const globalTradeLimit = (value as {globalTradeLimit?: unknown}).globalTradeLimit;
  if (globalTradeLimit !== undefined && !validInitialBalance(globalTradeLimit)) return false;
  const reserveState = (value as {reserveState?: unknown}).reserveState;
  if (reserveState !== undefined && reserveState !== 'unconfigured') return false;
  const pendingDelist = (value as {pendingDelist?: unknown}).pendingDelist;
  if (pendingDelist !== undefined && (!pendingDelist || typeof pendingDelist !== 'object' || Array.isArray(pendingDelist) || typeof (pendingDelist as {requestId?: unknown}).requestId !== 'string' || typeof (pendingDelist as {symbol?: unknown}).symbol !== 'string')) return false;
  const reserveSetup = (value as {reserveSetup?: unknown}).reserveSetup;
  if (reserveSetup !== undefined && (!reserveSetup || typeof reserveSetup !== 'object' || Array.isArray(reserveSetup) || !Number.isSafeInteger((reserveSetup as {initialReserveMinor: number}).initialReserveMinor) || (reserveSetup as {initialReserveMinor: number}).initialReserveMinor <= 0 || typeof (reserveSetup as {requestId: unknown}).requestId !== 'string' || !(reserveSetup as {requestId: string}).requestId.trim() || (reserveSetup as {requestId: string}).requestId.length > 128)) return false;
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return false;
  const candidate = context as {actorId?: unknown; permissions?: unknown};
  return typeof candidate.actorId === 'string' && candidate.actorId.length > 0 && Array.isArray(candidate.permissions) &&
    candidate.permissions.every((item: unknown) => scopes.includes(item as AdminScope));
}

function validRecordedMarket(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const market = value as Record<string, unknown>;
  return typeof market.symbol === 'string' && ['active', 'paused', 'sell-only', 'delisted'].includes(String(market.status)) &&
    typeof market.reason === 'string' && Number.isSafeInteger(market.revision) && (market.revision as number) >= 0 &&
    (market.maxOrderGrossMinor === undefined || Number.isSafeInteger(market.maxOrderGrossMinor) && (market.maxOrderGrossMinor as number) > 0);
}

function validAuditEvent(value: unknown): value is AuditEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  const snapshot = (item: unknown): boolean => !!item && typeof item === 'object' && !Array.isArray(item) &&
    Object.values(item).every((entry: unknown) => typeof entry === 'string' || typeof entry === 'number' && Number.isSafeInteger(entry));
  const permission = event.resultPermission as Record<string, unknown> | undefined;
  const validPermission = permission === undefined || !!permission && typeof permission === 'object' && !Array.isArray(permission) &&
    ['id', 'grantorWalletId', 'granteeBotId'].every((key) => typeof permission[key] === 'string' && (permission[key] as string).length > 0) &&
    ['maxAmountMinor', 'remainingBudgetMinor', 'revision'].every((key) => Number.isSafeInteger(permission[key]) && (permission[key] as number) >= 0) &&
    (permission.status === 'active' || permission.status === 'revoked');
  const listing = event.resultListing as Record<string, unknown> | undefined;
  const listingAction = event.action === 'listing-return' || event.action === 'listing-approve' || event.action === 'listing-reject';
  const validListing = !listingAction || !!listing && typeof listing === 'object' && !Array.isArray(listing) && listing.id === event.subject && typeof listing.name === 'string' && typeof listing.username === 'string' && listing.status === (event.action === 'listing-return' ? 'revision' : event.action === 'listing-approve' ? 'listed' : 'rejected') && Number.isSafeInteger(listing.revision) && listing.revision === (event.after as Record<string, unknown> | undefined)?.revision;
  const before = event.before as Record<string, unknown> | undefined;
  const after = event.after as Record<string, unknown> | undefined;
  const validVote = event.action !== 'vote-exclude' || !!before && !!after && event.subject === 'QST' && (before.voteId === 'deleted-1' || before.voteId === 'bot-1') && before.value === 5 && before.revision === 0 && after.status === 'excluded' && typeof event.time === 'number' && Number.isSafeInteger(event.time) && Number.isSafeInteger(after.applyAt) && (after.applyAt as number) === (Math.floor(event.time / VOTE_PUBLICATION_INTERVAL_MS) + 1) * VOTE_PUBLICATION_INTERVAL_MS;
  return validPermission && validListing && validVote && ['id', 'requestId', 'actorId', 'actorName', 'reason', 'subject'].every((key) => typeof event[key] === 'string' && (event[key] as string).trim().length > 0) &&
    typeof event.time === 'number' && Number.isFinite(event.time) &&
    (event.action === 'emission' || event.action === 'reserve-setup' || event.action === 'adjustment' || event.action === 'trading-limit' || event.action === 'global-trading-limit' || event.action === 'market-status' || event.action === 'market-delist-start' || event.action === 'market-delist-finalize' || event.action === 'market-delist-resume' || event.action === 'vote-exclude' || event.action === 'permission-revoke' || event.action === 'initial-balance' || event.action === 'reward-limit' || event.action === 'publication-moderation' || event.action === 'listing-return' || event.action === 'listing-approve' || event.action === 'listing-reject') && (event.result === 'completed' || event.result === 'saved') &&
    (event.resultMarket === undefined || validRecordedMarket(event.resultMarket)) && snapshot(event.before) && snapshot(event.after);
}

export function validAuditEvents(value: unknown): value is readonly AuditEvent[] {
  if (!Array.isArray(value) || !value.every(validAuditEvent)) return false;
  const excluded = value.filter((event: AuditEvent) => event.action === 'vote-exclude').map((event: AuditEvent) => `${event.subject}:${event.before.voteId}`);
  return new Set(value.map((event: AuditEvent) => event.id)).size === value.length &&
    new Set(value.map((event: AuditEvent) => event.requestId)).size === value.length && new Set(excluded).size === excluded.length;
}

export const DEFAULT_INITIAL_BALANCE = {amountMinor: 5_000_000, revision: 0} as const;

export function validInitialBalance(value: unknown): value is {amountMinor: number; revision: number} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const setting = value as Record<string, unknown>;
  return Number.isSafeInteger(setting.amountMinor) && (setting.amountMinor as number) > 0 && Number.isSafeInteger(setting.revision) && (setting.revision as number) >= 0;
}

export function initialAdmin(scenario?: string): AdminState {
  return {markets: [], initialBalance: DEFAULT_INITIAL_BALANCE, context: {actorId: 'admin-1', permissions: [...scopes]}, auditStatus: 'ready',
    auditEvents: [
      {id: 'BX-E-500', requestId: 'emission-500', actorId: 'admin-1', actorName: 'Мария Иванова', time: Date.UTC(2026, 10, 27, 6), reason: 'Пополнение системного резерва', action: 'emission', subject: 'Системный кошелёк', result: 'completed', before: {walletBalanceMinor: 24_000_000}, after: {amountMinor: 1_000_000, walletBalanceMinor: 25_000_000}},
      {id: 'BX-A-204', requestId: 'adjustment-204', actorId: 'admin-1', actorName: 'Мария Иванова', time: Date.UTC(2026, 10, 28, 5, 30), reason: 'Обновление торгового лимита', action: 'trading-limit', subject: 'QST', result: 'saved', before: {limitMinor: 400_000}, after: {limitMinor: 500_000}},
    ],
    resources: scenario === 'admin-shell-states' ? {listings: 'empty', users: 'loading', economy: 'error'} : {listings: 'ready', users: 'ready', economy: 'ready'}};
}

export const adminIdentityFixture = {
  user: {id: 'U-104', name: 'Seraf', username: '@seraf'},
  owner: {registryId: 'owner-1', id: 'U-208', name: 'Алексей Морозов', username: '@alexey_m'},
  bot: {id: 'telegram-1001', telegramId: '6812345678'},
  connection: {transport: ['HTTP API', 'MCP'], permissions: {balance: 'read', payments: true, rewards: 'bot-wallet'}},
} as const;

export function adminUserWalletId(recipientId: string): string | undefined {
  if (recipientId === adminIdentityFixture.user.id) return 'user';
  if (recipientId === adminIdentityFixture.owner.id) return adminIdentityFixture.owner.id;
  return undefined;
}

export const DEFAULT_REWARD_LIMIT_MINOR = 200_000;

export function rewardLimitSettings(value: unknown): Record<string, {amountMinor: number; revision: number}> | undefined {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every(([id, setting]) => id.trim() && setting && typeof setting === 'object' && !Array.isArray(setting) &&
    Number.isSafeInteger((setting as {amountMinor: number}).amountMinor) && (setting as {amountMinor: number}).amountMinor >= 0 &&
    Number.isSafeInteger((setting as {revision: number}).revision) && (setting as {revision: number}).revision >= 0)) return undefined;
  return value as Record<string, {amountMinor: number; revision: number}>;
}

export interface AdminMintRecord {
  readonly command: import('./admin-contracts').AdminMintCommand;
  readonly result: Extract<import('./admin-contracts').AdminFinancialResult, {receipt: import('./admin-contracts').AdminMintReceipt}>;
  readonly event: AuditEvent;
}

export function validMintRecords(value: unknown): value is readonly AdminMintRecord[] {
  if (!Array.isArray(value)) return false;
  const whole = (item: unknown): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  const valid = value.every((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as Partial<AdminMintRecord>;
    const command = record.command;
    const result = record.result;
    const event = record.event;
    if (!command || !result || !event || (result.status !== 'confirmed' && result.status !== 'unknown') || !result.receipt || !validAuditEvents([event])) return false;
    const receipt = result.receipt;
    return typeof command.requestId === 'string' && command.requestId.trim().length > 0 && command.requestId.length <= 128 && typeof command.reason === 'string' && command.reason.trim() === command.reason && command.reason.length > 0 && whole(command.amountMinor) && command.amountMinor > 0 && whole(command.expectedRevision) &&
      receipt.requestId === command.requestId && typeof receipt.number === 'string' && receipt.number === event.id && receipt.input?.requestId === command.requestId && receipt.input.amountMinor === command.amountMinor && receipt.input.reason === command.reason && receipt.input.expectedRevision === command.expectedRevision &&
      [receipt.createdAt, receipt.walletBeforeMinor, receipt.walletAfterMinor, receipt.supplyBeforeMinor, receipt.supplyAfterMinor].every(whole) && Number.isFinite(new Date(receipt.createdAt).getTime()) && receipt.walletBeforeMinor + command.amountMinor === receipt.walletAfterMinor && receipt.supplyBeforeMinor + command.amountMinor === receipt.supplyAfterMinor &&
      event.requestId === command.requestId && (event.action === 'emission' || event.action === 'reserve-setup') && event.result === 'completed' && event.reason === command.reason && event.time === receipt.createdAt && event.before.revision === command.expectedRevision && event.before.walletBalanceMinor === receipt.walletBeforeMinor && event.before.totalSupplyMinor === receipt.supplyBeforeMinor && event.after.amountMinor === command.amountMinor && event.after.walletBalanceMinor === receipt.walletAfterMinor && event.after.totalSupplyMinor === receipt.supplyAfterMinor;
  });
  return valid && new Set(value.map((entry: AdminMintRecord) => entry.command.requestId)).size === value.length && new Set(value.map((entry: AdminMintRecord) => entry.event.id)).size === value.length;
}

export interface AdminAdjustmentRecord {
  readonly command: import('./admin-contracts').AdminAdjustmentCommand;
  readonly result: {readonly status: 'confirmed' | 'unknown'; readonly receipt: import('./admin-contracts').AdminAdjustmentReceipt};
  readonly event: AuditEvent;
}

export function validAdjustmentRecords(value: unknown): value is readonly AdminAdjustmentRecord[] {
  if (!Array.isArray(value)) return false;
  const whole = (item: unknown): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  const valid = value.every((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const {command, result, event} = entry as Partial<AdminAdjustmentRecord>;
    if (!command || !result || !event || !result.receipt || !validAuditEvents([event]) || (result.status !== 'confirmed' && result.status !== 'unknown')) return false;
    const receipt = result.receipt;
    return typeof command.recipientId === 'string' && adminUserWalletId(command.recipientId) !== undefined && typeof command.requestId === 'string' && command.requestId.trim().length > 0 && command.requestId.length <= 128 && typeof command.reason === 'string' && command.reason.trim() === command.reason && command.reason.length > 0 && whole(command.amountMinor) && command.amountMinor > 0 && whole(command.expectedRevision) &&
      receipt.requestId === command.requestId && receipt.number === event.id && receipt.input?.requestId === command.requestId && receipt.input.recipientId === command.recipientId && receipt.input.amountMinor === command.amountMinor && receipt.input.reason === command.reason && receipt.input.expectedRevision === command.expectedRevision &&
      [receipt.createdAt, receipt.walletBeforeMinor, receipt.walletAfterMinor, receipt.recipientBeforeMinor, receipt.recipientAfterMinor, receipt.supplyBeforeMinor, receipt.supplyAfterMinor].every(whole) && Number.isFinite(new Date(receipt.createdAt).getTime()) && receipt.walletBeforeMinor - command.amountMinor === receipt.walletAfterMinor && receipt.recipientBeforeMinor + command.amountMinor === receipt.recipientAfterMinor && receipt.supplyBeforeMinor === receipt.supplyAfterMinor &&
      event.requestId === command.requestId && event.subject === command.recipientId && event.action === 'adjustment' && event.result === 'completed' && event.reason === command.reason && event.time === receipt.createdAt && event.before.revision === command.expectedRevision && event.before.walletBalanceMinor === receipt.walletBeforeMinor && event.before.recipientBalanceMinor === receipt.recipientBeforeMinor && event.before.totalSupplyMinor === receipt.supplyBeforeMinor && event.after.amountMinor === command.amountMinor && event.after.walletBalanceMinor === receipt.walletAfterMinor && event.after.recipientBalanceMinor === receipt.recipientAfterMinor && event.after.totalSupplyMinor === receipt.supplyAfterMinor;
  });
  return valid && new Set(value.map((entry: AdminAdjustmentRecord) => entry.command.requestId)).size === value.length && new Set(value.map((entry: AdminAdjustmentRecord) => entry.event.id)).size === value.length;
}
