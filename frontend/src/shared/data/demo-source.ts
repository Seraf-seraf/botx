import {currentVote, initialShareReserve, initialVote, projectMarket, validShareReserves, validVoteRecords, VOTE_PERIOD_MS} from './demo-exchange';
import type {ModerationResult, PublicationModerationDecision} from './admin-contracts';
import type {AdminAdjustmentCommand, AdminAdjustmentReceipt, AdminFinancialResult, AdminMintCommand, AdminMintReceipt, EconomyHistory, EconomyResult} from './admin-contracts';
import type {AdminAdjustmentRecord, AdminMintRecord} from './demo-admin';
import type {AdminActivityFilters, AdminActivityResult, AdminActivityDetailResult, AdminActivityItem, AuditEvent} from './admin-contracts';
import {appendAuditEvent} from './admin-audit';
import {adminIdentityFixture, adminUserWalletId, DEFAULT_INITIAL_BALANCE, DEFAULT_REWARD_LIMIT_MINOR, rewardLimitSettings, initialAdmin, validAdminData, validAuditEvents, validInitialBalance, validMintRecords, validAdjustmentRecords} from './demo-admin';
import type {AdminIdentity, AdminIdentityKind, AdminIdentityResult, AdminIdentitySearchResult, AdminLoadResult, AdminMarket, AdminMarketResult, AdminPermissionResult, AdminScope, AdminSettingsResult} from './admin-contracts';
import {activeTransferPermission, getWalletBlocker, getWalletView, prepareWalletOperation, reconcileWalletOperation, rewardDayKey, quoteTransfer, walletPending, USER_WALLET_ID} from './wallet-operations';
import type {RewardCommand, RewardRecord, RewardResult, Recipient, RecipientSearchResult, RewardPreviewResult, TransferCommand, TransferRecord, TransferResult, TransferInput, TransferPreviewResult, WalletCommand, WalletResult, WalletHistoryItem} from './wallet-contracts';
import {FILLED_LISTING_DRAFT} from './demo-fixtures';
import {newsSubscriptions, ownerPublications, validPublicationDraft} from './demo-news';
import {ownerBotProfile, ownerRegistry, resolveListingBot, validateListingDraft} from './demo-owner';
import type {BotMetadataInput, BotMetadataResult, ListingDraftInput, ListingDraftResult, OwnerLoadResult, VerificationResult, BotVerification} from './owner-contracts';
import type {NewsLoadResult, NewsSubscriptionResult, OwnerPublication, PublicationDraft, PublicationWriteResult} from './news-contracts';
import type {Symbol} from './contracts';
import {MAX_FEE_BPS, MAX_TRADE_QUANTITY} from './contracts';
import type {McpAccess, McpAccessResult, McpScope, ApiAccess, ApiAccessResult, ApiScope, AppDataSource, AppSnapshot, FeeSave, FeeSaveResult, FeeSettings, ListingApplication, ListingInput, ListingResult, Operation, OperationResult, PaymentRequest, PaymentResult, PricePoint, Quote, TradeOrder, TradeSide} from './contracts';
import {readAccount, readAccountForActivity, writeAccount} from './storage';
import {tradePreview} from './trade-preview';
import type {Account, AccountStorage} from './storage';

export const QUOTE_INTERVAL_MS = 12_000;
export const DAILY_BONUS = 10_000;
const MARKET_LOADING_MS = 850;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_WINDOW_MS = 60 * 60 * 1000;
const ARCHIVE_BUCKET_MS = 2 * RECENT_WINDOW_MS;
const HISTORY_WINDOW_MS = 30 * DAY_MS;
const MAX_PRICE_MOVE = 0.02;
const MAX_QUOTE_PRICE = 100_000_000;
const MAX_PRICE_POINTS = 700;
const REPRICED_SCENARIO_INITIAL_PRICE_CENTS = 24_800;
const REPRICED_SCENARIO_PRICE_CENTS = 26_000;
const REPRICED_SELL_PRICE_CENTS = 24_000;
const PAYMENT_ID = 'study-bot';
const PAYMENT_AMOUNT_CENTS = 10_000;
const PAYMENT_EXPIRES_AT_MS = Date.UTC(2030, 0, 1);
const MAX_REQUEST_ID_LENGTH = 128;
const EXTERNAL_QUOTE_INTERVAL_MS = 15 * 60 * 1000;
const LEGACY_INITIAL_BALANCE_MINOR = 10_000;
const LEGACY_TRADE_FEE_BPS = 500;
const DEFAULT_TRANSFER_PERMISSION = {id: 'permission-u104-quest', grantorWalletId: USER_WALLET_ID, granteeBotId: 'telegram-1001', maxAmountMinor: 30_000, remainingBudgetMinor: 100_000, status: 'active' as const, revision: 0};

function mintRecordsForAccount(value: unknown, account: Account): readonly AdminMintRecord[] | undefined {
  if (value === undefined) return [];
  if (!validMintRecords(value)) return undefined;
  const raw = account.extras?.admin as {auditEvents?: unknown} | undefined;
  const auditEvents = raw?.auditEvents;
  if (!validAuditEvents(auditEvents)) return undefined;
  const pending = walletPending(account.extras?.wallets ?? {totalSupply: null, balances: {}});
  return value.every(({command, result, event}) => {
    const operation = account.operations.find((item) => item.id === command.requestId);
    const isPending = pending.some((item) => item.requestId === command.requestId);
    const audit = auditEvents.find((item) => item.requestId === command.requestId);
    return operation?.kind === 'emission' && operation.sourceWalletId === 'issuance' && operation.destinationWalletId === 'system' && operation.amountMinor === command.amountMinor && operation.feeMinor === 0 &&
      (result.status === 'unknown' ? isPending && !audit : !isPending && audit?.id === event.id && audit.action === event.action && audit.after.walletBalanceMinor === event.after.walletBalanceMinor && audit.after.totalSupplyMinor === event.after.totalSupplyMinor);
  }) ? value : undefined;
}

function matchingAuditEvent(actual: AuditEvent, recorded: AuditEvent): boolean {
  const sameSnapshot = (left: AuditEvent['before'], right: AuditEvent['before']): boolean => {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key]);
  };
  return actual.id === recorded.id && actual.requestId === recorded.requestId && actual.actorId === recorded.actorId && actual.actorName === recorded.actorName && actual.time === recorded.time && actual.reason === recorded.reason && actual.action === recorded.action && actual.subject === recorded.subject && actual.result === recorded.result &&
    actual.resultMarket === undefined && recorded.resultMarket === undefined && actual.resultPermission === undefined && recorded.resultPermission === undefined && sameSnapshot(actual.before, recorded.before) && sameSnapshot(actual.after, recorded.after);
}

function adjustmentRecordsForAccount(value: unknown, account: Account): readonly AdminAdjustmentRecord[] | undefined {
  if (value === undefined) return [];
  if (!validAdjustmentRecords(value)) return undefined;
  const raw = account.extras?.admin as {auditEvents?: unknown} | undefined;
  if (!validAuditEvents(raw?.auditEvents)) return undefined;
  const auditEvents = raw.auditEvents;
  const pending = walletPending(account.extras?.wallets ?? {totalSupply: null, balances: {}});
  return value.every(({command, result, event}) => {
    const operation = account.operations.find((item) => item.id === command.requestId);
    const pendingOperation = pending.find((item) => item.requestId === command.requestId);
    const audit = auditEvents.find((item) => item.requestId === command.requestId);
    const walletId = adminUserWalletId(command.recipientId);
    return operation?.kind === 'adjustment' && operation.sourceWalletId === 'system' && operation.destinationWalletId === walletId && operation.initiatorId === event.actorId && operation.createdAt === event.time && operation.amountMinor === command.amountMinor && operation.feeMinor === 0 &&
      (result.status === 'unknown' ? Boolean(pendingOperation && walletId && pendingOperation.operation.fingerprint === operation.fingerprint && pendingOperation.operation.createdAt === operation.createdAt && pendingOperation.previous.system === result.receipt.walletBeforeMinor && pendingOperation.previous[walletId] === result.receipt.recipientBeforeMinor && !audit) : !pendingOperation && Boolean(audit && matchingAuditEvent(audit, event)));
  }) ? value : undefined;
}

function withDefaultTransferPermission(account: Account, scenario?: string): Account {
  if (scenario && scenario !== 'admin-permissions' && scenario !== 'admin-identities') return account;
  const wallets = account.extras?.wallets;
  if (wallets?.permissions !== undefined) return account;
  const admin = account.extras?.admin;
  if (validAdminData(admin) && admin.auditEvents !== undefined && (!validAuditEvents(admin.auditEvents) || admin.auditEvents.some((event) => event.action === 'permission-revoke' && event.subject === DEFAULT_TRANSFER_PERMISSION.id))) return account;
  return {...account, extras: {...account.extras, wallets: {...(wallets ?? {totalSupply: null, balances: {bot: 0, system: 0}}), permissions: [DEFAULT_TRANSFER_PERMISSION]}}};
}

function paymentFixture(now: number, scenario?: string): PaymentRequest {
  return {id: PAYMENT_ID, recipient: 'Study Bot', serviceName: 'Игровой предмет', amount: PAYMENT_AMOUNT_CENTS,
    expiresAt: scenario === 'payment-expired' ? now - 1 : PAYMENT_EXPIRES_AT_MS, status: 'open'};
}

function savedPayment(account: Account): PaymentRequest | undefined {
  const value = account.extras?.payments;
  if (!value || typeof value !== 'object') return undefined;
  const payment = value as Partial<PaymentRequest>;
  if (payment.id !== PAYMENT_ID || typeof payment.recipient !== 'string' || !payment.recipient ||
    typeof payment.serviceName !== 'string' || !payment.serviceName || !Number.isSafeInteger(payment.amount) ||
    (payment.amount ?? 0) < 1 || !Number.isSafeInteger(payment.expiresAt) ||
    !['open', 'paid', 'canceled', 'unknown'].includes(payment.status ?? '') ||
    (payment.requestId !== undefined && (typeof payment.requestId !== 'string' || !payment.requestId || payment.requestId.length > MAX_REQUEST_ID_LENGTH)) ||
    (payment.total !== undefined && (!Number.isSafeInteger(payment.total) || payment.total < 1)) ||
    (payment.balanceAfter !== undefined && (!Number.isSafeInteger(payment.balanceAfter) || payment.balanceAfter < 0))) return undefined;
  if ((payment.status === 'paid' || payment.status === 'unknown') &&
    (!payment.requestId || payment.total === undefined || payment.balanceAfter === undefined ||
      !account.operations.some((operation) => operation.id === payment.requestId && operation.kind === 'payment' && operation.amount === payment.total))) return undefined;
  return payment as PaymentRequest;
}

function isTransferRecord(value: unknown): value is TransferRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<TransferRecord>;
  const command = record.command;
  const result = record.result;
  const validQuote = (value: unknown): value is import('./wallet-contracts').TransferQuote => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const quote = value as Record<string, unknown>;
    return Number.isSafeInteger(quote.feeBps) && Number(quote.feeBps) >= 0 && Number(quote.feeBps) <= MAX_FEE_BPS &&
      Number.isSafeInteger(quote.feeMinor) && Number(quote.feeMinor) >= 0 && Number.isSafeInteger(quote.debitMinor) && Number(quote.debitMinor) > 0 &&
      Number.isSafeInteger(quote.balanceAfterMinor) && Number(quote.balanceAfterMinor) >= 0 && typeof quote.quoteRevision === 'string' && Boolean(quote.quoteRevision);
  };
  if (!command || typeof command !== 'object' || typeof command.requestId !== 'string' || !command.requestId ||
    typeof command.recipientId !== 'string' || !command.recipientId || !Number.isSafeInteger(command.amountMinor) || command.amountMinor <= 0 ||
    typeof command.message !== 'string' || !Number.isSafeInteger(command.expectedFeeBps) || command.expectedFeeBps < 0 || command.expectedFeeBps > MAX_FEE_BPS ||
    typeof command.expectedQuoteRevision !== 'string' || !command.expectedQuoteRevision || !result || typeof result !== 'object') return false;
  if ((result.status === 'confirmed' || result.status === 'unknown')) {
    const receipt = result.receipt;
    if (!receipt || typeof receipt !== 'object' || receipt.requestId !== command.requestId || typeof receipt.number !== 'string' || !receipt.number ||
      !Number.isSafeInteger(receipt.createdAt) || !Number.isFinite(new Date(receipt.createdAt).getTime()) || !Number.isSafeInteger(receipt.debitMinor) || !Number.isSafeInteger(receipt.balanceAfterMinor) ||
      !receipt.input || typeof receipt.input !== 'object' || Array.isArray(receipt.input) || !validQuote(receipt.quote)) return false;
    const expectedFeeMinor = Number((BigInt(command.amountMinor) * BigInt(receipt.quote.feeBps) + 5_000n) / 10_000n);
    return receipt.input.recipientId === command.recipientId && receipt.input.amountMinor === command.amountMinor && receipt.input.message === command.message &&
      receipt.quote.feeBps === command.expectedFeeBps && receipt.quote.feeMinor === expectedFeeMinor &&
      receipt.debitMinor === receipt.quote.debitMinor && receipt.balanceAfterMinor === receipt.quote.balanceAfterMinor &&
      receipt.quote.debitMinor === command.amountMinor + receipt.quote.feeMinor;
  }
  return (result.status === 'terms-changed' && result.requestId === command.requestId && validQuote(result.quote)) ||
    (result.status === 'rejected' && result.requestId === command.requestId && ['invalid', 'recipient', 'denied', 'funds', 'storage'].includes(result.reason)) ||
    (result.status === 'blocked' && result.requestId === command.requestId && Boolean(result.blocker && typeof result.blocker === 'object'));
}

function savedPublicProjection(value: unknown, fallback: import('./news-contracts').NewsState): Pick<import('./news-contracts').NewsState, 'publications' | 'revisions'> {
  const data = value as {publicProjection?: {publications?: import('./news-contracts').NewsPublication[]; revisions?: import('./news-contracts').PublicationRevision[]}} | undefined;
  const projection = data?.publicProjection;
  return projection && Array.isArray(projection.publications) && Array.isArray(projection.revisions) ? projection as Pick<import('./news-contracts').NewsState, 'publications' | 'revisions'> : {publications: fallback.publications, revisions: fallback.revisions};
}

interface DemoOptions {
  now: () => number;
  random: () => number;
  schedule: (tick: () => void, intervalMs: number) => () => void;
  initial: (now: number) => AppSnapshot;
  storage?: AccountStorage;
  marketStatus?: AppSnapshot['marketStatus'];
  onStart?: (refresh: () => void) => () => void;
  scheduleOnce?: (tick: () => void, delayMs: number) => () => void;
  exclusive?: <T>(operation: () => T) => Promise<T>;
  migrationWithoutLock?: boolean;
  requireFinancialLock?: boolean;
  scenario?: string;
  waitForTrade?: () => Promise<void>;
}

function localDay(at: number): string {
  const date = new Date(at);
  const digits = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${digits(date.getMonth() + 1)}-${digits(date.getDate())}`;
}

function advanceHistory(previous: readonly PricePoint[], point: PricePoint): readonly PricePoint[] {
  const recentAt = point.at - RECENT_WINDOW_MS;
  const cutoff = point.at - HISTORY_WINDOW_MS;
  const history: PricePoint[] = [];
  let bucket: number | undefined;
  for (const entry of previous) {
    if (entry.at < cutoff || entry.at >= point.at) continue;
    if (entry.at >= recentAt) {
      history.push(entry);
      continue;
    }
    const nextBucket = Math.floor(entry.at / ARCHIVE_BUCKET_MS);
    if (nextBucket === bucket) {
      history[history.length - 1] = entry;
    } else {
      history.push(entry);
      bucket = nextBucket;
    }
  }
  history.push(point);
  return history.slice(-MAX_PRICE_POINTS);
}

function validRewardRecord(value: unknown): value is RewardRecord {
  if (!value || typeof value !== 'object' || !('command' in value) || !('result' in value)) return false;
  const record = value as RewardRecord;
  const command = record.command;
  const result = record.result;
  if (!command || !result || typeof command.requestId !== 'string' || typeof command.botId !== 'string' || typeof command.recipientId !== 'string' || typeof command.reason !== 'string' || !Number.isSafeInteger(command.amountMinor) || command.amountMinor <= 0) return false;
  if (result.status !== 'confirmed' && result.status !== 'unknown') return false;
  const receipt = result.receipt;
  return Boolean(receipt && receipt.requestId === command.requestId && typeof receipt.number === 'string' && typeof receipt.recipientLabel === 'string' && typeof receipt.botLabel === 'string' && Number.isSafeInteger(receipt.createdAt) && Number.isSafeInteger(receipt.walletAfterMinor) && Number.isSafeInteger(receipt.limitAfterMinor) && Number.isSafeInteger(receipt.recipientBalanceAfterMinor));
}

function auditReadError(snapshot: AppSnapshot): AppSnapshot {
  return {...snapshot, admin: {...snapshot.admin, auditStatus: 'error', auditEvents: []}};
}

function withAccount(quoteSnapshot: AppSnapshot, account: Account, now: number): AppSnapshot {
  const feeSave = savedFeeSave(account);
  const owner = ownerRegistry(account.extras?.owner, account.extras?.listings, quoteSnapshot.owner);
  const listings = owner.applications;
  const study = listings.find((item) => item.id === 'study-bot');
  const pausedSymbols = new Set(owner.bots.filter((bot) => owner.applications.some((item) => item.id === bot.applicationId && item.status === 'suspended')).map((bot) => bot.symbol));
  const auditData = account.extras?.admin as {auditEvents?: unknown; adjustmentRecords?: unknown} | undefined;
  const auditIntact = (auditData?.auditEvents === undefined || validAuditEvents(auditData.auditEvents)) && adjustmentRecordsForAccount(auditData?.adjustmentRecords, account) !== undefined;
  const adminData = validAdminData(account.extras?.admin) ? account.extras.admin as {context: import('./admin-contracts').AdminContext; auditEvents?: unknown; markets?: unknown} : undefined;
  const savedMarkets = Array.isArray(adminData?.markets) ? adminData.markets.filter((item: AdminMarket) => item && typeof item.symbol === 'string' && ['active', 'paused', 'sell-only', 'delisted'].includes(item.status) && typeof item.reason === 'string' && Number.isSafeInteger(item.revision) && item.revision >= 0 && (item.maxOrderGrossMinor === undefined || Number.isSafeInteger(item.maxOrderGrossMinor) && item.maxOrderGrossMinor > 0)) as AdminMarket[] : [];
  const availableQuotes = quoteSnapshot.quotes.filter((item) => item.symbol !== 'STUDY');
  const existingStudy = quoteSnapshot.quotes.find((item) => item.symbol === 'STUDY');
  if (study && ['listed', 'suspended'].includes(study.status) && study.input) availableQuotes.push(existingStudy ?? {symbol: 'STUDY', name: 'Study Bot', icon: 'robot',
    price: study.input.price, priorPrice: study.input.price, isNew: true, tradingStatus: 'active', history: [{at: now, price: study.input.price}]});
  const markets: AdminMarket[] = availableQuotes.map((quote) => savedMarkets.find((item) => item.symbol === quote.symbol) ?? {symbol: quote.symbol, status: pausedSymbols.has(quote.symbol) ? 'paused' : quote.tradingStatus, reason: '', revision: 0});
  const quotes = availableQuotes.map((item) => ({...item, ...(item.symbol === 'STUDY' && study?.input ? {initialIssuance: study.input.quantity, initialPriceMinor: study.input.price} : {}), tradingStatus: markets.find((market) => market.symbol === item.symbol)?.status ?? item.tradingStatus}));
  const unknownTradeId = typeof account.extras?.unknownTradeId === 'string' ? account.extras.unknownTradeId : undefined;
  const unknownTrade = unknownTradeId ? account.operations.find(({id}) => id === unknownTradeId) : undefined;
  const payment = account.extras?.payments === undefined ? quoteSnapshot.payments[0] : savedPayment(account);
  const unknownPayment = payment?.status === 'unknown' && payment.requestId
    ? account.operations.find(({id, kind}) => id === payment.requestId && kind === 'payment') : undefined;
  const previousHolding = account.extras?.unknownPreviousHolding;
  const holdings = {...account.holdings};
  if (unknownTrade?.symbol && previousHolding === null) delete holdings[unknownTrade.symbol];
  else if (unknownTrade?.symbol && previousHolding && typeof previousHolding === 'object' &&
    'quantity' in previousHolding && 'cost' in previousHolding &&
    typeof previousHolding.quantity === 'number' && Number.isSafeInteger(previousHolding.quantity) && previousHolding.quantity > 0 &&
    typeof previousHolding.cost === 'number' && Number.isSafeInteger(previousHolding.cost) && previousHolding.cost >= 0) {
    holdings[unknownTrade.symbol] = {quantity: previousHolding.quantity, cost: previousHolding.cost};
  }
  const confirmedBalance = (getWalletView(account, USER_WALLET_ID)?.balanceMinor ?? account.balance) +
    (unknownTrade ? (unknownTrade.kind === 'buy' ? unknownTrade.amount : -unknownTrade.amount) : 0) + (unknownPayment?.amount ?? 0);
  const records = Array.isArray(account.extras?.rewardRecords) ? account.extras.rewardRecords.filter(validRewardRecord) : [];
  const rewardHistory = [...[...records].reverse().filter((item) => item.result.status === 'confirmed' || item.result.status === 'unknown').map((item) => ({status: item.result.status as 'confirmed' | 'unknown', number: item.result.status === 'confirmed' || item.result.status === 'unknown' ? item.result.receipt.number : '', id: item.command.requestId, botId: item.command.botId, recipientId: item.command.recipientId, recipientLabel: item.result.status === 'confirmed' || item.result.status === 'unknown' ? item.result.receipt.recipientLabel : '', amountMinor: item.command.amountMinor, reason: item.command.reason, createdAt: item.result.status === 'confirmed' || item.result.status === 'unknown' ? item.result.receipt.createdAt : 0})), ...quoteSnapshot.reward.history.filter((item) => !records.some((record) => record.command.requestId === item.id))];
  const transferRecords = Array.isArray(account.extras?.transferRecords) ? account.extras.transferRecords.filter(isTransferRecord) : [];
  const walletHistory: WalletHistoryItem[] = [
    ...transferRecords.flatMap(({command, result}) => result.status === 'confirmed' || result.status === 'unknown' ? [{id: command.requestId, kind: 'transfer' as const, status: result.status, number: result.receipt.number, amountMinor: result.status === 'confirmed' ? result.receipt.debitMinor : command.amountMinor, createdAt: result.receipt.createdAt, label: owner.bots.find((bot) => bot.botId === command.recipientId)?.name ?? command.recipientId, ...(owner.bots.some((bot) => bot.botId === command.recipientId) ? {recipientKind: 'bot' as const} : {}), description: command.message}] : []),
    ...records.flatMap(({command, result}) => (result.status === 'confirmed' || result.status === 'unknown') && command.recipientId === 'seraf' ? [{id: command.requestId, kind: 'reward' as const, status: result.status, number: result.receipt.number, amountMinor: command.amountMinor, createdAt: result.receipt.createdAt, label: result.receipt.botLabel, description: command.reason}] : []),
  ].sort((a, b) => b.createdAt - a.createdAt);
  const dayKey = rewardDayKey(now);
  const rewardLimits = rewardLimitSettings((account.extras?.admin as Record<string, unknown> | undefined)?.rewardLimits);
  const rewardBudgets = Object.fromEntries(owner.bots.filter((bot) => rewardLimits && bot.ownerId === owner.ownerId && bot.balanceMinor !== undefined).map((bot) => {
    const setting = rewardLimits?.[bot.botId] ?? {amountMinor: DEFAULT_REWARD_LIMIT_MINOR, revision: 0};
    const dailyLimitMinor = setting.amountMinor;
    const usedTodayMinor = rewardHistory.filter((item) => !records.some((record) => record.command.requestId === item.id) && item.botId === bot.botId && rewardDayKey(item.createdAt) === dayKey).reduce((sum, item) => sum + item.amountMinor, 0) + account.operations.filter((operation) => operation.kind === 'reward' && operation.sourceWalletId === bot.botId && !walletPending(account.extras?.wallets ?? {totalSupply: null, balances: {}}).some((pending) => pending.requestId === operation.id) && rewardDayKey(operation.date) === dayKey).reduce((sum, operation) => sum + operation.amount, 0);
    return [bot.botId, {walletAvailableMinor: getWalletView(account, bot.botId)?.balanceMinor ?? bot.balanceMinor!, dailyLimitMinor, usedTodayMinor, remainingLimitMinor: Math.max(0, dailyLimitMinor - usedTodayMinor), dayKey, revision: setting.revision}];
  }));
  return {
    ...quoteSnapshot,
    accountRevision: account.revision,
    reward: {...quoteSnapshot.reward, history: rewardHistory, budgets: rewardBudgets},
    owner: {...owner, applications: owner.applications.map((item) => { const bot = owner.bots.find((entry) => entry.applicationId === item.id); const market = markets.find((entry) => entry.symbol === bot?.symbol); return market && ['listed', 'suspended'].includes(item.status) ? {...item, status: market.status === 'delisted' ? 'delisted' : market.status === 'paused' ? 'suspended' : 'listed', ...(market.status === 'delisted' ? {reason: market.reason, decisionAt: auditData?.auditEvents && validAuditEvents(auditData.auditEvents) ? [...auditData.auditEvents].reverse().find((event) => event.action === 'market-delist-finalize' && event.subject === market.symbol)?.time ?? item.decisionAt : item.decisionAt} : {})} : item; }), bots: owner.bots.filter((bot) => bot.ownerId === owner.ownerId).map((bot) => ownerBotProfile({...quoteSnapshot.owner.bots.find((item) => item.botId === bot.botId), ...bot}, owner.applications.find((item) => item.id === bot.applicationId))), status: quoteSnapshot.owner.status, initialDraft: quoteSnapshot.owner.initialDraft},
    admin: validAdminData(account.extras?.admin) ? {
      ...quoteSnapshot.admin, markets, context: account.extras.admin.context,
      initialBalance: (account.extras.admin as Record<string, unknown>).initialBalance === undefined ? {amountMinor: LEGACY_INITIAL_BALANCE_MINOR, revision: 0} : validInitialBalance((account.extras.admin as Record<string, unknown>).initialBalance) ? (account.extras.admin as Record<string, unknown>).initialBalance as typeof DEFAULT_INITIAL_BALANCE : undefined,
      auditEvents: !auditIntact ? [] : account.extras.admin.auditEvents === undefined ? quoteSnapshot.admin.auditEvents : validAuditEvents(account.extras.admin.auditEvents) ? account.extras.admin.auditEvents : [],
      auditStatus: auditIntact ? 'ready' : 'error',
    } : {...quoteSnapshot.admin, markets, context: initialAdmin().context, auditEvents: initialAdmin().auditEvents, auditStatus: 'ready', initialBalance: {amountMinor: LEGACY_INITIAL_BALANCE_MINOR, revision: 0}},
    news: {...quoteSnapshot.news, ...savedPublicProjection(account.extras?.publications, quoteSnapshot.news), ownerPublications: ownerPublications(account.extras?.publications, quoteSnapshot.news.ownerPublications), subscribedBotIds: newsSubscriptions(account.extras?.news, quoteSnapshot.news.subscribedBotIds, quoteSnapshot.news.bots)},
    integrations: {api: savedApi(account) ?? quoteSnapshot.integrations.api, mcp: savedMcp(account) ?? quoteSnapshot.integrations.mcp},
    listings: listings.map((item) => {
      const bot = owner.bots.find((entry) => entry.applicationId === item.id);
      const market = markets.find((entry) => entry.symbol === bot?.symbol);
      const {ownerName, ...withoutOwnerName} = item;
      const listing = bot ? {...withoutOwnerName, ownerId: bot.ownerId, ...(item.ownerId === bot.ownerId && ownerName ? {ownerName} : {})} : item;
      return market && ['listed', 'suspended'].includes(item.status) ? {...listing, status: market.status === 'paused' ? 'suspended' : 'listed'} : listing;
    }),
    quotes,
    wallets: [USER_WALLET_ID, ...Object.keys(account.extras?.wallets?.balances ?? {bot: 0, system: 0})].map((id) => id === USER_WALLET_ID ? {id, balanceMinor: confirmedBalance} : getWalletView(account, id)!).filter(Boolean),
    balance: confirmedBalance,
    ...(account.extras?.initialGrant && typeof account.extras.initialGrant === 'object' ? {initialGrant: account.extras.initialGrant as NonNullable<AppSnapshot['initialGrant']>} : {}),
    walletHistory,
    transfer: {...quoteSnapshot.transfer!, permissions: account.extras?.wallets?.permissions ?? []},
    holdings: unknownTrade ? holdings : account.holdings,
    operations: account.operations.filter(({id}) => id !== unknownTrade?.id && id !== unknownPayment?.id && !walletPending(account.extras?.wallets ?? {totalSupply: null, balances: {}}).some((item) => item.requestId === id)),
    bonusClaimed: account.claimedOn === localDay(now),
    fees: feeSave?.status === 'unknown' ? feeSave.previous : validFees(account.extras?.fees) ? account.extras.fees : account.extras?.fees === undefined ? {...quoteSnapshot.fees, buyBps: LEGACY_TRADE_FEE_BPS, sellBps: LEGACY_TRADE_FEE_BPS} : quoteSnapshot.fees,
    feeSave,
    unknownTradeId,
    unknownTrade,
    now,
    payments: [payment].filter((item): item is PaymentRequest => Boolean(item)).map((payment) =>
      payment.status === 'open' && payment.expiresAt <= now ? {...payment, status: 'expired'} : payment),
  };
}

function validFees(value: unknown): value is AppSnapshot['fees'] {
  if (!value || typeof value !== 'object') return false;
  const fees = value as Record<string, unknown>;
  return ['buyBps', 'sellBps', 'transferBps', 'serviceBps'].every((key) =>
    typeof fees[key] === 'number' && Number.isInteger(fees[key]) && fees[key] >= 0 && fees[key] <= MAX_FEE_BPS);
}

function savedFeeSave(account: Account): FeeSave | undefined {
  const value = account.extras?.feeSave;
  if (!value || typeof value !== 'object') return undefined;
  const save = value as Partial<FeeSave>;
  return typeof save.requestId === 'string' && !!save.requestId && save.requestId.length <= MAX_REQUEST_ID_LENGTH &&
    (save.status === 'unknown' || save.status === 'saved') && validFees(save.settings) && validFees(save.previous)
    ? save as FeeSave : undefined;
}

const API_SCOPES: readonly ApiScope[] = ['quotes', 'history', 'rewards', 'payments'];
interface ApiRecord { readonly requestId: string; readonly action: 'save' | 'revoke'; readonly access: ApiAccess }
function validApi(value: unknown): value is ApiAccess {
  if (!value || typeof value !== 'object') return false;
  const api = value as Partial<ApiAccess>;
  return typeof api.connected === 'boolean' && Array.isArray(api.scopes) &&
    api.scopes.every((scope: unknown) => API_SCOPES.includes(scope as ApiScope)) && new Set(api.scopes).size === api.scopes.length;
}
function integrationData(account: Account): Record<string, unknown> {
  const value = account.extras?.integrations;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function savedApi(account: Account): ApiAccess | undefined {
  const api = integrationData(account).api;
  return validApi(api) ? api : undefined;
}
function apiRecords(account: Account): ApiRecord[] {
  const value = integrationData(account).apiRecords;
  if (!Array.isArray(value)) return [];
  return value.filter((entry: unknown): entry is ApiRecord => {
    if (!entry || typeof entry !== 'object') return false;
    const record = entry as Partial<ApiRecord>;
    return typeof record.requestId === 'string' && !!record.requestId && record.requestId.length <= MAX_REQUEST_ID_LENGTH &&
      (record.action === 'save' || record.action === 'revoke') && validApi(record.access);
  });
}

const MCP_SCOPES: readonly McpScope[] = ['market', 'trade', 'history'];
interface McpRecord { readonly requestId: string; readonly action: 'save' | 'revoke'; readonly access: McpAccess }
function validMcp(value: unknown): value is McpAccess {
  if (!value || typeof value !== 'object') return false;
  const mcp = value as Partial<McpAccess>;
  return typeof mcp.connected === 'boolean' && Number.isSafeInteger(mcp.limitMinor) && (mcp.limitMinor ?? 0) > 0 &&
    Array.isArray(mcp.scopes) && mcp.scopes.every((scope: unknown) => MCP_SCOPES.includes(scope as McpScope)) &&
    new Set(mcp.scopes).size === mcp.scopes.length;
}
function savedMcp(account: Account): McpAccess | undefined {
  const mcp = integrationData(account).mcp;
  return validMcp(mcp) ? mcp : undefined;
}
function mcpRecords(account: Account): McpRecord[] {
  const value = integrationData(account).mcpRecords;
  if (!Array.isArray(value)) return [];
  return value.filter((entry: unknown): entry is McpRecord => {
    if (!entry || typeof entry !== 'object') return false;
    const record = entry as Partial<McpRecord>;
    return typeof record.requestId === 'string' && !!record.requestId && record.requestId.length <= MAX_REQUEST_ID_LENGTH &&
      (record.action === 'save' || record.action === 'revoke') && validMcp(record.access);
  });
}

export class DemoDataSource implements AppDataSource {
  private snapshot: AppSnapshot;
  private account: Account;
  private readonly initialQuotes: ReadonlyMap<Symbol, Quote>;
  private readonly lastStaleQuoteSuccessAt: number;
  private readonly listeners = new Set<() => void>();
  private started = false;
  private active = false;
  private cancelStorage: (() => void) | undefined;
  private cancelLoading: (() => void) | undefined;
  private cancelTimer: (() => void) | undefined;
  private feeErrorOccurred = false;
  private draftErrorOccurred = false;
  private ownerMigration: Promise<void> | undefined;
  private ownerGeneration = 0;
  private ownerReadFailed = false;
  private activityReadFailed = false;
  private publicationSaveFailed = false;
  private voteSaveFailed = false;
  private voteReadRecovered = false;

  constructor(private readonly options: DemoOptions) {
    const now = options.now();
    this.lastStaleQuoteSuccessAt = Math.floor(now / EXTERNAL_QUOTE_INTERVAL_MS) * EXTERNAL_QUOTE_INTERVAL_MS - EXTERNAL_QUOTE_INTERVAL_MS;
    const base = options.initial(now);
    this.initialQuotes = new Map(base.quotes.map((quote) => [quote.symbol, quote]));
    const initialListings: ListingApplication[] = base.listings.map((item) => item.id === 'quest-bot' && options.scenario?.startsWith('owner-') ? {...item, status: options.scenario === 'owner-paused' || options.scenario === 'owner-bot-paused' ? 'suspended' : 'listed'} : item.id !== 'study-bot' ? item :
      options.scenario && ['admin-listing-return', 'listing-review-ready', 'listing-submitting', 'listing-review-pending', 'listing-returned', 'listing-rejected-owner', 'listing-approved-owner', 'listing-listed-owner'].includes(options.scenario) ? {...item, name: FILLED_LISTING_DRAFT.name, username: FILLED_LISTING_DRAFT.username, draft: FILLED_LISTING_DRAFT, applicationNumber: 'BX-L-204', submittedAt: Date.UTC(2026, 10, 29, 12, 20), revision: 0, processing: options.scenario === 'listing-submitting', managementVerification: 'verified', verification: {requestId: 'fixture-verification', requestedAt: now, status: 'verified', contact: '@alexey_m', checkedAt: now, moderator: 'Мария Иванова'}, status: options.scenario === 'listing-returned' ? 'revision' : options.scenario === 'listing-rejected-owner' ? 'rejected' : options.scenario === 'listing-approved-owner' ? 'approved' : options.scenario === 'listing-listed-owner' ? 'listed' : options.scenario === 'listing-review-pending' || options.scenario === 'admin-listing-return' ? 'pending' : 'draft', ...(options.scenario === 'listing-returned' || options.scenario === 'listing-rejected-owner' ? {reason: options.scenario === 'listing-returned' ? 'Добавь, какие задания доступны в StudyBot и как пользователь получает результат.' : 'StudyBot не отвечает на команды. Проверить заявленные возможности не удалось.', moderator: 'Мария Иванова', decisionAt: Date.UTC(2026, 10, 29, 13, 30)} : {}), ...(options.scenario === 'listing-approved-owner' || options.scenario === 'listing-listed-owner' ? {ticker: 'STUDY', initialPriceMinor: 10_000, issuedQuantity: 10_000, input: {price: 10_000, quantity: 10_000}} : {})} :
      options.scenario?.startsWith('owner-verification-') ? {...item, name: FILLED_LISTING_DRAFT.name, username: FILLED_LISTING_DRAFT.username, status: 'draft', draft: {...FILLED_LISTING_DRAFT, verificationComment: 'Я создал StudyBot и готов подтвердить управление.'}, applicationNumber: 'BX-L-204', managementVerification: options.scenario === 'owner-verification-failed' ? 'failed' : options.scenario === 'owner-verification-verified' ? 'verified' : 'pending', verification: {requestId: 'fixture-verification', requestedAt: Date.UTC(2026, 10, 29, 12, 15), status: options.scenario === 'owner-verification-failed' ? 'failed' : options.scenario === 'owner-verification-verified' ? 'verified' : 'pending', contact: '@alexey_m', ...(options.scenario === 'owner-verification-failed' ? {reason: 'Не удалось связаться с тобой по указанному контакту. Проверь username и оставь удобное время для связи.', checkedAt: Date.UTC(2026, 10, 29, 13, 10)} : options.scenario === 'owner-verification-verified' ? {moderator: 'Мария Иванова', checkedAt: Date.UTC(2026, 10, 29, 12, 18)} : {})}} :
      options.scenario === 'listing-approved' ? {...item, status: 'listed', input: {price: 10_000, quantity: 10_000}, listedAt: now, requestId: 'fixture-approved'} :
      options.scenario === 'listing-rejected' ? {...item, status: 'rejected', reason: 'Не удалось подтвердить управление ботом.', requestId: 'fixture-rejected'} :
      options.scenario === 'listing-pending' ? {...item, processing: true} :
      options.scenario?.startsWith('listing-draft-') || options.scenario === 'listing-duplicate' || options.scenario === 'owner-ready' || options.scenario === 'owner-paused' ? {...item, status: 'draft'} :
      options.scenario === 'owner-approved' ? {...item, status: 'approved'} :
      options.scenario === 'owner-revision' ? {...item, status: 'revision', reason: 'Уточни описание бота'} :
      options.scenario?.startsWith('owner-') ? {...item, applicationNumber: 'BX-L-204', submittedAt: Date.UTC(2026, 10, 29)} : item);
    if (options.scenario === 'owner-bot-archived') initialListings.push({id: 'archive-bot', name: 'ArchiveBot', username: '@archive_bot', status: 'delisted', decisionAt: Date.UTC(2026, 10, 26, 12)});
    const ownerStatus = options.scenario === 'owner-loading' ? 'loading' : options.scenario === 'owner-error' ? 'error' : options.scenario === 'owner-denied' ? 'denied' : 'ready';
    const initialDraft = options.scenario === 'listing-draft-filled' || options.scenario === 'listing-draft-save-error' ? FILLED_LISTING_DRAFT :
      options.scenario === 'listing-draft-invalid' ? {...FILLED_LISTING_DRAFT, username: 'study helper', description: '', links: 'study', contact: ''} :
      options.scenario === 'listing-duplicate' ? {...FILLED_LISTING_DRAFT, username: '@quest_bot'} : undefined;
    const initial: AppSnapshot = {...base, admin: initialAdmin(options.scenario), reward: {...base.reward, canIssue: options.scenario !== 'reward-no-permission'}, transfer: {status: options.scenario === 'transfer-wallet-error' ? 'error' : 'ready', blockedMinor: options.scenario === 'initial-grant-pending' || options.scenario === 'initial-grant-granted' ? 0 : 12_000, actor: options.scenario === 'transfer-denied' || options.scenario === 'admin-permissions' ? {kind: 'bot', botId: 'telegram-1001'} : {kind: 'user'}, permissions: []}, integrations: {api: {...base.integrations.api, connected: options.scenario !== 'api-disconnected'}, mcp: {...base.integrations.mcp, connected: options.scenario !== 'mcp-disconnected'}}, listings: initialListings,
      owner: {...base.owner, initialDraft, status: ownerStatus, bots: options.scenario === 'owner-empty' ? [] : options.scenario?.startsWith('owner-verification-') ? base.owner.bots.map((bot) => bot.applicationId === 'study-bot' ? {...bot, name: FILLED_LISTING_DRAFT.name, username: FILLED_LISTING_DRAFT.username} : bot) : options.scenario === 'owner-bot-archived' ? [...base.owner.bots, {botId: 'telegram-archive', ownerId: base.owner.ownerId, applicationId: 'archive-bot', name: 'ArchiveBot', username: '@archive_bot', ticker: 'ARCH', updatedAt: Date.UTC(2026, 10, 26, 12)}] : options.scenario === 'owner-bot-paused' ? base.owner.bots.map((bot) => bot.botId === 'telegram-1001' ? {...bot, updatedAt: Date.UTC(2026, 10, 29, 8, 10)} : bot) : options.scenario === 'owner-metadata-review' ? base.owner.bots.map((bot) => bot.botId === 'telegram-1001' && bot.publishedMetadata ? {...bot, metadataReview: {status: 'pending' as const, input: {...bot.publishedMetadata, description: 'Обновлённые сведения QuestBot'}, revision: 1, expectedRevision: 0, requestId: 'fixture-metadata', submittedAt: now}, metadataRevision: 1} : bot) : base.owner.bots, applications: initialListings}};
    if (!options.scenario || options.scenario === 'admin-publication-moderation') {
      const publicItem = initial.news.publications.find((item) => item.publicationId === 'quest-team' && item.status === 'published');
      const bot = initial.owner.bots.find((item) => item.ownerId === initial.owner.ownerId && item.symbol === publicItem?.botId);
      const publicRevision = initial.news.revisions.find((item) => item.revisionId === publicItem?.revisionId && item.publicationId === publicItem.publicationId);
      if (publicItem && bot && publicRevision) {
        const draft: PublicationDraft = {category: publicItem.category, title: publicItem.title, body: publicRevision.paragraphs.join('\n\n'), ...(publicItem.version === undefined ? {} : {version: publicItem.version})};
        Object.assign(initial, {news: {...initial.news, ownerPublications: [...initial.news.ownerPublications, {publicationId: publicItem.publicationId, botId: bot.botId, authorId: initial.owner.ownerId, draft, revision: 1, status: 'published', publishedRevisionId: publicItem.revisionId, updatedAt: publicItem.publishedAt}]}});
      }
    }
    if (options.scenario && ['publication-new', 'publication-validation', 'publication-save-error', 'publication-no-rights', 'publication-review'].includes(options.scenario)) {
      Object.assign(initial, {news: {...initial.news, ownerPublications: [{publicationId: 'owner-quest-december', botId: 'telegram-1001', authorId: initial.owner.ownerId, draft: {category: 'patchnote', title: options.scenario === 'publication-validation' ? '' : 'Новые маршруты декабря', body: options.scenario === 'publication-validation' ? '' : 'Три зимних маршрута откроются 1 декабря. Добавили задания для команд, подбор маршрутов по сложности и отдельные награды за прохождение.', version: '2.5'}, revision: 1, status: options.scenario === 'publication-review' ? 'review' : 'draft', updatedAt: now}, {publicationId: 'owner-quest-maintenance', botId: 'telegram-1001', authorId: initial.owner.ownerId, draft: {category: 'maintenance', title: 'Плановые работы', body: 'Уточним время проведения работ.'}, revision: 1, status: 'revision', updatedAt: now}]}});
    }
    if (options.scenario && ['publication-returned', 'publication-rejected', 'publication-published', 'publication-revision-review'].includes(options.scenario)) {
      const team = initial.news.publications.find((item) => item.publicationId === 'quest-team')!;
      const teamBody = initial.news.revisions.find((item) => item.revisionId === team.revisionId)!.paragraphs.join('\n\n');
      const teamDraft: PublicationDraft = {category: team.category, title: team.title, body: teamBody, ...(team.version === undefined ? {} : {version: team.version})};
      const decision = {reason: options.scenario === 'publication-rejected' ? 'Публикация содержит ссылки, не относящиеся к QuestBot.' : 'Укажи дату, часовой пояс и какие функции будут недоступны.', moderator: 'Мария Иванова', decidedAt: options.scenario === 'publication-rejected' ? Date.UTC(2026, 10, 29, 6, 30) : Date.UTC(2026, 10, 28, 12, 40)};
      const ownerPublications: OwnerPublication[] = [
        {publicationId: 'quest-team', botId: 'telegram-1001', authorId: initial.owner.ownerId, draft: teamDraft, publishedRevisionId: team.revisionId, decision: {reason: 'Материал виден в общей ленте и на странице QuestBot.', moderator: 'Мария Иванова', decidedAt: team.publishedAt}, ...(options.scenario === 'publication-revision-review' ? {draftRevision: {draft: teamDraft, status: 'review' as const}} : {}), revision: 1, status: 'published', updatedAt: team.publishedAt},
        {publicationId: 'owner-quest-december', botId: 'telegram-1001', authorId: initial.owner.ownerId, draft: {category: 'patchnote', title: 'Новые маршруты декабря', body: 'Три зимних маршрута откроются 1 декабря.', version: '2.5'}, revision: 1, status: 'draft', updatedAt: now},
        {publicationId: 'owner-quest-maintenance', botId: 'telegram-1001', authorId: initial.owner.ownerId, draft: {category: 'maintenance', title: 'Плановые работы', body: 'Уточним время проведения работ.'}, revision: 1, status: options.scenario === 'publication-rejected' ? 'rejected' : 'revision', decision, updatedAt: decision.decidedAt},
      ];
      Object.assign(initial, {news: {...initial.news, ownerPublications}});
    }
    if (options.scenario === 'admin-publication-moderation') {
      const draft: PublicationDraft = {category: 'patchnote', title: 'Новые маршруты декабря', body: 'Три зимних маршрута откроются 1 декабря. Добавили задания для команд, подбор маршрутов по сложности и отдельные награды за прохождение.', version: '2.5'};
      Object.assign(initial, {news: {...initial.news, ownerPublications: [...initial.news.ownerPublications, {publicationId: 'owner-quest-december', botId: 'telegram-1001', authorId: initial.owner.ownerId, draft, revision: 1, status: 'review', updatedAt: Date.UTC(2026, 10, 29, 6, 20)}]}});
    }
    const fallback = {
      extras: {fees: initial.fees, admin: {context: initial.admin.context, auditEvents: options.scenario?.startsWith('admin-reserve-') || options.scenario === 'admin-exchange-settings' ? [] : initial.admin.auditEvents, initialBalance: DEFAULT_INITIAL_BALANCE, ...(['admin-reserve-unconfigured', 'admin-reserve-unknown', 'admin-reserve-error'].includes(options.scenario ?? '') ? {reserveState: 'unconfigured'} : {}), ...((!options.scenario || options.scenario?.startsWith('trade-') && options.scenario !== 'trade-reserve-bc' || options.scenario === 'market-sell-only' || ['sell-repriced', 'buy-insufficient', 'buy-repriced'].includes(options.scenario ?? '') || options.scenario?.startsWith('admin-reserve-') || options.scenario === 'admin-exchange-settings' || options.scenario === 'admin-economy' || options.scenario === 'admin-market-limits' || options.scenario === 'admin-initial-balance' || options.scenario === 'admin-mint' || options.scenario === 'admin-mint-unknown' || options.scenario === 'admin-mint-rejected' || options.scenario?.startsWith('admin-adjustment')) ? {economy: {asOf: now, buyMinor: 12_400_000, sellMinor: 6_050_000, tradeFeesMinor: 922_500, transferVolumeMinor: 3_500_000, transferFeesMinor: 17_500, reserves: [{symbol: 'QST', name: 'QuestBot', shares: 2_500, priceMinor: 24_800, issuedShares: 10_000}]}} : {}), ...((options.scenario === 'admin-global-limit-conflict' || options.scenario === 'admin-exchange-settings' || options.scenario === 'trade-limit') ? {globalTradeLimit: {amountMinor: options.scenario === 'trade-limit' ? 50_000 : 500_000, revision: 1}} : {}), ...(options.scenario === 'admin-market-limits' ? {markets: [{symbol: 'QST', status: 'active', reason: '', revision: 0, maxOrderGrossMinor: 500_000}]} : ['admin-delist-ready', 'admin-delist-error'].includes(options.scenario ?? '') ? {markets: [{symbol: 'QST', status: 'sell-only', reason: 'Прекращение поддержки', revision: 1}]} : {})}, ...((!options.scenario || options.scenario?.startsWith('trade-') && options.scenario !== 'trade-reserve-bc' || options.scenario === 'market-sell-only' || ['sell-repriced', 'buy-insufficient', 'buy-repriced'].includes(options.scenario ?? '') || options.scenario?.startsWith('admin-reserve-') || options.scenario === 'admin-exchange-settings' || options.scenario === 'admin-economy' || options.scenario === 'admin-market-limits' || options.scenario === 'admin-initial-balance' || options.scenario === 'admin-mint' || options.scenario === 'admin-mint-unknown' || options.scenario === 'admin-mint-rejected' || options.scenario?.startsWith('admin-adjustment')) ? {wallets: {totalSupply: 200_000_000, balances: {system: options.scenario?.startsWith('admin-reserve-') || options.scenario === 'admin-exchange-settings' ? 0 : 25_000_000, bot: 0, 'telegram-1001': 1_250_000}}} : options.scenario === 'admin-permissions' ? {wallets: {totalSupply: null, balances: {bot: 0, system: 0, 'telegram-1001': 1250000}, permissions: [DEFAULT_TRANSFER_PERMISSION]}} : options.scenario === 'reward-low-funds' ? {wallets: {totalSupply: null, balances: {bot: 0, system: 0, 'telegram-1001': 2000}}} : {})},
      revision: 0,
      balance: options.scenario?.startsWith('admin-adjustment') ? 328_000 : options.scenario === 'admin-market-limits' ? 2_000_000 : options.scenario && ['reward-success', 'reward-unknown', 'reward-received', 'reward-next'].includes(options.scenario) ? 302875 : initial.balance,
      holdings: ['admin-delist-ready', 'admin-delist-error'].includes(options.scenario ?? '') ? Object.fromEntries(Object.entries(initial.holdings).filter(([symbol]) => symbol !== 'QST')) : initial.holdings,
      operations: initial.operations,
      claimedOn: null,
    };
    const historyScenario = options.scenario && ['wallet-history-filter-empty', 'wallet-after-transfer', 'wallet-after-reward', 'wallet-transfer-unknown', 'wallet-after-reprice'].includes(options.scenario);
    const historyFee = options.scenario === 'wallet-after-reprice' ? 250 : 125;
    const historyInput = {recipientId: 'maria', amountMinor: 25000, message: 'за совместный квест'};
    const historyCommand: TransferCommand = {...historyInput, requestId: 'transfer-1048', expectedFeeBps: historyFee === 250 ? 100 : 50, expectedQuoteRevision: `0:${historyFee === 250 ? 100 : 50}`};
    const historyBase: Account = {...fallback, extras: {...fallback.extras, ...(options.scenario === 'wallet-after-reprice' ? {fees: {...initial.fees, transferBps: 100}} : {}), wallets: {totalSupply: null, balances: {bot: 0, system: 0, maria: 0, 'telegram-1001': 1250000}}}};
    const historyTransfer = historyScenario ? prepareWalletOperation(historyBase, {requestId: historyCommand.requestId, kind: 'transfer', initiatorId: USER_WALLET_ID, sourceWalletId: USER_WALLET_ID, destinationWalletId: 'maria', amountMinor: 25000, feeMinor: historyFee}, now, options.scenario === 'wallet-transfer-unknown') : undefined;
    const historyQuote = {feeBps: historyCommand.expectedFeeBps, feeMinor: historyFee, debitMinor: 25000 + historyFee, balanceAfterMinor: 328000 - 25000 - historyFee, quoteRevision: historyCommand.expectedQuoteRevision};
    const historyResult: TransferResult = {status: options.scenario === 'wallet-transfer-unknown' ? 'unknown' : 'confirmed', receipt: {requestId: historyCommand.requestId, number: 'BX-T-1048', input: historyInput, quote: historyQuote, debitMinor: historyQuote.debitMinor, balanceAfterMinor: historyQuote.balanceAfterMinor, createdAt: now}};
    const historyAccount = historyTransfer?.ok ? {...historyTransfer.account, extras: {...historyTransfer.account.extras, transferRecords: [{command: historyCommand, result: historyResult}]}} : fallback;
    const walletFixture = options.scenario === 'wallet-ledger-unknown' ? prepareWalletOperation(fallback, {
      requestId: 'wallet-fixture-unknown', kind: 'transfer', initiatorId: USER_WALLET_ID,
      sourceWalletId: USER_WALLET_ID, destinationWalletId: 'bot', amountMinor: 1000, feeMinor: 0,
    }, now, true) : undefined;
    const rewardFixtureCommand: RewardCommand = {botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: options.scenario === 'wallet-after-reward' ? 'Завершён командный квест' : 'Командный квест', requestId: 'reward-208'};
    const seedReward = options.scenario && ['reward-received', 'reward-next', 'reward-unknown'].includes(options.scenario);
    const rewardFixture = seedReward ? prepareWalletOperation({...fallback, extras: {...fallback.extras, wallets: {totalSupply: null, balances: {bot: 0, system: 0, 'telegram-1001': 1250000}}}}, {requestId: rewardFixtureCommand.requestId, kind: 'reward', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: USER_WALLET_ID, amountMinor: 5000, feeMinor: 0}, now, options.scenario === 'reward-unknown') : undefined;
    const rewardResult: RewardResult = {status: options.scenario === 'reward-unknown' ? 'unknown' : 'confirmed', receipt: {requestId: rewardFixtureCommand.requestId, number: 'BX-R-208', input: rewardFixtureCommand, recipientLabel: 'Seraf', botLabel: 'QuestBot', createdAt: now, walletAfterMinor: 1245000, limitAfterMinor: 150000, recipientBalanceAfterMinor: 307875}};
    const historyReward = options.scenario === 'wallet-after-reward' ? prepareWalletOperation(historyAccount, {requestId: rewardFixtureCommand.requestId, kind: 'reward', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: USER_WALLET_ID, amountMinor: 5000, feeMinor: 0}, now + 300000) : undefined;
    const historyRewardResult: RewardResult = {status: 'confirmed', receipt: {...(rewardResult as Extract<RewardResult, {status: 'confirmed' | 'unknown'}>).receipt, createdAt: now + 300000}};
    let activityAccount: Account | undefined;
    if (options.scenario === 'admin-activity') {
      let account: Account = {...fallback, balance: 323025, operations: [], extras: {...fallback.extras, wallets: {totalSupply: null, balances: {system: 0, maria: 0, 'telegram-1001': 1000000}, permissions: [DEFAULT_TRANSFER_PERMISSION]}}};
      const fixtures: readonly {command: WalletCommand; time: number}[] = [
        {command: {requestId: 'BX-T-1002', kind: 'transfer', initiatorId: USER_WALLET_ID, sourceWalletId: USER_WALLET_ID, destinationWalletId: 'maria', amountMinor: 5000, feeMinor: 25}, time: Date.UTC(2026, 10, 28, 12)},
        {command: {requestId: 'BX-R-190', kind: 'reward', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: USER_WALLET_ID, amountMinor: 10000, feeMinor: 0}, time: Date.UTC(2026, 10, 28, 13, 20)},
        {command: {requestId: 'BX-R-191', kind: 'reward', initiatorId: 'telegram-1001', sourceWalletId: 'telegram-1001', destinationWalletId: 'maria', amountMinor: 45000, feeMinor: 0}, time: Date.UTC(2026, 10, 29, 6)},
      ];
      for (const fixture of fixtures) {
        const prepared = prepareWalletOperation(account, fixture.command, fixture.time);
        if (!prepared.ok) throw new Error('Invalid admin activity fixture');
        account = prepared.account;
      }
      const transferCommand: TransferCommand = {requestId: 'BX-T-1002', recipientId: 'maria', amountMinor: 5000, message: '', expectedFeeBps: 50, expectedQuoteRevision: '0:50'};
      const quote = {feeBps: 50, feeMinor: 25, debitMinor: 5025, balanceAfterMinor: 318000, quoteRevision: '0:50'};
      const rewardCommand: RewardCommand = {requestId: 'BX-R-190', botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 10000, reason: 'Награда за квест'};
      activityAccount = {...account, extras: {...account.extras,
        transferRecords: [{command: transferCommand, result: {status: 'confirmed', receipt: {requestId: transferCommand.requestId, number: 'BX-T-1002', input: transferCommand, quote, debitMinor: 5025, balanceAfterMinor: 318000, createdAt: fixtures[0]!.time}}}],
        rewardRecords: [{command: rewardCommand, result: {status: 'confirmed', receipt: {requestId: rewardCommand.requestId, number: 'BX-R-190', input: rewardCommand, recipientLabel: 'Seraf', botLabel: 'QuestBot', createdAt: fixtures[1]!.time, walletAfterMinor: 990000, limitAfterMinor: 0, recipientBalanceAfterMinor: 328000}}}],
      }};
    }
    let reserveAccount: Account | undefined;
    if (options.scenario === 'admin-reserve-low' || options.scenario === 'admin-exchange-settings') {
      const amountMinor = options.scenario === 'admin-reserve-low' ? 300_000 : 25_000_000;
      const command: AdminMintCommand = {requestId: 'fixture-reserve', amountMinor, reason: 'Подготовка к запуску', expectedRevision: 0};
      const prepared = prepareWalletOperation(fallback, {requestId: command.requestId, kind: 'emission', initiatorId: initial.admin.context.actorId, sourceWalletId: 'issuance', destinationWalletId: 'system', amountMinor, feeMinor: 0}, now);
      if (!prepared.ok) throw new Error('Invalid reserve fixture');
      const receipt: AdminMintReceipt = {requestId: command.requestId, number: 'BX-E-501', input: command, createdAt: now, walletBeforeMinor: 0, walletAfterMinor: amountMinor, supplyBeforeMinor: 200_000_000, supplyAfterMinor: 200_000_000 + amountMinor};
      const event: AuditEvent = {id: receipt.number, requestId: command.requestId, actorId: initial.admin.context.actorId, actorName: 'Мария Иванова', time: now, reason: command.reason, action: 'reserve-setup', subject: 'Системный кошелёк', result: 'completed', before: {walletBalanceMinor: 0, totalSupplyMinor: receipt.supplyBeforeMinor, revision: 0}, after: {amountMinor, walletBalanceMinor: amountMinor, totalSupplyMinor: receipt.supplyAfterMinor}};
      reserveAccount = {...prepared.account, extras: {...prepared.account.extras, admin: {...fallback.extras.admin, auditEvents: [...fallback.extras.admin.auditEvents, event], mintRecords: [{command, result: {status: 'confirmed', receipt}, event}], reserveSetup: {initialReserveMinor: amountMinor, requestId: command.requestId}}}};
    }
    let grantAccount: Account | undefined;
    if (options.scenario === 'initial-grant-pending' || options.scenario === 'initial-grant-granted') {
      const grantBase: Account = {...fallback, balance: 0, holdings: {}, operations: [], extras: {...fallback.extras,
        wallets: {totalSupply: 200_000_000, balances: {system: 0, bot: 0}},
        admin: {...fallback.extras.admin, auditEvents: [], reserveState: 'unconfigured'},
        initialGrant: {status: 'pending', requestId: 'initial-grant-1'}}};
      if (options.scenario === 'initial-grant-granted') {
        const amountMinor = DEFAULT_INITIAL_BALANCE.amountMinor;
        const command: AdminMintCommand = {requestId: 'fixture-grant-reserve', amountMinor, reason: 'Стартовый резерв', expectedRevision: 0};
        const funded = prepareWalletOperation(grantBase, {requestId: command.requestId, kind: 'emission', initiatorId: initial.admin.context.actorId, sourceWalletId: 'issuance', destinationWalletId: 'system', amountMinor, feeMinor: 0}, now);
        if (!funded.ok) throw new Error('Invalid initial grant reserve fixture');
        const receipt: AdminMintReceipt = {requestId: command.requestId, number: 'BX-E-501', input: command, createdAt: now, walletBeforeMinor: 0, walletAfterMinor: amountMinor, supplyBeforeMinor: 200_000_000, supplyAfterMinor: 200_000_000 + amountMinor};
        const event: AuditEvent = {id: receipt.number, requestId: command.requestId, actorId: initial.admin.context.actorId, actorName: 'Мария Иванова', time: now, reason: command.reason, action: 'reserve-setup', subject: 'Системный кошелёк', result: 'completed', before: {walletBalanceMinor: 0, totalSupplyMinor: receipt.supplyBeforeMinor, revision: 0}, after: {amountMinor, walletBalanceMinor: amountMinor, totalSupplyMinor: receipt.supplyAfterMinor}};
        const ready: Account = {...funded.account, extras: {...funded.account.extras, admin: {...fallback.extras.admin, auditEvents: [event], reserveSetup: {initialReserveMinor: amountMinor, requestId: command.requestId}, mintRecords: [{command, result: {status: 'confirmed', receipt}, event}]}}};
        const prepared = prepareWalletOperation(ready, {requestId: 'initial-grant-1', kind: 'adjustment', initiatorId: 'system', sourceWalletId: 'system', destinationWalletId: USER_WALLET_ID, amountMinor, feeMinor: 0}, now);
        if (!prepared.ok) throw new Error('Invalid initial grant fixture');
        grantAccount = {...prepared.account, extras: {...prepared.account.extras, initialGrant: {status: 'granted', requestId: 'initial-grant-1', amountMinor}}};
      } else grantAccount = grantBase;
    }
    const scenarioFallback = grantAccount ?? reserveAccount ?? activityAccount ?? (historyReward?.ok ? {...historyReward.account, extras: {...historyReward.account.extras, rewardRecords: [{command: rewardFixtureCommand, result: historyRewardResult}]}} : historyTransfer?.ok ? historyAccount : rewardFixture?.ok ? {...rewardFixture.account, extras: {...rewardFixture.account.extras, rewardRecords: [{command: rewardFixtureCommand, result: rewardResult}]}} : walletFixture?.ok ? walletFixture.account : fallback);
    let readFailed = !options.storage;
    try {
      this.account = withDefaultTransferPermission(readAccount(options.storage) ?? scenarioFallback, options.scenario);
    } catch {
      this.account = scenarioFallback;
      readFailed = true;
    }
    this.ownerReadFailed = readFailed;
    this.activityReadFailed = readFailed;
    if (!this.activityReadFailed && options.storage) {
      try { readAccountForActivity(options.storage); } catch { this.activityReadFailed = true; }
    }
    const repricedTrade = options.scenario === 'buy-repriced' || options.scenario === 'sell-repriced'
      ? this.account.operations.find((operation) => operation.kind === (options.scenario === 'buy-repriced' ? 'buy' : 'sell') && operation.breakdown?.unitPrice === (options.scenario === 'buy-repriced' ? REPRICED_SCENARIO_PRICE_CENTS : REPRICED_SELL_PRICE_CENTS))
      : undefined;
    const quotes = repricedTrade?.breakdown
      ? initial.quotes.map((quote) => quote.symbol === repricedTrade.symbol ? {...quote, price: repricedTrade.breakdown!.unitPrice} : quote)
      : initial.quotes;
    this.snapshot = withAccount({...initial, transfer: {...initial.transfer!, status: readFailed ? 'error' : initial.transfer!.status}, owner: {...initial.owner, status: readFailed ? 'error' : initial.owner.status}, quotes, payments: [paymentFixture(now, options.scenario)], marketStatus: options.marketStatus ?? initial.marketStatus}, this.account, now);
    this.snapshot = {...this.snapshot, quotes: projectMarket(this.snapshot.quotes, validVoteRecords(this.account.extras?.votes) ? this.account.extras.votes : {}, now, options.scenario, this.account, this.snapshot.fees)};
    if (options.storage && this.activityReadFailed) this.snapshot = auditReadError(this.snapshot);
  }

  private migrateOwner(): Promise<void> {
    if (this.ownerMigration) return this.ownerMigration;
    const generation = this.ownerGeneration;
    const run = (): void => {
      if (generation !== this.ownerGeneration) return;
      if (!this.options.storage) throw new Error('BOTX account storage is unavailable');
      const current = readAccount(this.options.storage);
      if (!current?.extras?.listings || current.extras.owner) { this.applyAccount(current); return; }
      if (!this.options.exclusive && !this.options.scenario && !this.options.migrationWithoutLock) throw new Error('Account migration requires an exclusive lock');
      const owner = ownerRegistry(undefined, current.extras.listings, this.snapshot.owner);
      const {status: _status, ...registry} = {...owner, status: this.snapshot.owner.status};
      const migrated = {...current, revision: current.revision + 1, extras: {...current.extras, owner: registry}};
      writeAccount(this.options.storage, migrated);
      this.applyAccount(migrated);
    };
    const exclusive = this.options.exclusive as ((callback: () => void) => Promise<void>) | undefined;
    const promise = exclusive ? exclusive(run) : Promise.resolve().then(run);
    this.ownerMigration = promise.finally(() => { if (this.ownerMigration === promiseResult) this.ownerMigration = undefined; });
    const promiseResult = this.ownerMigration;
    return promiseResult;
  }

  readonly reloadAdmin = async (scope: AdminScope): Promise<AdminLoadResult> => {
    const setStatus = (status: import('./admin-contracts').AdminLoadState): void => {
      this.publish({...this.snapshot, admin: {...this.snapshot.admin, resources: {...this.snapshot.admin.resources, [scope]: status}}});
    };
    if (!((scope === 'users' || scope === 'economy') && this.activityReadFailed) && !this.snapshot.admin.context.permissions.includes(scope)) {
      setStatus('denied');
      return {ok: false, reason: 'denied'};
    }
    setStatus('loading');
    await Promise.resolve();
    try {
      if (!this.options.storage) throw new Error('BOTX account storage is unavailable');
      const account = scope === 'users' || scope === 'economy' ? readAccountForActivity(this.options.storage) : readAccount(this.options.storage);
      if ((scope === 'users' || scope === 'economy') && (this.activityReadFailed || this.snapshot.admin.auditStatus === 'error')) {
        this.account = withDefaultTransferPermission(account ?? this.account, this.options.scenario);
        this.publish(withAccount(this.snapshot, this.account, this.options.now()));
      } else this.applyAccount(account);
      if (scope === 'users' || scope === 'economy') this.activityReadFailed = false;
      if ((scope === 'users' || scope === 'economy') && this.snapshot.admin.auditStatus === 'error') {
        setStatus('error');
        return {ok: false, reason: 'error'};
      }
      if (!this.snapshot.admin.context.permissions.includes(scope)) {
        setStatus('denied');
        return {ok: false, reason: 'denied'};
      }
      setStatus(scope === 'listings' && this.options.scenario === 'admin-shell-states' ? 'empty' : 'ready');
      return {ok: true};
    } catch {
      if (scope === 'users' || scope === 'economy') {
        this.activityReadFailed = true;
        this.publish(auditReadError(this.snapshot));
      }
      setStatus('error');
      return {ok: false, reason: 'error'};
    }
  };

  readonly reloadOwner = async (): Promise<OwnerLoadResult> => {
    const generation = this.ownerGeneration;
    this.publish({...this.snapshot, owner: {...this.snapshot.owner, status: 'loading'}});
    await Promise.resolve();
    try {
      await this.migrateOwner();
      if (generation !== this.ownerGeneration) return {ok: false, reason: 'error'};
      if (!this.options.storage) throw new Error('BOTX account storage is unavailable');
      const account = readAccount(this.options.storage);
      if (this.ownerReadFailed && account) {
        this.account = account;
        this.publish(withAccount(this.snapshot, account, this.options.now()));
      } else this.applyAccount(account);
      this.ownerReadFailed = false;
      this.publish({...this.snapshot, owner: {...this.snapshot.owner, status: 'ready'}});
      return {ok: true};
    } catch {
      if (generation !== this.ownerGeneration) return {ok: false, reason: 'error'};
      this.ownerReadFailed = true;
      this.publish({...this.snapshot, owner: {...this.snapshot.owner, status: 'error'}});
      return {ok: false, reason: 'error'};
    }
  };

  private async publicationTransaction(action: () => PublicationWriteResult): Promise<PublicationWriteResult> {
    const run = (): PublicationWriteResult => { this.applyAccount(readAccount(this.options.storage)); return action(); };
    try {
      const exclusive = this.options.exclusive as ((callback: () => PublicationWriteResult) => Promise<PublicationWriteResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  }

  private publicationWrite(kind: 'save' | 'submit', requestId: string, payload: string, make: () => PublicationWriteResult): PublicationWriteResult {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH) return {ok: false, reason: 'invalid'};
    const value = this.account.extras?.publications;
    if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) return {ok: false, reason: 'storage'};
    const data = (value ?? {}) as Record<string, unknown>;
    if ('records' in data && (!Array.isArray(data.records) || !data.records.every((record: unknown) => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
      const entry = record as Record<string, unknown>;
      return typeof entry.requestId === 'string' && (entry.kind === 'save' || entry.kind === 'submit') && typeof entry.payload === 'string' &&
        Boolean(entry.result && typeof entry.result === 'object' && 'ok' in entry.result && entry.result.ok === true && 'publication' in entry.result &&
          ownerPublications({publications: [entry.result.publication]}, []).length === 1);
    }))) return {ok: false, reason: 'storage'};
    if ('publications' in data && (!Array.isArray(data.publications) || ownerPublications(data, []).length !== data.publications.length)) return {ok: false, reason: 'storage'};
    const records = Array.isArray(data.records) ? data.records : [];
    const prior = records.find((record: {requestId?: string}) => record.requestId === requestId);
    if (prior) return prior.kind === kind && prior.payload === payload ? prior.result as PublicationWriteResult : {ok: false, reason: 'invalid'};
    const result = make();
    if (!result.ok) return result;
    if (this.options.scenario === 'publication-save-error' && !this.publicationSaveFailed) { this.publicationSaveFailed = true; return {ok: false, reason: 'storage'}; }
    const existing = this.snapshot.news.ownerPublications.some((item) => item.publicationId === result.publication.publicationId);
    const publications = existing ? this.snapshot.news.ownerPublications.map((item) => item.publicationId === result.publication.publicationId ? result.publication : item) : [...this.snapshot.news.ownerPublications, result.publication];
    const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, publications: {...data, publications, records: [...records, {requestId, kind, payload, result}]}}};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, this.options.now()));
    return result;
  }

  readonly moderatePublication = async (publicationId: string, revisionId: string, decision: PublicationModerationDecision, reason: string, expectedRevision: number, requestId: string): Promise<ModerationResult> => {
    const run = (): ModerationResult => {
      this.applyAccount(readAccount(this.options.storage));
      const admin = this.snapshot.admin;
      if (!admin.context.permissions.includes('listings')) return {ok: false, reason: 'denied'};
      if (typeof publicationId !== 'string' || !publicationId.trim() || typeof revisionId !== 'string' || !revisionId.trim() || typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1) || !['approve', 'return', 'reject'].includes(decision)) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready') return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) return prior.action === 'publication-moderation' && prior.subject === publicationId && prior.before.revisionId === revisionId && prior.before.revision === expectedRevision && prior.after.decision === decision && prior.reason === reason.trim() ? {ok: true, status: prior.after.status as 'published' | 'revision' | 'rejected', auditEventId: prior.id} : {ok: false, reason: 'conflict'};
      const item = this.snapshot.news.ownerPublications.find((entry) => entry.publicationId === publicationId);
      if (!item || item.revision !== expectedRevision || revisionId !== `${publicationId}:${expectedRevision}` || !(item.status === 'review' || item.status === 'published' && item.draftRevision?.status === 'review')) return {ok: false, reason: 'conflict'};
      const draft = item.status === 'published' ? item.draftRevision!.draft : item.draft;
      const status = decision === 'approve' ? 'published' : decision === 'return' ? 'revision' : 'rejected';
      const now = this.options.now();
      const updated: OwnerPublication = {...item, draft, draftRevision: undefined, status, ...(decision === 'approve' ? {publishedRevisionId: revisionId} : {}), revision: item.revision + 1, decision: {reason: reason.trim(), moderator: 'Мария Иванова', decidedAt: now}, updatedAt: now};
      const event = {id: `BX-P-${crypto.randomUUID()}`, requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: now, reason: reason.trim(), action: 'publication-moderation' as const, subject: publicationId, result: 'saved' as const, before: {revision: expectedRevision, revisionId}, after: {status, decision}};
      const audited = appendAuditEvent(admin, event);
      const rawPublications = this.account.extras?.publications;
      if (rawPublications !== undefined && (!rawPublications || typeof rawPublications !== 'object' || Array.isArray(rawPublications))) return {ok: false, reason: 'storage'};
      const data = (rawPublications ?? {}) as Record<string, unknown>;
      if ('publications' in data && (!Array.isArray(data.publications) || ownerPublications(data, []).length !== data.publications.length)) return {ok: false, reason: 'storage'};
      if ('publicProjection' in data && (!data.publicProjection || typeof data.publicProjection !== 'object' || !Array.isArray((data.publicProjection as Record<string, unknown>).publications) || !Array.isArray((data.publicProjection as Record<string, unknown>).revisions))) return {ok: false, reason: 'storage'};
      const publications = this.snapshot.news.ownerPublications.map((entry) => entry.publicationId === publicationId ? updated : entry);
      let publicItems = [...this.snapshot.news.publications];
      let revisions = [...this.snapshot.news.revisions];
      if (decision === 'approve') {
        const bot = this.snapshot.owner.bots.find((entry) => entry.botId === item.botId);
        if (!bot?.symbol) return {ok: false, reason: 'conflict'};
        const existing = publicItems.find((entry) => entry.publicationId === publicationId);
        const category = draft.category === 'update' ? 'announcement' : draft.category;
        const publicItem: import('./news-contracts').NewsPublication = {publicationId, revisionId, botId: bot.symbol, category, authorId: item.authorId, authorName: 'Алексей Морозов', publishedAt: existing?.publishedAt ?? now, updatedAt: now, source: 'bot', title: draft.title, summary: draft.body, ...(draft.version === undefined ? {} : {version: draft.version}), status: 'published'};
        const version = Math.max(0, ...revisions.filter((entry) => entry.publicationId === publicationId).map((entry) => entry.version)) + 1;
        publicItems = [...publicItems.filter((entry) => entry.publicationId !== publicationId), publicItem];
        revisions = [...revisions, {publicationId, revisionId, version, authorName: publicItem.authorName, createdAt: now, changeSummary: reason.trim(), paragraphs: draft.body.split(/\n\s*\n/)}];
      }
      const rawAdmin = this.account.extras?.admin as Record<string, unknown> | undefined;
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...rawAdmin, context: admin.context, auditEvents: audited.auditEvents}, publications: {...data, publications, publicProjection: {publications: publicItems, revisions}}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, now));
      return {ok: true, status, auditEventId: event.id};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly savePublicationDraft = async (botId: string, publicationId: string | null, draft: PublicationDraft, requestId: string): Promise<PublicationWriteResult> => this.publicationTransaction(() =>
    this.publicationWrite('save', requestId, JSON.stringify([botId, publicationId, draft]), () => {
      if (!validPublicationDraft(draft)) return {ok: false, reason: 'invalid'};
      const bot = this.snapshot.owner.bots.find((item) => item.botId === botId && item.ownerId === this.snapshot.owner.ownerId);
      if (!bot || this.snapshot.owner.status !== 'ready' || this.options.scenario === 'publication-no-rights') return {ok: false, reason: 'denied'};
      const previous = publicationId === null ? undefined : this.snapshot.news.ownerPublications.find((item) => item.publicationId === publicationId);
      if (publicationId !== null && (!previous || previous.botId !== botId || previous.authorId !== this.snapshot.owner.ownerId)) return {ok: false, reason: 'denied'};
      if (previous && !['draft', 'revision', 'rejected', 'published'].includes(previous.status)) return {ok: false, reason: 'conflict'};
      if (previous?.status === 'published' && previous.draftRevision?.status === 'review') return {ok: false, reason: 'conflict'};
      const publication: OwnerPublication = previous?.status === 'published' ? {...previous, draftRevision: {draft: {...draft}, status: 'draft'}, revision: previous.revision + 1, updatedAt: this.options.now()} : {...previous, publicationId: previous?.publicationId ?? crypto.randomUUID(), botId, authorId: this.snapshot.owner.ownerId, draft: {...draft}, revision: (previous?.revision ?? 0) + 1, status: 'draft', updatedAt: this.options.now()};
      return {ok: true, publication};
    }));

  readonly submitPublication = async (publicationId: string, expectedRevision: number, requestId: string): Promise<PublicationWriteResult> => this.publicationTransaction(() =>
    this.publicationWrite('submit', requestId, JSON.stringify([publicationId, expectedRevision]), () => {
      const publication = this.snapshot.news.ownerPublications.find((item) => item.publicationId === publicationId);
      if (!publication || publication.authorId !== this.snapshot.owner.ownerId || !this.snapshot.owner.bots.some((bot) => bot.botId === publication.botId && bot.ownerId === this.snapshot.owner.ownerId) || this.snapshot.owner.status !== 'ready' || this.options.scenario === 'publication-no-rights') return {ok: false, reason: 'denied'};
      if (publication.revision !== expectedRevision || !(['draft', 'revision', 'rejected'].includes(publication.status) || publication.status === 'published' && publication.draftRevision?.status === 'draft')) return {ok: false, reason: 'conflict'};
      const draft = publication.status === 'published' ? publication.draftRevision!.draft : publication.draft;
      if (!draft.title.trim() || !draft.body.trim()) return {ok: false, reason: 'invalid'};
      return {ok: true, publication: publication.status === 'published' ? {...publication, draftRevision: {draft, status: 'review'}, revision: publication.revision + 1, updatedAt: this.options.now()} : {...publication, revision: publication.revision + 1, status: 'review', updatedAt: this.options.now()}};
    }));

  readonly reloadNews = async (): Promise<NewsLoadResult> => {
    this.publish({...this.snapshot, news: {...this.snapshot.news, status: 'loading'}});
    this.publish({...this.snapshot, news: {...this.snapshot.news, status: 'ready'}});
    return {ok: true};
  };

  readonly setNewsSubscription = async (botId: Symbol, subscribed: boolean, requestId: string): Promise<NewsSubscriptionResult> => {
    const run = (): NewsSubscriptionResult => {
      this.applyAccount(readAccount(this.options.storage));
      if (!this.snapshot.news.bots.some((bot) => bot.id === botId) || typeof subscribed !== 'boolean' ||
        typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH) return {ok: false, reason: 'invalid'};
      const value = this.account.extras?.news;
      const data = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const records = Array.isArray(data.records) ? data.records.filter((item): item is {requestId: string; botId: Symbol; subscribed: boolean} =>
        item && typeof item === 'object' && typeof item.requestId === 'string' && typeof item.botId === 'string' && typeof item.subscribed === 'boolean') : [];
      const prior = records.find((record) => record.requestId === requestId);
      if (prior) return prior.botId === botId && prior.subscribed === subscribed ? {ok: true, botId, subscribed} : {ok: false, reason: 'invalid'};
      const ids = this.snapshot.news.subscribedBotIds.filter((id) => id !== botId);
      if (subscribed) ids.push(botId);
      const news = {subscribedBotIds: ids, records: [...records, {requestId, botId, subscribed}]};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, news}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, botId, subscribed};
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => NewsSubscriptionResult) => Promise<NewsSubscriptionResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  };

  private transferRecipients(): readonly Recipient[] {
    if (this.options.scenario === 'transfer-recipient-empty') return [];
    return [{id: 'maria', kind: 'user', label: ['admin-activity', 'transfer-success', 'transfer-rejected', 'transfer-unknown', 'transfer-fee-changed'].includes(this.options.scenario ?? '') ? 'Мария' : 'Мария Иванова', username: '@maria_d', available: this.options.scenario !== 'transfer-recipient-unavailable'},
      ...this.snapshot.owner.bots.filter((bot) => bot.balanceMinor !== undefined).map((bot): Recipient => ({id: bot.botId, kind: 'bot', label: bot.name, username: bot.username, available: this.snapshot.owner.applications.some((application) => application.id === bot.applicationId && application.status === 'listed')}))];
  }

  readonly findRewardRecipients = async (query: string): Promise<RecipientSearchResult> => {
    if (this.snapshot.owner.status === 'error') return {ok: false, reason: 'storage'};
    const term = query.trim().toLocaleLowerCase();
    return {ok: true, recipients: this.rewardRecipients().filter((recipient) => `${recipient.id} ${recipient.label} ${recipient.username}`.toLocaleLowerCase().includes(term))};
  };

  private rewardPreview(botId: string, recipientId: string, amountMinor: number, reason: string): RewardPreviewResult {
    if (this.snapshot.owner.status === 'error') return {ok: false, reason: 'storage'};
    const snapshot = withAccount(this.snapshot, this.account, this.options.now());
    const bot = snapshot.owner.bots.find((item) => item.botId === botId && item.ownerId === snapshot.owner.ownerId);
    const budget = snapshot.reward.budgets[botId];
    if (snapshot.owner.status !== 'ready' || !snapshot.reward.canIssue || !bot || !budget) return {ok: false, reason: 'denied'};
    if (typeof reason !== 'string' || !reason.trim() || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) return {ok: false, reason: 'invalid'};
    if (!this.rewardRecipients().some((recipient) => recipient.id === recipientId && recipient.available)) return {ok: false, reason: 'recipient'};
    if (getWalletBlocker(this.account, botId)) return {ok: false, reason: 'blocked'};
    if (amountMinor > budget.walletAvailableMinor) return {ok: false, reason: 'funds', availableMinor: budget.walletAvailableMinor, shortfallMinor: amountMinor - budget.walletAvailableMinor, budget};
    if (amountMinor > budget.remainingLimitMinor) return {ok: false, reason: 'limit', availableMinor: budget.remainingLimitMinor, shortfallMinor: amountMinor - budget.remainingLimitMinor, budget};
    return {ok: true, budget};
  }

  readonly previewReward = async (botId: string, recipientId: string, amountMinor: number, reason: string): Promise<RewardPreviewResult> => this.rewardPreview(botId, recipientId, amountMinor, reason);

  private rewardRecipients(): readonly Recipient[] {
    return [{id: 'seraf', kind: 'user', label: 'Seraf', username: '@seraf', available: true}, ...this.transferRecipients()];
  }

  private rewardRecords(): readonly RewardRecord[] {
    const value = this.account.extras?.rewardRecords;
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(validRewardRecord)) throw new Error('Invalid reward records');
    return value as RewardRecord[];
  }

  private rewardTransaction(action: () => RewardResult, requestId: string): Promise<RewardResult> {
    const run = (): RewardResult => { this.applyAccount(readAccount(this.options.storage)); return action(); };
    const rejected = (): RewardResult => ({status: 'rejected', requestId, reason: 'storage'});
    try { return this.options.exclusive ? this.options.exclusive(run).catch(rejected) : Promise.resolve(this.options.requireFinancialLock ? rejected() : run()); }
    catch { return Promise.resolve(rejected()); }
  }

  readonly grantReward = (command: RewardCommand): Promise<RewardResult> => this.rewardTransaction(() => {
    const reject = (reason: 'invalid' | 'recipient' | 'denied' | 'funds' | 'limit' | 'storage'): RewardResult => ({status: 'rejected', requestId: command.requestId, reason});
    if (typeof command.requestId !== 'string' || !command.requestId.trim() || command.requestId.length > MAX_REQUEST_ID_LENGTH) return reject('invalid');
    const records = this.rewardRecords();
    const prior = records.find((item) => item.command.requestId === command.requestId);
    if (prior) return JSON.stringify([prior.command.botId, prior.command.recipientId, prior.command.amountMinor, prior.command.reason]) === JSON.stringify([command.botId, command.recipientId, command.amountMinor, command.reason]) ? prior.result : reject('invalid');
    if (this.account.operations.some((operation) => operation.id === command.requestId)) return reject('invalid');
    const destination = command.recipientId === 'seraf' ? USER_WALLET_ID : command.recipientId;
    const blocker = getWalletBlocker(this.account, command.botId) ?? getWalletBlocker(this.account, destination);
    if (blocker) return {status: 'blocked', requestId: command.requestId, blocker};
    if (destination === USER_WALLET_ID && typeof this.account.extras?.unknownTradeId === 'string') return {status: 'blocked', requestId: command.requestId, blocker: {kind: 'trade', id: this.account.extras.unknownTradeId}};
    const payment = savedPayment(this.account);
    if (destination === USER_WALLET_ID && payment?.status === 'unknown' && payment.requestId) return {status: 'blocked', requestId: command.requestId, blocker: {kind: 'payment', id: payment.requestId}};
    const preview = this.rewardPreview(command.botId, command.recipientId, command.amountMinor, command.reason);
    if (!preview.ok) return reject(preview.reason === 'blocked' ? 'storage' : preview.reason);
    const state = this.account.extras?.wallets ?? {totalSupply: null, balances: {bot: 0, system: 0}};
    const balances = {...state.balances, [command.botId]: state.balances[command.botId] ?? preview.budget.walletAvailableMinor};
    if (destination !== USER_WALLET_ID && balances[destination] === undefined) balances[destination] = 0;
    const funded = {...this.account, extras: {...this.account.extras, wallets: {...state, balances}}};
    const now = this.options.now();
    const prepared = prepareWalletOperation(funded, {requestId: command.requestId, kind: 'reward', initiatorId: command.botId, sourceWalletId: command.botId, destinationWalletId: destination, amountMinor: command.amountMinor, feeMinor: 0}, now, this.options.scenario === 'reward-unknown');
    if (!prepared.ok) return prepared.reason === 'blocked' ? {status: 'blocked', requestId: command.requestId, blocker: prepared.blocker} : reject(prepared.reason === 'unknown' ? 'storage' : prepared.reason);
    const recipient = this.rewardRecipients().find((item) => item.id === command.recipientId)!;
    const bot = this.snapshot.owner.bots.find((item) => item.botId === command.botId)!;
    const receipt = {requestId: command.requestId, number: `BX-R-${208 + records.length}`, input: {...command}, recipientLabel: recipient.label, botLabel: bot.name, createdAt: now, walletAfterMinor: preview.budget.walletAvailableMinor - command.amountMinor, limitAfterMinor: preview.budget.remainingLimitMinor - command.amountMinor, recipientBalanceAfterMinor: destination === USER_WALLET_ID ? prepared.account.balance : prepared.account.extras?.wallets?.balances[destination] ?? 0};
    const result: RewardResult = {status: this.options.scenario === 'reward-unknown' ? 'unknown' : 'confirmed', receipt};
    const updated = {...prepared.account, extras: {...prepared.account.extras, rewardRecords: [...records, {command: {...command}, result}]}};
    writeAccount(this.options.storage, updated);
    this.account = updated;
    this.publish(withAccount(this.snapshot, updated, now));
    return result;
  }, command.requestId);

  readonly getReward = async (requestId: string): Promise<RewardResult | null> => {
    try { if (!this.options.storage) throw new Error('Storage unavailable'); this.applyAccount(readAccount(this.options.storage)); return this.rewardRecords().find((item) => item.command.requestId === requestId)?.result ?? null; }
    catch { return {status: 'rejected', requestId, reason: 'storage'}; }
  };

  readonly checkReward = async (requestId: string): Promise<RewardResult> => {
    let previous: RewardResult | undefined;
    try { previous = this.rewardRecords().find((item) => item.command.requestId === requestId)?.result; } catch { /* The transaction reports storage failure. */ }
    const checked = await this.rewardTransaction(() => {
      const records = this.rewardRecords();
      const prior = records.find((item) => item.command.requestId === requestId);
      if (!prior) return {status: 'rejected', requestId, reason: 'invalid'};
      if (prior.result.status !== 'unknown') return prior.result;
      const prepared = reconcileWalletOperation(this.account, requestId);
      if (!prepared.ok) return {status: 'rejected', requestId, reason: 'storage'};
      const result: RewardResult = {status: 'confirmed', receipt: prior.result.receipt};
      const updated = {...prepared.account, extras: {...prepared.account.extras, rewardRecords: records.map((item) => item === prior ? {...item, result} : item)}};
      writeAccount(this.options.storage, updated);
      this.account = updated;
      this.publish(withAccount(this.snapshot, updated, this.options.now()));
      return result;
    }, requestId);
    return checked.status === 'rejected' && checked.reason === 'storage' && previous?.status === 'unknown' ? previous : checked;
  };

  readonly reloadTransfer = async (): Promise<void> => {
    try {
      if (!this.options.storage) throw new Error('Storage unavailable');
      this.applyAccount(readAccount(this.options.storage));
      this.publish({...this.snapshot, transfer: {...this.snapshot.transfer!, status: 'ready'}});
    } catch {
      this.publish({...this.snapshot, transfer: {...this.snapshot.transfer!, status: 'error'}});
    }
  };

  readonly findTransferRecipients = async (query: string): Promise<RecipientSearchResult> => {
    if (this.snapshot.transfer?.status === 'error') return {ok: false, reason: 'storage'};
    const term = query.trim().toLocaleLowerCase();
    return {ok: true, recipients: this.transferRecipients().filter((recipient) => `${recipient.id} ${recipient.label} ${recipient.username}`.toLocaleLowerCase().includes(term))};
  };

  readonly previewTransfer = async (input: TransferInput): Promise<TransferPreviewResult> => {
    return quoteTransfer(input, this.transferRecipients(), this.snapshot.transfer!, this.snapshot.balance, this.snapshot.fees.transferBps, this.account.revision);
  };

  private transferRecords(): readonly TransferRecord[] {
    const value = this.account.extras?.transferRecords;
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isTransferRecord)) throw new Error('Invalid transfer records');
    return value as TransferRecord[];
  }

  private transferTransaction(action: () => TransferResult, requestId: string): Promise<TransferResult> {
    const run = (): TransferResult => { this.applyAccount(readAccount(this.options.storage)); return action(); };
    const rejected = (): TransferResult => ({status: 'rejected', requestId, reason: 'storage'});
    try {
      return this.options.exclusive ? this.options.exclusive(run).catch(rejected) : Promise.resolve(this.options.requireFinancialLock ? rejected() : run());
    } catch { return Promise.resolve(rejected()); }
  }

  readonly sendTransfer = (command: TransferCommand): Promise<TransferResult> => this.transferTransaction(() => {
    const reject = (reason: 'invalid' | 'recipient' | 'denied' | 'funds' | 'storage'): TransferResult => ({status: 'rejected', requestId: command.requestId, reason});
    if (typeof command.requestId !== 'string' || !command.requestId.trim() || command.requestId.length > MAX_REQUEST_ID_LENGTH || typeof command.expectedQuoteRevision !== 'string' || !Number.isSafeInteger(command.expectedFeeBps) || command.expectedFeeBps < 0) return reject('invalid');
    const records = this.transferRecords();
    const prior = records.find((item) => item.command.requestId === command.requestId);
    if (prior) return JSON.stringify([prior.command.recipientId, prior.command.amountMinor, prior.command.message, prior.command.expectedFeeBps, prior.command.expectedQuoteRevision]) === JSON.stringify([command.recipientId, command.amountMinor, command.message, command.expectedFeeBps, command.expectedQuoteRevision]) ? prior.result : reject('invalid');
    if (this.account.operations.some((operation) => operation.id === command.requestId)) return reject('invalid');
    const blocker = getWalletBlocker(this.account, USER_WALLET_ID);
    if (blocker) return {status: 'blocked', requestId: command.requestId, blocker};
    if (typeof this.account.extras?.unknownTradeId === 'string') return {status: 'blocked', requestId: command.requestId, blocker: {kind: 'trade', id: this.account.extras.unknownTradeId}};
    const payment = savedPayment(this.account);
    if (payment?.status === 'unknown' && payment.requestId) return {status: 'blocked', requestId: command.requestId, blocker: {kind: 'payment', id: payment.requestId}};
    let account = this.account;
    if (this.options.scenario === 'transfer-fee-changed' && !records.length) {
      account = {...account, extras: {...account.extras, fees: {...this.snapshot.fees, transferBps: 100}}};
    }
    const fee = validFees(account.extras?.fees) ? account.extras.fees.transferBps : this.snapshot.fees.transferBps;
    const transferState = {...this.snapshot.transfer!, permissions: account.extras?.wallets?.permissions ?? []};
    const quote = quoteTransfer(command, this.transferRecipients(), transferState, account.balance, fee, account.revision);
    const selectedPermission = activeTransferPermission(transferState);
    if (!quote.ok) return reject(quote.reason);
    if (transferState.actor.kind === 'bot' && (!selectedPermission || !Number.isSafeInteger(selectedPermission.revision + 1))) return reject('storage');
    const save = (next: Account, result: TransferResult): TransferResult => {
      const updated = {...next, extras: {...next.extras, transferRecords: [...records, {command: {...command}, result}]}};
      writeAccount(this.options.storage, updated);
      this.account = updated;
      this.publish(withAccount(this.snapshot, updated, this.options.now()));
      return result;
    };
    if (command.expectedFeeBps !== fee || command.expectedQuoteRevision !== quote.quote.quoteRevision) {
      return save({...account, revision: account.revision + 1}, {status: 'terms-changed', requestId: command.requestId, quote: {...quote.quote, quoteRevision: `${account.revision + 1}:${fee}`}});
    }
    if (this.options.scenario === 'transfer-rejected' && !records.length) return save({...account, revision: account.revision + 1}, {status: 'rejected', requestId: command.requestId, reason: 'recipient', number: `BX-T-${1048 + records.length}`});
    const currentWallets = account.extras?.wallets ?? {totalSupply: null, balances: {bot: 0, system: 0}};
    const balances = {...currentWallets.balances};
    if (balances[command.recipientId] === undefined) balances[command.recipientId] = this.snapshot.owner.bots.find((bot) => bot.botId === command.recipientId)?.balanceMinor ?? 0;
    const funded = {...account, extras: {...account.extras, wallets: {...currentWallets, balances}}};
    const actor = this.snapshot.transfer!.actor;
    const prepared = prepareWalletOperation(funded, {requestId: command.requestId, kind: 'transfer', initiatorId: actor.kind === 'user' ? USER_WALLET_ID : actor.botId, sourceWalletId: USER_WALLET_ID, destinationWalletId: command.recipientId, amountMinor: command.amountMinor, feeMinor: quote.quote.feeMinor}, this.options.now(), this.options.scenario === 'transfer-unknown');
    if (!prepared.ok) return prepared.reason === 'blocked' ? {status: 'blocked', requestId: command.requestId, blocker: prepared.blocker} : reject(prepared.reason === 'unknown' ? 'storage' : prepared.reason);
    let next = prepared.account;
    if (actor.kind === 'bot') {
      const wallets = next.extras!.wallets!;
      next = {...next, extras: {...next.extras, wallets: {...wallets, permissions: (wallets.permissions ?? []).map((permission) => permission.id === selectedPermission?.id ? {...permission, remainingBudgetMinor: permission.remainingBudgetMinor - quote.quote.debitMinor, revision: permission.revision + 1} : permission)}}};
    }
    const newTerms = records.some((item) => item.result.status === 'terms-changed' && item.result.quote.quoteRevision === command.expectedQuoteRevision && item.command.recipientId === command.recipientId && item.command.amountMinor === command.amountMinor && item.command.message === command.message);
    const receipt = {requestId: command.requestId, newTerms, number: `BX-T-${(this.options.scenario === 'transfer-to-bot' ? 1050 : 1048) + records.length}`, input: {recipientId: command.recipientId, amountMinor: command.amountMinor, message: command.message}, quote: quote.quote, debitMinor: quote.quote.debitMinor, balanceAfterMinor: quote.quote.balanceAfterMinor, createdAt: this.options.now()};
    return save(next, {status: this.options.scenario === 'transfer-unknown' ? 'unknown' : 'confirmed', receipt});
  }, command.requestId);

  readonly getTransfer = async (requestId: string): Promise<TransferResult | null> => {
    try {
      if (!this.options.storage) return {status: 'rejected', requestId, reason: 'storage'};
      this.applyAccount(readAccount(this.options.storage));
      return this.transferRecords().find((item) => item.command.requestId === requestId)?.result ?? null;
    } catch { return {status: 'rejected', requestId, reason: 'storage'}; }
  };

  readonly checkTransfer = async (requestId: string): Promise<TransferResult> => {
    let previous: TransferResult | undefined;
    try { previous = this.transferRecords().find((item) => item.command.requestId === requestId)?.result; } catch { /* The transaction reports storage failure. */ }
    const checked = await this.transferTransaction(() => {
    const records = this.transferRecords();
    const prior = records.find((item) => item.command.requestId === requestId);
    if (!prior) return {status: 'rejected', requestId, reason: 'invalid'};
    if (prior.result.status !== 'unknown') return prior.result;
    const prepared = reconcileWalletOperation(this.account, requestId);
    if (!prepared.ok) return {status: 'rejected', requestId, reason: 'storage'};
    const result: TransferResult = {status: 'confirmed', receipt: prior.result.receipt};
    const updated = {...prepared.account, extras: {...prepared.account.extras, transferRecords: records.map((item) => item === prior ? {...item, result} : item)}};
    writeAccount(this.options.storage, updated);
    this.account = updated;
    this.publish(withAccount(this.snapshot, updated, this.options.now()));
    return result;
    }, requestId);
    return checked.status === 'rejected' && checked.reason === 'storage' && previous?.status === 'unknown' ? previous : checked;
  };

  readonly checkInitialGrant = async (): Promise<{ok: true; status: 'pending' | 'granted'} | {ok: false; reason: 'storage'}> => {
    const run = (): {ok: true; status: 'pending' | 'granted'} | {ok: false; reason: 'storage'} => {
      if (!this.options.storage) return {ok: false, reason: 'storage'};
      this.applyAccount(readAccount(this.options.storage));
      const record = this.account.extras?.initialGrant as {status?: string; requestId?: string} | undefined;
      if (!record || record.requestId !== 'initial-grant-1' || (record.status !== 'pending' && record.status !== 'granted')) return {ok: false, reason: 'storage'};
      if (record.status === 'granted') return {ok: true, status: 'granted'};
      const admin = this.account.extras?.admin;
      if (!validAdminData(admin)) return {ok: false, reason: 'storage'};
      const adminData = admin as Record<string, unknown>;
      const setup = adminData.reserveSetup as import('./admin-contracts').ReserveSetup | undefined;
      const mintRecords = mintRecordsForAccount(adminData.mintRecords, this.account);
      if (!mintRecords) return {ok: false, reason: 'storage'};
      if (!setup) return mintRecords.some((item) => item.event.action === 'reserve-setup') ? {ok: false, reason: 'storage'} : {ok: true, status: 'pending'};
      if (!mintRecords.some((item) => item.command.requestId === setup.requestId && item.event.action === 'reserve-setup' && item.command.amountMinor === setup.initialReserveMinor && item.result.status === 'confirmed')) return {ok: false, reason: 'storage'};
      const setting = this.snapshot.admin.initialBalance;
      const system = getWalletView(this.account, 'system')?.balanceMinor;
      if (!setting || system === undefined) return {ok: false, reason: 'storage'};
      if (system < setting.amountMinor) return {ok: true, status: 'pending'};
      const prepared = prepareWalletOperation(this.account, {requestId: record.requestId, kind: 'adjustment', initiatorId: 'system', sourceWalletId: 'system', destinationWalletId: USER_WALLET_ID, amountMinor: setting.amountMinor, feeMinor: 0}, this.options.now());
      if (!prepared.ok) return {ok: false, reason: 'storage'};
      const next = {...prepared.account, extras: {...prepared.account.extras, initialGrant: {status: 'granted' as const, requestId: record.requestId, amountMinor: setting.amountMinor}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, status: 'granted'};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly saveBotVote = async (symbol: Symbol, vote: number): Promise<{ok: true} | {ok: false; reason: 'invalid' | 'storage'}> => {
    const run = (): {ok: true} | {ok: false; reason: 'invalid' | 'storage'} => {
      if (!Number.isInteger(vote) || vote < 1 || vote > 5 || !this.snapshot.quotes.some((quote) => quote.symbol === symbol)) return {ok: false, reason: 'invalid'};
      if (!this.options.storage) return {ok: false, reason: 'storage'};
      if (this.options.scenario === 'vote-save-error' && !this.voteSaveFailed) { this.voteSaveFailed = true; return {ok: false, reason: 'storage'}; }
      this.applyAccount(readAccount(this.options.storage));
      const raw = this.account.extras?.votes;
      if (raw !== undefined && !validVoteRecords(raw)) return {ok: false, reason: 'storage'};
      const records = validVoteRecords(raw) ? raw : {};
      const now = this.options.now();
      const previous = currentVote(records[symbol] ?? initialVote(symbol, now), now);
      const nextUpdateAt = previous.ownVote !== previous.publishedOwnVote ? previous.nextUpdateAt : (Math.floor(now / VOTE_PERIOD_MS) + 1) * VOTE_PERIOD_MS;
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras,
        votes: {...records, [symbol]: {...previous, ownVote: vote, ownVotedAt: now, nextUpdateAt}}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, now));
      return {ok: true};
    };
    try {
      await this.options.waitForTrade?.();
      return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run();
    } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly getSnapshot = (): AppSnapshot => this.snapshot;

  private async apiTransaction(action: () => ApiAccessResult): Promise<ApiAccessResult> {
    const run = (): ApiAccessResult => { this.applyAccount(readAccount(this.options.storage)); return action(); };
    try {
      const exclusive = this.options.exclusive as ((callback: () => ApiAccessResult) => Promise<ApiAccessResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  }

  readonly saveApiAccess = (scopes: readonly ApiScope[], requestId: string): Promise<ApiAccessResult> =>
    this.updateApi('save', scopes, requestId);

  readonly revokeApiAccess = (requestId: string): Promise<ApiAccessResult> =>
    this.updateApi('revoke', undefined, requestId);

  readonly checkApiAccess = (requestId: string): Promise<ApiAccessResult> => this.apiTransaction(() => {
    const record = apiRecords(this.account).find((item) => item.requestId === requestId);
    return record ? {ok: true, access: record.access} : {ok: false, reason: 'invalid'};
  });

  private updateApi(action: 'save' | 'revoke', scopes: readonly ApiScope[] | undefined, requestId: string): Promise<ApiAccessResult> {
    return this.apiTransaction(() => {
      if (!requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || action === 'save' &&
        (!Array.isArray(scopes) || !validApi({connected: true, scopes}))) return {ok: false, reason: 'invalid'};
      const records = apiRecords(this.account);
      const prior = records.find((item) => item.requestId === requestId);
      if (prior) return prior.action === action && (action === 'revoke' || JSON.stringify(prior.access.scopes) === JSON.stringify(scopes))
        ? {ok: true, access: prior.access} : {ok: false, reason: 'invalid'};
      const access: ApiAccess = action === 'save' ? {connected: true, scopes: [...scopes!]} : {...this.snapshot.integrations.api, connected: false};
      const record: ApiRecord = {requestId, action, access};
      const integrations = {...integrationData(this.account), api: access, apiRecords: [...records, record]};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, integrations}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, access};
    });
  }

  private async mcpTransaction(action: () => McpAccessResult): Promise<McpAccessResult> {
    const run = (): McpAccessResult => { this.applyAccount(readAccount(this.options.storage)); return action(); };
    try {
      const exclusive = this.options.exclusive as ((callback: () => McpAccessResult) => Promise<McpAccessResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  }

  readonly saveMcpAccess = (scopes: readonly McpScope[], limitMinor: number, requestId: string): Promise<McpAccessResult> =>
    this.updateMcp('save', scopes, limitMinor, requestId);

  readonly revokeMcpAccess = (requestId: string): Promise<McpAccessResult> =>
    this.updateMcp('revoke', undefined, undefined, requestId);

  readonly checkMcpAccess = (requestId: string): Promise<McpAccessResult> => this.mcpTransaction(() => {
    const record = mcpRecords(this.account).find((item) => item.requestId === requestId);
    return record ? {ok: true, access: record.access} : {ok: false, reason: 'invalid'};
  });

  private updateMcp(action: 'save' | 'revoke', scopes: readonly McpScope[] | undefined, limitMinor: number | undefined, requestId: string): Promise<McpAccessResult> {
    return this.mcpTransaction(() => {
      if (!requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || action === 'save' &&
        (!Array.isArray(scopes) || !validMcp({connected: true, scopes, limitMinor}))) return {ok: false, reason: 'invalid'};
      const records = mcpRecords(this.account);
      const prior = records.find((item) => item.requestId === requestId);
      if (prior) return prior.action === action && (action === 'revoke' || prior.access.limitMinor === limitMinor &&
        JSON.stringify(prior.access.scopes) === JSON.stringify(scopes))
        ? {ok: true, access: prior.access} : {ok: false, reason: 'invalid'};
      const access: McpAccess = action === 'save' ? {connected: true, scopes: [...scopes!], limitMinor: limitMinor!} : {...this.snapshot.integrations.mcp, connected: false};
      const record: McpRecord = {requestId, action, access};
      const integrations = {...integrationData(this.account), mcp: access, mcpRecords: [...records, record]};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, integrations}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, access};
    });
  }

  private async feeTransaction(action: () => FeeSaveResult): Promise<FeeSaveResult> {
    const run = (): FeeSaveResult => { this.applyAccount(readAccount(this.options.storage)); return action(); };
    try {
      const exclusive = this.options.exclusive as ((callback: () => FeeSaveResult) => Promise<FeeSaveResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  }

  readonly saveFeeSettings = async (settings: FeeSettings, requestId: string): Promise<FeeSaveResult> => {
    const result = await this.feeTransaction(() => {
      if (!validFees(settings) || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH) return {ok: false, reason: 'invalid'};
      const previousSave = savedFeeSave(this.account);
      if (previousSave?.requestId === requestId) {
        if (Object.keys(settings).some((key) => settings[key as keyof FeeSettings] !== previousSave.settings[key as keyof FeeSettings])) return {ok: false, reason: 'invalid'};
        return previousSave.status === 'saved' ? {ok: true, settings: previousSave.settings} : {ok: false, reason: 'unknown'};
      }
      if (previousSave?.status === 'unknown') return {ok: false, reason: 'unknown'};
      if (this.options.scenario === 'fees-save-error' && !this.feeErrorOccurred) {
        this.feeErrorOccurred = true;
        return {ok: false, reason: 'storage'};
      }
      const save: FeeSave = {requestId, settings, previous: this.snapshot.fees,
        status: this.options.scenario === 'fees-save-unknown' || this.options.waitForTrade ? 'unknown' : 'saved'};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, fees: settings, feeSave: save}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return save.status === 'unknown' ? {ok: false, reason: 'unknown'} : {ok: true, settings};
    });
    if (!result.ok && result.reason !== 'unknown') return result;
    try { await this.options.waitForTrade?.(); } catch { return {ok: false, reason: 'unknown'}; }
    if (!result.ok && result.reason === 'unknown' && this.options.waitForTrade && this.options.scenario !== 'fees-save-unknown') {
      const checked = await this.checkFeeSettings(requestId);
      return !checked.ok && checked.reason === 'storage' ? {ok: false, reason: 'unknown'} : checked;
    }
    return result;
  };

  readonly checkFeeSettings = (requestId: string): Promise<FeeSaveResult> => this.feeTransaction(() => {
    const save = savedFeeSave(this.account);
    if (!save || save.requestId !== requestId) return {ok: false, reason: 'invalid'};
    if (save.status === 'saved') return {ok: true, settings: save.settings};
    const updated: FeeSave = {...save, status: 'saved'};
    const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, fees: save.settings, feeSave: updated}};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, this.options.now()));
    return {ok: true, settings: save.settings};
  });

  readonly saveListingDraft = async (applicationId: string | null, input: ListingDraftInput, requestId: string): Promise<ListingDraftResult> => {
    const run = (): ListingDraftResult => {
      if (!input || typeof input !== 'object' || !['username', 'name', 'description', 'category', 'links'].every((key) => typeof input[key as keyof ListingDraftInput] === 'string') ||
        typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH) return {ok: false, reason: 'invalid', errors: {}};
      if (input.contact !== undefined && typeof input.contact !== 'string') return {ok: false, reason: 'invalid', errors: {}};
      this.applyAccount(readAccount(this.options.storage));
      if (this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      if (this.account.extras?.listings && !this.account.extras.owner && !this.options.exclusive && !this.options.scenario && !this.options.migrationWithoutLock) return {ok: false, reason: 'storage'};
      const owner = ownerRegistry(this.account.extras?.owner, this.account.extras?.listings, this.snapshot.owner);
      const prior = owner.draftRequests?.find((item) => item.requestId === requestId);
      if (prior) return JSON.stringify(prior.input) === JSON.stringify(input) && prior.applicationId === applicationId
        ? {ok: true, application: prior.application} : {ok: false, reason: 'invalid', errors: {}};
      const resolved = resolveListingBot(input.username);
      const bot = resolved && owner.bots.find((item) => item.botId === resolved.botId);
      const existing = bot && owner.applications.find((item) => item.id === bot.applicationId);
      if (bot && existing && (!['draft', 'revision'].includes(existing.status) || bot.ownerId !== owner.ownerId)) return {ok: false, reason: 'duplicate', bot, telegramId: resolved!.telegramId};
      const selected = applicationId ? owner.applications.find((item) => item.id === applicationId) : existing;
      if (applicationId && (!selected || !['draft', 'revision'].includes(selected.status) || !owner.bots.some((item) => item.applicationId === applicationId && item.ownerId === owner.ownerId))) return {ok: false, reason: 'invalid', errors: {}};
      if (selected && bot && selected.id !== bot.applicationId) return {ok: false, reason: 'invalid', errors: {username: 'Этот бот уже добавлен'}};
      const id = selected?.id ?? `draft-${requestId}`;
      if (!selected && owner.applications.some((item) => item.id === id)) return {ok: false, reason: 'invalid', errors: {}};
      const selectedBot = selected && owner.bots.find((item) => item.applicationId === selected.id && item.ownerId === owner.ownerId);
      const previousIdentity = selected && resolveListingBot(selected.username);
      const sameIdentity = !selected || selected.username.trim().replace(/^@/, '').toLowerCase() === input.username.trim().replace(/^@/, '').toLowerCase() || Boolean(previousIdentity && resolved && previousIdentity.botId === resolved.botId);
      const {verification: _verification, ...withoutVerification} = selected ?? {};
      const application: ListingApplication = {...(sameIdentity ? selected : withoutVerification), ...(!sameIdentity ? {managementVerification: 'unverified' as const} : {}), id, name: input.name, username: input.username, status: selected?.status === 'revision' ? 'revision' : 'draft', revision: (selected?.revision ?? 0) + 1, draft: {...input}, draftRequestId: requestId};
      const previousBot = selectedBot ?? bot;
      const newBot = {...previousBot, botId: resolved?.botId ?? (sameIdentity ? previousBot?.botId : undefined) ?? `draft-bot-${id}`, ownerId: owner.ownerId, applicationId: id, name: input.name, username: input.username};
      const registry = {...owner, bots: previousBot ? owner.bots.map((item) => item.botId === previousBot.botId ? newBot : item) : [...owner.bots, newBot],
        applications: selected ? owner.applications.map((item) => item.id === id ? application : item) : [...owner.applications, application],
        draftRequests: [...(owner.draftRequests ?? []), {requestId, applicationId, input: {...input}, application}]};
      if (this.options.scenario === 'listing-draft-save-error' && !this.draftErrorOccurred) { this.draftErrorOccurred = true; return {ok: false, reason: 'storage'}; }
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, owner: registry}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, application};
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => ListingDraftResult) => Promise<ListingDraftResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly requestBotVerification = (applicationId: string, contact: string, requestId: string): Promise<VerificationResult> =>
    this.verificationTransaction(applicationId, requestId, contact);

  readonly checkBotVerification = (applicationId: string, requestId: string): Promise<VerificationResult> =>
    this.verificationTransaction(applicationId, requestId);

  private async verificationTransaction(applicationId: string, requestId: string, contact?: string): Promise<VerificationResult> {
    const run = (): VerificationResult => {
      if (typeof applicationId !== 'string' || !applicationId || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH ||
        contact !== undefined && (typeof contact !== 'string' || !contact.trim())) return {ok: false, reason: 'invalid'};
      this.applyAccount(readAccount(this.options.storage));
      if (this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      const owner = ownerRegistry(this.account.extras?.owner, this.account.extras?.listings, this.snapshot.owner);
      const application = owner.applications.find((item) => item.id === applicationId);
      if (!application || !['draft', 'revision'].includes(application.status) || !owner.bots.some((bot) => bot.applicationId === applicationId && bot.ownerId === owner.ownerId)) return {ok: false, reason: 'invalid'};
      const previous = application.verification;
      let verification: BotVerification;
      if (contact !== undefined) {
        if (previous?.status === 'pending' || previous?.status === 'verified') return {ok: true, verification: previous};
        verification = {requestId, requestedAt: this.options.now(), status: 'pending', contact: contact.trim()};
      } else {
        if (!previous || previous.requestId !== requestId) return {ok: false, reason: 'invalid'};
        if (previous.status !== 'pending') return {ok: true, verification: previous};
        verification = {...previous, status: 'verified', checkedAt: this.options.now(), moderator: 'Мария Иванова'};
      }
      const updated: ListingApplication = {...application, applicationNumber: application.applicationNumber ?? (application.id === 'study-bot' ? 'BX-L-204' : requestId), managementVerification: verification.status, verification};
      const registry = {...owner, applications: owner.applications.map((item) => item.id === applicationId ? updated : item)};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, owner: registry}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, verification};
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => VerificationResult) => Promise<VerificationResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  }

  readonly submitBotMetadata = async (botId: string, input: BotMetadataInput, expectedRevision: number, requestId: string): Promise<BotMetadataResult> => {
    const run = (): BotMetadataResult => {
      if (typeof botId !== 'string' || !botId || !input || typeof input !== 'object' ||
        !['username', 'name', 'description', 'category', 'links'].every((key) => typeof input[key as keyof BotMetadataInput] === 'string') ||
        Object.keys(validateListingDraft(input)).length || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH) return {ok: false, reason: 'invalid'};
      this.applyAccount(readAccount(this.options.storage));
      if (this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      const owner = ownerRegistry(this.account.extras?.owner, this.account.extras?.listings, this.snapshot.owner);
      const bot = this.snapshot.owner.bots.find((item) => item.botId === botId && item.ownerId === owner.ownerId);
      const application = owner.applications.find((item) => item.id === bot?.applicationId);
      if (!bot || !application || !['listed', 'suspended'].includes(application.status)) return {ok: false, reason: 'invalid'};
      const previous = bot.metadataReview;
      if (previous?.requestId === requestId) return previous.expectedRevision === expectedRevision && (Object.keys(input) as (keyof BotMetadataInput)[]).every((key) => input[key] === previous.input[key]) ? {ok: true, metadata: previous} : {ok: false, reason: 'invalid'};
      if (previous || (bot.metadataRevision ?? 0) !== expectedRevision) return {ok: false, reason: 'invalid'};
      const metadata = {status: 'pending' as const, input: {...input}, expectedRevision, revision: expectedRevision + 1, requestId, submittedAt: this.options.now()};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, owner: {...owner, bots: owner.bots.map((item) => item.botId === botId ? {...bot, metadataReview: metadata, metadataRevision: metadata.revision} : item)}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, metadata};
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => BotMetadataResult) => Promise<BotMetadataResult>) | undefined;
      return exclusive ? await exclusive(run) : run();
    } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly submitListing = async (applicationId: string, expectedRevision: number, requestId: string): Promise<ListingResult> => {
    const run = (): ListingResult => {
      if (typeof applicationId !== 'string' || !applicationId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH) return {ok: false, reason: 'invalid'};
      this.applyAccount(readAccount(this.options.storage));
      if (this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      const owner = ownerRegistry(this.account.extras?.owner, this.account.extras?.listings, this.snapshot.owner);
      const application = owner.applications.find((item) => item.id === applicationId);
      if (!application || !owner.bots.some((bot) => bot.applicationId === applicationId && bot.ownerId === owner.ownerId)) return {ok: false, reason: 'invalid'};
      if (application.submitRequestId === requestId) return application.submitExpectedRevision === expectedRevision ? {ok: true, application} : {ok: false, reason: 'invalid'};
      if (!['draft', 'revision'].includes(application.status) || (application.revision ?? 0) !== expectedRevision || application.managementVerification !== 'verified' || !application.draft || Object.keys(validateListingDraft(application.draft)).length) return {ok: false, reason: 'invalid'};
      const updated: ListingApplication = {...application, status: 'pending', revision: expectedRevision + 1, submitRequestId: requestId, submitExpectedRevision: expectedRevision, submittedAt: this.options.now()};
      const registry = {...owner, applications: owner.applications.map((item) => item.id === applicationId ? updated : item)};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, owner: registry}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, application: updated};
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => ListingResult) => Promise<ListingResult>) | undefined;
      const result = exclusive ? await exclusive(run) : run();
      if (result.ok) { try { await this.options.waitForTrade?.(); } catch { return {ok: false, reason: 'unknown'}; } }
      return result;
    } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly checkListingStatus = async (applicationId: string): Promise<import('./contracts').ListingStatusResult> => {
    try {
      this.applyAccount(readAccount(this.options.storage));
      if (this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      const owner = this.snapshot.owner;
      const application = owner.applications.find((item) => item.id === applicationId);
      return application && owner.bots.some((bot) => bot.applicationId === applicationId && bot.ownerId === owner.ownerId) ? {ok: true, application} : {ok: false, reason: 'invalid'};
    } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly getListingApplications = (): readonly ListingApplication[] => this.snapshot.listings;

  readonly returnListing = async (applicationId: string, reason: string, expectedRevision: number, requestId: string): Promise<ListingResult> => {
    const run = (): ListingResult => {
      this.applyAccount(readAccount(this.options.storage));
      const admin = this.snapshot.admin;
      const rawContext = this.account.extras?.admin;
      if (!validAdminData(rawContext) || !rawContext.context.permissions.includes('listings')) return {ok: false, reason: 'denied'};
      if (typeof applicationId !== 'string' || !applicationId.trim() || typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1)) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready' || this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) return prior.action === 'listing-return' && prior.subject === applicationId && prior.reason === reason.trim() && prior.before.revision === expectedRevision && prior.resultListing ? {ok: true, application: prior.resultListing} : {ok: false, reason: 'conflict'};
      const owner = ownerRegistry(this.account.extras?.owner, this.account.extras?.listings, this.snapshot.owner);
      const application = owner.applications.find((item) => item.id === applicationId);
      if (!application || application.status !== 'pending' || (application.revision ?? 0) !== expectedRevision) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const now = this.options.now();
      const updated: ListingApplication = {...application, status: 'revision', revision: expectedRevision + 1, reason: reason.trim(), moderator: 'Мария Иванова', decisionAt: now};
      const event = {id: `BX-LR-${crypto.randomUUID()}`, requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: now, reason: reason.trim(), action: 'listing-return' as const, subject: applicationId, result: 'saved' as const, resultListing: updated, before: {status: application.status, revision: expectedRevision}, after: {status: updated.status, revision: expectedRevision + 1}};
      const audited = appendAuditEvent(admin, event);
      const rawAdmin = this.account.extras?.admin as Record<string, unknown> | undefined;
      const registry = {...owner, applications: owner.applications.map((item) => item.id === applicationId ? updated : item)};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, owner: registry, admin: {...rawAdmin, context: admin.context, auditEvents: audited.auditEvents}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, now));
      return {ok: true, application: updated};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly approveListing = (id: string, input: ListingInput, requestId: string, expectedRevision?: number): Promise<ListingResult> =>
    this.listingTransaction(id, requestId, expectedRevision, input);

  readonly rejectListing = (id: string, reason: string, requestId: string, expectedRevision?: number): Promise<ListingResult> =>
    this.listingTransaction(id, requestId, expectedRevision, undefined, reason);

  private async listingTransaction(id: string, requestId: string, expectedRevision?: number, input?: ListingInput, reason?: string): Promise<ListingResult> {
    const snapshotBefore = this.snapshot;
    const previousReceipt = snapshotBefore.admin.auditEvents.find((event) => event.requestId === requestId);
    const expected = expectedRevision ?? (typeof previousReceipt?.before.revision === 'number' ? previousReceipt.before.revision : snapshotBefore.listings.find((item) => item.id === id)?.revision ?? 0);
    const run = (): ListingResult => {
      this.applyAccount(readAccount(this.options.storage));
      const admin = this.snapshot.admin;
      const rawAdmin = this.account.extras?.admin;
      const context = validAdminData(rawAdmin) ? rawAdmin.context : undefined;
      if (!context?.permissions.includes('listings')) return {ok: false, reason: 'denied'};
      if (typeof id !== 'string' || !id.trim() || input && id !== 'study-bot' || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expected) || expected < 0 || !Number.isSafeInteger(expected + 1) ||
        input && (input.ticker !== undefined && input.ticker !== 'STUDY' || !Number.isSafeInteger(input.price) || input.price < 1 || !Number.isSafeInteger(input.quantity) || input.quantity < 1 || !Number.isSafeInteger(input.price * input.quantity)) ||
        !input && (typeof reason !== 'string' || !reason.trim())) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready' || this.snapshot.owner.status !== 'ready') return {ok: false, reason: 'storage'};
      const action = input ? 'listing-approve' as const : 'listing-reject' as const;
      const auditReason = input ? 'Одобрение листинга' : reason!.trim();
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) return prior.action === action && prior.subject === id && prior.before.revision === expected && prior.reason === auditReason && prior.after.price === (input?.price ?? 0) && prior.after.quantity === (input?.quantity ?? 0) && (!input || (prior.resultListing?.ticker ?? prior.resultListing?.input?.ticker ?? 'STUDY') === (input.ticker ?? 'STUDY')) && prior.resultListing ? {ok: true, application: prior.resultListing} : {ok: false, reason: 'conflict'};
      const owner = ownerRegistry(this.account.extras?.owner, this.account.extras?.listings, this.snapshot.owner);
      const application = owner.applications.find((item) => item.id === id);
      if (!application || application.status !== 'pending' || (application.revision ?? 0) !== expected) return {ok: false, reason: expectedRevision === undefined && application?.status !== 'pending' ? 'invalid' : 'conflict'};
      if (input && this.snapshot.quotes.some((quote) => quote.symbol === (input.ticker ?? 'STUDY'))) return {ok: false, reason: 'invalid'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const now = this.options.now();
      const updated: ListingApplication = input ? {...application, status: 'listed', revision: expected + 1, input: {...input, ticker: input.ticker ?? 'STUDY'}, ticker: input.ticker ?? 'STUDY', initialPriceMinor: input.price, issuedQuantity: input.quantity, requestId, listedAt: now, moderator: 'Мария Иванова', decisionAt: now} : {...application, status: 'rejected', revision: expected + 1, reason: auditReason, moderator: 'Мария Иванова', decisionAt: now, requestId};
      const event = {id: `BX-LD-${crypto.randomUUID()}`, requestId, actorId: context.actorId, actorName: 'Мария Иванова', time: now, reason: auditReason, action, subject: id, result: 'saved' as const, resultListing: updated, before: {status: application.status, revision: expected}, after: {status: updated.status, revision: expected + 1, price: input?.price ?? 0, quantity: input?.quantity ?? 0}};
      const audited = appendAuditEvent(admin, event);
      const registry = {...owner, applications: owner.applications.map((item) => item.id === id ? updated : item)};
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, owner: registry, admin: {...(rawAdmin as Record<string, unknown> | undefined), context, auditEvents: audited.auditEvents}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, now));
      return {ok: true, application: updated};
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => ListingResult) => Promise<ListingResult>) | undefined;
      const result = exclusive ? await exclusive(run) : this.options.requireFinancialLock ? {ok: false as const, reason: 'storage' as const} : run();
      if (result.ok) { try { await this.options.waitForTrade?.(); } catch { return {ok: false, reason: 'unknown'}; } }
      return result;
    } catch { return {ok: false, reason: 'storage'}; }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  start(): void {
    if (this.started) return;
    this.started = true;
    this.scheduleOwnerMigration();
    this.cancelStorage = this.options.onStart?.(() => this.refreshAccount());
    if (this.active) this.startTimer();
    if (this.snapshot.marketStatus === 'loading') this.finishLoading();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.ownerGeneration += 1;
    this.ownerMigration = undefined;
    this.cancelStorage?.();
    this.cancelStorage = undefined;
    this.cancelLoading?.();
    this.cancelLoading = undefined;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  reloadMarket(): void {
    this.voteReadRecovered = true;
    this.cancelLoading?.();
    this.publish({...this.snapshot, marketStatus: 'loading'});
    if (this.started) this.finishLoading();
  }

  private finishLoading(): void {
    this.cancelLoading?.();
    const complete = (): void => {
      this.cancelLoading = undefined;
      this.publish({...this.snapshot, marketStatus: 'ready'});
    };
    if (this.options.scheduleOnce) this.cancelLoading = this.options.scheduleOnce(complete, MARKET_LOADING_MS);
    else complete();
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.cancelTimer?.();
      this.cancelTimer = undefined;
    } else if (this.started) {
      this.startTimer();
    }
  }

  private startTimer(): void {
    if (!this.cancelTimer) {
      this.refreshAccount();
      this.cancelTimer = this.options.schedule(() => this.tick(), QUOTE_INTERVAL_MS);
    }
  }

  refreshAccount(): void {
    let account: Account | undefined;
    try {
      if (!this.options.storage) throw new Error('BOTX account storage is unavailable');
      account = readAccountForActivity(this.options.storage);
      if (this.activityReadFailed) {
        this.account = withDefaultTransferPermission(account ?? this.account, this.options.scenario);
        this.publish(withAccount(this.snapshot, this.account, this.options.now()));
      }
      this.activityReadFailed = false;
    } catch {
      if (!this.activityReadFailed) {
        this.activityReadFailed = true;
        this.publish(auditReadError(this.snapshot));
      }
    }
    this.applyAccount(account);
    this.scheduleOwnerMigration();
  }

  private scheduleOwnerMigration(): void {
    const generation = this.ownerGeneration;
    if (this.started && this.account.extras?.listings && !this.account.extras.owner) void this.migrateOwner().catch(() => {
      if (this.started && generation === this.ownerGeneration) this.publish({...this.snapshot, owner: {...this.snapshot.owner, status: 'error'}});
    });
  }

  private applyAccount(account: Account | undefined): void {
    const now = this.options.now();
    const current = this.account;
    if (account && account.revision > current.revision) this.account = withDefaultTransferPermission(account, this.options.scenario);
    if (current !== this.account || this.snapshot.bonusClaimed !== (this.account.claimedOn === localDay(now))) {
      this.publish(withAccount(this.snapshot, this.account, now));
    }
  }

  private adminIdentities(): readonly AdminIdentity[] {
    const snapshot = this.snapshot;
    const fixture = adminIdentityFixture;
    const result: AdminIdentity[] = [{kind: 'user', ...fixture.user, walletId: USER_WALLET_ID, status: 'active', availableMinor: snapshot.balance, blockedMinor: snapshot.transfer?.blockedMinor ?? 0}];
    for (const bot of snapshot.owner.bots) {
      const knownConnection = bot.botId === fixture.bot.id && bot.ownerId === fixture.owner.registryId;
      const budget = snapshot.reward.budgets[bot.botId];
      result.push({kind: 'bot', id: bot.botId, name: bot.name, username: bot.username,
        ...(knownConnection ? {telegramId: fixture.bot.telegramId, status: 'connected', blockedMinor: 0} : {}),
        ...(bot.ownerId === fixture.owner.registryId ? {ownerId: fixture.owner.id} : {}),
        ...(budget?.walletAvailableMinor !== undefined ? {availableMinor: budget.walletAvailableMinor} : bot.balanceMinor !== undefined ? {availableMinor: bot.balanceMinor} : {}),
        ...(bot.symbol ? {symbol: bot.symbol} : {})});
      if (knownConnection) result.push({kind: 'connection', id: bot.botId, name: bot.name, status: 'connected', transport: fixture.connection.transport, permissions: fixture.connection.permissions, ...(budget ? {dailyLimitMinor: budget.dailyLimitMinor, remainingLimitMinor: budget.remainingLimitMinor} : {})});
    }
    const ownerBot = snapshot.owner.bots.find((bot) => bot.botId === fixture.bot.id && bot.ownerId === fixture.owner.registryId) ?? snapshot.owner.bots.find((bot) => bot.ownerId === fixture.owner.registryId);
    if (ownerBot) result.push({kind: 'user', id: fixture.owner.id, name: fixture.owner.name, username: fixture.owner.username, walletId: fixture.owner.id, availableMinor: getWalletView(this.account, fixture.owner.id)?.balanceMinor ?? 0});
    if (ownerBot) result.push({kind: 'owner', id: fixture.owner.id, name: fixture.owner.name, username: fixture.owner.username, botId: ownerBot.botId});
    return result;
  }

  readonly getAdminIdentity = (kind: AdminIdentityKind, id: string): AdminIdentityResult => {
    if (!this.snapshot.admin.context.permissions.includes('users')) return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.resources.users === 'denied') return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.resources.users === 'error') return {ok: false, reason: 'error'};
    if (this.snapshot.admin.resources.users === 'loading') return {ok: false, reason: 'loading'};
    const identity = (this.snapshot.admin.resources.users === 'empty' ? [] : this.adminIdentities()).find((item) => item.kind === kind && item.id === id);
    return identity ? {ok: true, identity} : {ok: false, reason: 'not-found'};
  };

  readonly searchAdminIdentities = (query: string, kind: 'user' | 'bot'): AdminIdentitySearchResult => {
    if (!this.snapshot.admin.context.permissions.includes('users')) return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.resources.users === 'denied') return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.resources.users === 'error') return {ok: false, reason: 'error'};
    if (this.snapshot.admin.resources.users === 'loading') return {ok: false, reason: 'loading'};
    const normalized = query.trim().toLocaleLowerCase();
    return {ok: true, identities: (this.snapshot.admin.resources.users === 'empty' ? [] : this.adminIdentities()).filter((item) => item.kind === kind && [item.id, item.name, item.username ?? ''].some((value) => value.toLocaleLowerCase().includes(normalized)))};
  };

  private activityItem(operation: Operation, walletId: string): AdminActivityItem {
    const transfer = this.transferRecords().find((record) => record.command.requestId === operation.id);
    const reward = this.rewardRecords().find((record) => record.command.requestId === operation.id);
    const receipt = transfer && (transfer.result.status === 'confirmed' || transfer.result.status === 'unknown') ? transfer.result.receipt : undefined;
    const rewardReceipt = reward && (reward.result.status === 'confirmed' || reward.result.status === 'unknown') ? reward.result.receipt : undefined;
    const reason = reward?.command.reason ?? transfer?.command.message;
    const balanceAfterMinor = receipt && operation.sourceWalletId === walletId ? receipt.balanceAfterMinor : rewardReceipt && operation.destinationWalletId === walletId ? rewardReceipt.recipientBalanceAfterMinor : rewardReceipt && operation.sourceWalletId === walletId ? rewardReceipt.walletAfterMinor : undefined;
    const party = (id: string | undefined): {id: string; name: string; username?: string; kind?: 'user' | 'bot'} => {
      const key = id ?? '';
      const identity = this.adminIdentities().find((item) => (item.walletId ?? item.id) === key && (item.kind === 'user' || item.kind === 'bot'));
      const recipient = this.rewardRecipients().find((item) => item.id === key);
      const found = identity ?? recipient;
      return {id: key, name: found ? ('name' in found ? found.name : found.label) : key, ...(found?.username ? {username: found.username} : {}), ...(found?.kind === 'user' || found?.kind === 'bot' ? {kind: found.kind} : {})};
    };
    return {operation, initiator: party(operation.initiatorId), sender: party(operation.sourceWalletId), recipient: party(operation.destinationWalletId), displayAmountMinor: operation.sourceWalletId === walletId ? operation.debitMinor! : operation.amountMinor!, number: receipt?.number ?? rewardReceipt?.number ?? operation.id,
      ...(reason ? {reason} : {}), ...(balanceAfterMinor === undefined ? {} : {balanceAfterMinor})};
  }

  readonly getAdminMarketMetrics: AppDataSource['getAdminMarketMetrics'] = (symbol) => {
    if (this.activityReadFailed || this.ownerReadFailed) return {ok: false, reason: 'error'};
    if (!this.snapshot.admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
    const quote = this.snapshot.quotes.find((item) => item.symbol === symbol);
    if (!quote) return {ok: false, reason: 'not-found'};
    if (!quote.metrics || quote.metrics.dataStatus === 'error' || quote.execution?.reserveShares === undefined || !Number.isSafeInteger(quote.price * quote.metrics.issuedShares)) return {ok: false, reason: 'error'};
    const lastBuyAt = this.account.operations.filter((item) => item.symbol === symbol && item.kind === 'buy' && item.date <= this.options.now() && item.id !== this.account.extras?.unknownTradeId).reduce<number | undefined>((latest, item) => latest === undefined || item.date > latest ? item.date : latest, undefined);
    const priceFixture = symbol === 'QST'
      ? {priceMinor: 24_800, basePriceMinor: 14_000, holders: '0,5806', activity: '1,3846', crypto: '1,0000', accumulatedDemand: '0,0880', demand: '1,0440', strategy: 'V1', calculatedAt: '14:03', cryptoAt: '14:00', lastBuyAt: '14:02'} : undefined;
    return {ok: true, metrics: {...quote.metrics, symbol, name: quote.name, priceMinor: quote.price, reserveShares: quote.execution.reserveShares, capitalizationMinor: quote.price * quote.metrics.issuedShares, ...(lastBuyAt === undefined ? {} : {lastBuyAt}), ...(priceFixture ? {priceFixture} : {})}};
  };

  readonly getExternalQuoteSnapshot = (): import('./admin-contracts').ExternalQuoteResult => {
    if (!this.snapshot.admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
    const intervalStart = Math.floor(this.options.now() / EXTERNAL_QUOTE_INTERVAL_MS) * EXTERNAL_QUOTE_INTERVAL_MS;
    const status = this.options.scenario === 'admin-quotes-stale' ? 'stale' : this.options.scenario === 'admin-quotes-unavailable' ? 'unavailable' : 'fresh';
    const lastSuccessAt = status === 'unavailable' ? null : status === 'stale' ? this.lastStaleQuoteSuccessAt : intervalStart;
    return {ok: true, snapshot: {status, lastSuccessAt, lastAttemptAt: status === 'fresh' ? lastSuccessAt : intervalStart,
      nextAttemptAt: intervalStart + EXTERNAL_QUOTE_INTERVAL_MS, btcChangeBps: status === 'unavailable' ? null : 350,
      gramChangeBps: status === 'unavailable' ? null : -150, modifier: 1}};
  };

  readonly getEconomyView = (): EconomyResult => {
    if (this.activityReadFailed) return {ok: false, reason: 'error'};
    const admin = this.snapshot.admin;
    if (this.account.extras?.admin === undefined) return {ok: false, reason: 'denied'};
    if (!validAdminData(this.account.extras.admin)) return {ok: false, reason: 'error'};
    if (!admin.context.permissions.includes('economy') || admin.resources.economy === 'denied') return {ok: false, reason: 'denied'};
    if (admin.resources.economy === 'loading') return {ok: false, reason: 'loading'};
    if (admin.resources.economy === 'error') return {ok: false, reason: 'error'};
    const raw = this.account.extras?.admin as {economy?: unknown} | undefined;
    if (raw?.economy === undefined) return {ok: false, reason: 'empty'};
    const history = raw.economy as EconomyHistory;
    const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (!history || typeof history !== 'object' || ![history.asOf, history.buyMinor, history.sellMinor, history.tradeFeesMinor, history.transferVolumeMinor, history.transferFeesMinor].every(whole) || !Array.isArray(history.reserves) || !Number.isFinite(new Date(history.asOf).getTime())) return {ok: false, reason: 'error'};
    const wallets = this.account.extras?.wallets;
    const system = wallets && getWalletView(this.account, 'system')?.balanceMinor;
    if (!wallets || !whole(wallets.totalSupply) || !whole(system)) return {ok: false, reason: 'error'};
    const tradeTotalMinor = history.buyMinor + history.sellMinor;
    const feesTotalMinor = history.tradeFeesMinor + history.transferFeesMinor;
    if (!whole(tradeTotalMinor) || !whole(feesTotalMinor) || !history.reserves.every((reserve) => reserve && typeof reserve.symbol === 'string' && typeof reserve.name === 'string' && [reserve.shares, reserve.priceMinor, reserve.issuedShares, reserve.priceMinor * reserve.issuedShares].every(whole))) return {ok: false, reason: 'error'};
    const savedReserves = this.account.extras?.shareReserves;
    const pendingTrade = this.snapshot.unknownTrade;
    const shareReserves = history.reserves.map(({symbol, name, shares, priceMinor, issuedShares}) => {
      const stored = validShareReserves(savedReserves, this.account.holdings) ? savedReserves[symbol as Symbol] : undefined;
      const pendingDelta = pendingTrade && pendingTrade.symbol === symbol ? (pendingTrade.kind === 'buy' ? pendingTrade.quantity ?? 0 : -(pendingTrade.quantity ?? 0)) : 0;
      return {symbol, name, shares: stored ? stored.reserveShares + pendingDelta : shares, priceMinor, issuedShares: stored?.issuedShares ?? issuedShares};
    });
    const reserves = shareReserves.map((reserve) => ({...reserve, capitalizationMinor: reserve.priceMinor * reserve.issuedShares}));
    return {ok: true, view: {totalSupplyMinor: wallets.totalSupply - walletPending(wallets).filter((item) => item.command.kind === 'emission' && item.command.sourceWalletId === 'issuance').reduce((sum, item) => sum + item.command.amountMinor, 0), systemWalletMinor: system, turnover: {...history, reserves: shareReserves, tradeTotalMinor, feesTotalMinor}, reserves, transferFeeBps: this.snapshot.fees.transferBps}};
  };

  readonly selectAdminActivity = (subjectId: string, filters: AdminActivityFilters): AdminActivityResult => {
    if (this.activityReadFailed) return {ok: false, reason: 'error'};
    const identity = this.getAdminIdentity('user', subjectId);
    const subject = identity.ok ? identity : this.getAdminIdentity('bot', subjectId);
    if (!subject.ok) return subject;
    const walletId = subject.identity.walletId ?? subject.identity.id;
    const operations = this.snapshot.operations.filter((operation) => (operation.kind === 'transfer' || operation.kind === 'reward') && operation.amountMinor !== undefined && operation.debitMinor !== undefined && (operation.sourceWalletId === walletId || operation.destinationWalletId === walletId));
    const issuedTodayMinor = operations.filter((operation) => operation.kind === 'reward' && operation.sourceWalletId === walletId && rewardDayKey(operation.date) === rewardDayKey(this.snapshot.now)).reduce((sum, operation) => sum + operation.amountMinor!, 0);
    if (!Number.isSafeInteger(issuedTodayMinor)) return {ok: false, reason: 'error'};
    try { return {ok: true, issuedTodayMinor, items: operations.filter((operation) => !filters.kind || operation.kind === filters.kind).map((operation) => this.activityItem(operation, walletId))}; } catch { return {ok: false, reason: 'error'}; }
  };

  readonly getMarketTradeHistory: AppDataSource['getMarketTradeHistory'] = (symbol) => {
    if (!this.snapshot.admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.auditStatus !== 'ready') return {ok: false, reason: 'error'};
    return this.getOwnTradeHistory(symbol);
  };

  readonly getOwnTradeHistory: AppDataSource['getOwnTradeHistory'] = (symbol) => {
    if (this.activityReadFailed) return {ok: false, reason: 'error'};
    if (!this.snapshot.quotes.some((quote) => quote.symbol === symbol)) return {ok: false, reason: 'not-found'};
    return {ok: true, operations: this.snapshot.operations.filter((item) => item.symbol === symbol && (item.kind === 'buy' || item.kind === 'sell'))};
  };

  readonly getOwnerBotHistory: AppDataSource['getOwnerBotHistory'] = (botId) => {
    if (this.snapshot.owner.status === 'denied') return {ok: false, reason: 'denied'};
    if (this.activityReadFailed || this.ownerReadFailed || this.snapshot.owner.status === 'error' || this.snapshot.owner.status === 'loading') return {ok: false, reason: 'error'};
    const bot = this.snapshot.owner.bots.find((item) => item.botId === botId && item.ownerId === this.snapshot.owner.ownerId);
    if (!bot) return {ok: false, reason: 'not-found'};
    return {ok: true, operations: this.snapshot.operations.filter((item) => item.sourceWalletId === bot.botId || item.destinationWalletId === bot.botId)};
  };

  readonly getAdminActivityOperation = (operationId: string): AdminActivityDetailResult => {
    if (this.activityReadFailed) return {ok: false, reason: 'error'};
    if (!this.snapshot.admin.context.permissions.includes('users') || this.snapshot.admin.resources.users === 'denied') return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.resources.users === 'error') return {ok: false, reason: 'error'};
    if (this.snapshot.admin.resources.users === 'loading') return {ok: false, reason: 'loading'};
    const operation = this.snapshot.operations.find((item) => item.id === operationId && (item.kind === 'transfer' || item.kind === 'reward') && item.amountMinor !== undefined && item.debitMinor !== undefined);
    if (!operation) return {ok: false, reason: 'not-found'};
    try { return {ok: true, item: this.activityItem(operation, operation.sourceWalletId!)}; } catch { return {ok: false, reason: 'error'}; }
  };

  readonly revokeTransferPermission = async (permissionId: string, reason: string, expectedRevision: number, requestId: string): Promise<AdminPermissionResult> => {
    const run = (): AdminPermissionResult => {
      this.applyAccount(readAccount(this.options.storage));
      const admin = this.snapshot.admin;
      if (!admin.context.permissions.includes('users')) return {ok: false, reason: 'denied'};
      if (typeof permissionId !== 'string' || !permissionId.trim() || typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1)) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready') return {ok: false, reason: 'storage'};
      const wallets = this.account.extras?.wallets;
      const previous = wallets?.permissions?.find((item) => item.id === permissionId);
      const prior = admin.auditEvents.find((item) => item.requestId === requestId);
      if (prior) {
        if (prior.action !== 'permission-revoke' || prior.subject !== permissionId || prior.reason !== reason.trim() || prior.before.revision !== expectedRevision) return {ok: false, reason: 'conflict'};
        const recorded = prior.resultPermission ?? (previous?.revision === expectedRevision + 1 ? previous : undefined);
        return recorded ? {ok: true, permission: recorded, event: prior} : {ok: false, reason: 'conflict'};
      }
      if (!wallets || !previous || previous.status !== 'active' || previous.revision !== expectedRevision) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const permission = {...previous, status: 'revoked' as const, revision: expectedRevision + 1};
      const used = new Set(admin.auditEvents.map((item) => item.id));
      let number = 214;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event = {id: `BX-A-${number}`, requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: reason.trim(), action: 'permission-revoke' as const, subject: permissionId, result: 'saved' as const, resultPermission: permission, before: {status: previous.status, revision: previous.revision}, after: {status: permission.status, revision: permission.revision}};
      const updated = appendAuditEvent(admin, event);
      const raw = this.account.extras?.admin as Record<string, unknown> | undefined;
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, context: admin.context, auditEvents: updated.auditEvents}, wallets: {...wallets, permissions: wallets.permissions!.map((item) => item.id === permissionId ? permission : item)}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, permission, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly setMarketStatus = async (symbol: Symbol, nextStatus: 'active' | 'paused', reason: string, expectedRevision: number, requestId: string): Promise<AdminMarketResult> => {
    const run = (): AdminMarketResult => {
      this.applyAccount(readAccount(this.options.storage));
      const admin = this.snapshot.admin;
      if (!admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
      if (!reason.trim() || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1) || !['active', 'paused'].includes(nextStatus)) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready') return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) {
        const market = admin.markets.find((entry) => entry.symbol === symbol);
        if (prior.action === 'market-status' && prior.subject === symbol && prior.after.status === nextStatus && prior.reason === reason.trim() && prior.before.revision === expectedRevision && market) {
          const recorded = prior.resultMarket ?? (market.revision === expectedRevision + 1 ? market : undefined);
          return recorded ? {ok: true, market: recorded, event: prior} : {ok: false, reason: 'conflict'};
        }
        return {ok: false, reason: 'conflict'};
      }
      const previous = admin.markets.find((item) => item.symbol === symbol);
      if (!previous || previous.revision !== expectedRevision || (previous.status !== 'active' && previous.status !== 'paused') || previous.status === nextStatus) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const market: AdminMarket = {...previous, status: nextStatus, reason: reason.trim(), revision: expectedRevision + 1};
      const used = new Set(admin.auditEvents.map((item) => item.id));
      let number = nextStatus === 'paused' ? 210 : 213;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event = {id: `BX-A-${number}`, requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: market.reason, action: 'market-status' as const, subject: symbol, result: 'saved' as const, resultMarket: market, before: {status: previous.status, revision: previous.revision}, after: {status: market.status, revision: market.revision}};
      const updated = appendAuditEvent(admin, event);
      const raw = this.account.extras?.admin as Record<string, unknown> | undefined;
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, context: admin.context, auditEvents: updated.auditEvents, markets: [...admin.markets.filter((item) => item.symbol !== symbol), market]}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, market, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly getAdminVotes: AppDataSource['getAdminVotes'] = (symbol) => {
    if (!this.snapshot.admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
    if (this.snapshot.admin.auditStatus !== 'ready' || this.activityReadFailed) return {ok: false, reason: 'storage'};
    if (!this.snapshot.quotes.some((quote) => quote.symbol === symbol)) return {ok: false, reason: 'not-found'};
    const seed: readonly import('./admin-contracts').AdminVoteView[] = symbol === 'QST' && this.options.scenario !== 'admin-votes-empty' ? [
      {id: 'player-1', symbol, name: '@alex', value: 5, account: 'active', status: 'active', revision: 0, time: Date.UTC(2026, 11, 9, 13, 45)},
      {id: 'player-2', symbol, name: '@anna', value: 4, account: 'active', status: 'active', revision: 0, time: Date.UTC(2026, 11, 9, 12, 20)},
      {id: 'deleted-1', symbol, name: 'Удалённый аккаунт', value: 5, account: 'deleted', status: 'active', revision: 0, time: Date.UTC(2026, 11, 8, 16)},
      {id: 'bot-1', symbol, name: 'Бот', value: 5, account: 'bot', status: 'active', revision: 0, time: Date.UTC(2026, 11, 8, 12, 10)},
    ] : [];
    const records = this.account.extras?.votes;
    const own = validVoteRecords(records) ? records[symbol] : undefined;
    const ownVotes: readonly import('./admin-contracts').AdminVoteView[] = own?.ownVote == null ? [] : [{id: 'current-player', symbol, name: '@seraf', value: own.ownVote, account: 'active', status: 'active', revision: 0, ...(own.ownVotedAt === undefined ? {} : {time: own.ownVotedAt})}];
    return {ok: true, votes: [...ownVotes, ...seed].map((vote) => this.snapshot.admin.auditEvents.some((event) => event.action === 'vote-exclude' && event.subject === symbol && event.before.voteId === vote.id) ? {...vote, status: 'excluded', revision: 1} : vote)};
  };

  readonly excludeVote: AppDataSource['excludeVote'] = async (command) => {
    const run = (): import('./admin-contracts').ModerateVoteResult => {
      if (!this.options.storage) return {ok: false, reason: 'storage'};
      this.applyAccount(readAccountForActivity(this.options.storage));
      const admin = this.snapshot.admin;
      if (!admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
      if (!command.reason.trim() || !command.requestId.trim() || command.requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready' || this.activityReadFailed || this.options.scenario === 'admin-vote-error') return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === command.requestId);
      if (prior) return prior.action === 'vote-exclude' && prior.subject === command.symbol && prior.before.voteId === command.voteId && prior.before.revision === command.expectedRevision && prior.reason === command.reason.trim() ? {ok: true, event: prior} : {ok: false, reason: 'conflict'};
      const result = this.getAdminVotes(command.symbol);
      if (!result.ok) return result;
      const vote = result.votes.find((item) => item.id === command.voteId);
      if (!vote) return {ok: false, reason: 'not-found'};
      if (vote.account === 'active') return {ok: false, reason: 'invalid'};
      if (vote.revision !== command.expectedRevision || vote.status !== 'active') return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const now = this.options.now();
      const applyAt = (Math.floor(now / VOTE_PERIOD_MS) + 1) * VOTE_PERIOD_MS;
      const used = new Set(admin.auditEvents.map((item) => item.id));
      let number = 214;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event: AuditEvent = {id: `BX-A-${number}`, requestId: command.requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: now, reason: command.reason.trim(), action: 'vote-exclude', subject: command.symbol, result: 'saved', before: {voteId: vote.id, value: vote.value, revision: vote.revision}, after: {status: 'excluded', applyAt}};
      const updated = appendAuditEvent(admin, event);
      const raw = this.account.extras?.admin as Record<string, unknown> | undefined;
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, context: admin.context, auditEvents: updated.auditEvents}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, now));
      return {ok: true, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly getPendingDelist: AppDataSource['getPendingDelist'] = (symbol) => {
    if (!this.snapshot.admin.context.permissions.includes('economy') || this.snapshot.admin.auditStatus !== 'ready') return undefined;
    const raw = this.account.extras?.admin as {pendingDelist?: {requestId: string; symbol: string}} | undefined;
    return raw?.pendingDelist?.symbol === symbol ? raw.pendingDelist.requestId : undefined;
  };

  readonly checkDelist: AppDataSource['checkDelist'] = async (requestId) => {
    const run = (): import('./admin-contracts').DelistResult => {
      if (!this.options.storage) return {status: 'rejected', reason: 'storage'};
      this.applyAccount(readAccountForActivity(this.options.storage));
      if (!this.snapshot.admin.context.permissions.includes('economy')) return {status: 'rejected', reason: 'denied'};
      if (this.snapshot.admin.auditStatus !== 'ready' || this.activityReadFailed) return {status: 'rejected', reason: 'storage'};
      const event = this.snapshot.admin.auditEvents.find((item) => item.requestId === requestId && ['market-delist-start', 'market-delist-finalize', 'market-delist-resume'].includes(item.action));
      if (!event?.resultMarket) return {status: 'rejected', reason: 'not-found'};
      const raw = this.account.extras?.admin as Record<string, unknown> | undefined;
      const pending = raw?.pendingDelist as {requestId?: string; symbol?: string} | undefined;
      if (pending?.requestId === requestId) {
        if (pending.symbol !== event.subject || !Number.isSafeInteger(this.account.revision + 1)) return {status: 'rejected', reason: 'storage'};
        const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, pendingDelist: undefined}}};
        writeAccount(this.options.storage, next);
        this.account = next;
        this.publish(withAccount(this.snapshot, next, this.options.now()));
      }
      return {status: 'confirmed', market: event.resultMarket, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {status: 'rejected', reason: 'storage'} : run(); }
    catch { return {status: 'rejected', reason: 'storage'}; }
  };

  readonly delistMarket: AppDataSource['delistMarket'] = async (command) => {
    const run = (): import('./admin-contracts').DelistResult => {
      if (!this.options.storage) return {status: 'rejected', reason: 'storage'};
      this.applyAccount(readAccountForActivity(this.options.storage));
      const admin = this.snapshot.admin;
      if (!admin.context.permissions.includes('economy')) return {status: 'rejected', reason: 'denied'};
      if (!command.reason.trim() || !command.requestId.trim() || command.requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0 || !Number.isSafeInteger(command.expectedRevision + 1) || !['start', 'finalize', 'resume'].includes(command.action)) return {status: 'rejected', reason: 'invalid'};
      if (admin.auditStatus !== 'ready' || this.activityReadFailed || this.ownerReadFailed) return {status: 'rejected', reason: 'storage'};
      const action = command.action === 'start' ? 'market-delist-start' : command.action === 'finalize' ? 'market-delist-finalize' : 'market-delist-resume';
      const prior = admin.auditEvents.find((event) => event.requestId === command.requestId);
      if (prior) {
        if (prior.action !== action || prior.subject !== command.symbol || prior.reason !== command.reason.trim() || prior.before.revision !== command.expectedRevision || !prior.resultMarket) return {status: 'rejected', reason: 'conflict'};
        const pending = (this.account.extras?.admin as {pendingDelist?: {requestId: string; symbol: string}} | undefined)?.pendingDelist;
        if (pending?.requestId === command.requestId) return pending.symbol === command.symbol ? {status: 'unknown', market: prior.resultMarket, event: prior} : {status: 'rejected', reason: 'storage'};
        return {status: 'confirmed', market: prior.resultMarket, event: prior};
      }
      if ((this.account.extras?.admin as {pendingDelist?: unknown} | undefined)?.pendingDelist) return {status: 'rejected', reason: 'conflict'};
      const previous = admin.markets.find((market) => market.symbol === command.symbol);
      if (!previous) return {status: 'rejected', reason: 'not-found'};
      if (previous.revision !== command.expectedRevision || (command.action === 'start' ? previous.status !== 'active' : previous.status !== 'sell-only')) return {status: 'rejected', reason: 'conflict'};
      if (command.action === 'finalize') {
        const metrics = this.getAdminMarketMetrics(command.symbol);
        if (!metrics.ok || this.snapshot.unknownTrade?.symbol === command.symbol) return {status: 'rejected', reason: 'storage'};
        if (metrics.metrics.heldShares > 0) return {status: 'rejected', reason: 'holders'};
      }
      if (this.options.scenario === 'admin-delist-error' || !Number.isSafeInteger(this.account.revision + 1)) return {status: 'rejected', reason: 'storage'};
      const market: AdminMarket = {...previous, status: command.action === 'start' ? 'sell-only' : command.action === 'finalize' ? 'delisted' : 'active', reason: command.reason.trim(), revision: previous.revision + 1};
      const used = new Set(admin.auditEvents.map((item) => item.id));
      let number = 214;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event: AuditEvent = {id: `BX-A-${number}`, requestId: command.requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: market.reason, action, subject: command.symbol, result: 'saved', resultMarket: market, before: {status: previous.status, revision: previous.revision}, after: {status: market.status, revision: market.revision}};
      const updated = appendAuditEvent(admin, event);
      const raw = this.account.extras?.admin as Record<string, unknown> | undefined;
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, context: admin.context, auditEvents: updated.auditEvents, markets: [...admin.markets.filter((item) => item.symbol !== command.symbol), market], ...(this.options.scenario === 'admin-delist-unknown' ? {pendingDelist: {requestId: command.requestId, symbol: command.symbol}} : {})}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {status: this.options.scenario === 'admin-delist-unknown' ? 'unknown' : 'confirmed', market, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {status: 'rejected', reason: 'storage'} : run(); }
    catch { return {status: 'rejected', reason: 'storage'}; }
  };

  private mintTransaction(action: () => AdminFinancialResult, requestId: string): Promise<AdminFinancialResult> {
    if (this.activityReadFailed) return Promise.resolve({status: 'rejected', requestId, reason: 'storage'});
    const rejected = (): AdminFinancialResult => ({status: 'rejected', requestId, reason: 'storage'});
    const run = (): AdminFinancialResult => {
      try {
        if (!this.options.storage) throw new Error('BOTX account storage is unavailable');
        this.applyAccount(readAccountForActivity(this.options.storage));
      } catch {
        this.activityReadFailed = true;
        this.publish(auditReadError(this.snapshot));
        return rejected();
      }
      return action();
    };
    try { return this.options.exclusive ? this.options.exclusive(run).catch(rejected) : Promise.resolve(this.options.requireFinancialLock ? rejected() : run()); }
    catch { return Promise.resolve(rejected()); }
  }

  readonly getReserveSetup = (): import('./admin-contracts').ReserveSetupReadResult => {
    if (this.activityReadFailed) return {ok: false, reason: 'storage'};
    const raw = this.account.extras?.admin;
    if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
    const setup = (raw as Record<string, unknown>).reserveSetup as import('./admin-contracts').ReserveSetup | undefined;
    const records = mintRecordsForAccount((raw as Record<string, unknown>).mintRecords, this.account);
    if (!records) return {ok: false, reason: 'storage'};
    if (!setup) {
      if (records.some((item) => item.event.action === 'reserve-setup')) return {ok: false, reason: 'storage'};
      const balance = getWalletView(this.account, 'system')?.balanceMinor;
      return balance === 0 && (raw as Record<string, unknown>).reserveState === 'unconfigured' ? {ok: true, setup: null} : {ok: false, reason: 'unknown'};
    }
    const record = records?.find((item) => item.command.requestId === setup.requestId && item.event.action === 'reserve-setup' && item.command.amountMinor === setup.initialReserveMinor);
    return record ? {ok: true, setup} : {ok: false, reason: 'storage'};
  };

  readonly getAdminFinancialOperation = (requestId: string): AdminFinancialResult => {
    if (this.activityReadFailed) return {status: 'rejected', requestId, reason: 'storage'};
    const raw = this.account.extras?.admin;
    if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return {status: 'rejected', requestId, reason: 'denied'};
    const records = mintRecordsForAccount((raw as Record<string, unknown>).mintRecords, this.account);
    if (!records) return {status: 'rejected', requestId, reason: 'storage'};
    const adjustments = adjustmentRecordsForAccount((raw as Record<string, unknown>).adjustmentRecords, this.account);
    if (!adjustments) return {status: 'rejected', requestId, reason: 'storage'};
    const record = records.find((entry) => entry.command.requestId === requestId) ?? adjustments.find((entry) => entry.command.requestId === requestId);
    return record?.result ?? {status: 'rejected', requestId, reason: 'not-found'};
  };

  readonly mintBc = (command: AdminMintCommand): Promise<AdminFinancialResult> => this.createMint(command, false);
  readonly setupReserve = (command: AdminMintCommand): Promise<AdminFinancialResult> => this.createMint(command, true);

  private createMint(command: AdminMintCommand, setup: boolean): Promise<AdminFinancialResult> {
    return this.mintTransaction(() => {
    const reject = (reason: 'invalid' | 'denied' | 'conflict' | 'storage' | 'rejected'): AdminFinancialResult => ({status: 'rejected', requestId: command.requestId, reason});
    const raw = this.account.extras?.admin;
    if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return reject('denied');
    if (!Number.isSafeInteger(command.amountMinor) || command.amountMinor <= 0 || typeof command.reason !== 'string' || !command.reason.trim() || typeof command.requestId !== 'string' || !command.requestId.trim() || command.requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0) return reject('invalid');
    if (this.snapshot.admin.auditStatus !== 'ready') return reject('storage');
    const records = mintRecordsForAccount((raw as Record<string, unknown>).mintRecords, this.account);
    if (!records) return reject('storage');
    if (setup && !this.getReserveSetup().ok) return reject('storage');
    const prior = records.find((entry) => entry.command.requestId === command.requestId);
    if (prior && (prior.event.action === 'reserve-setup') !== setup) return reject('conflict');
    if (prior) return prior.command.amountMinor === command.amountMinor && prior.command.reason === command.reason.trim() && prior.command.expectedRevision === command.expectedRevision ? prior.result : reject('conflict');
    if (setup && (raw as Record<string, unknown>).reserveSetup !== undefined) return reject('conflict');
    if (this.snapshot.admin.auditEvents.some((event) => event.requestId === command.requestId) || this.account.operations.some((operation) => operation.id === command.requestId)) return reject('conflict');
    const blocker = getWalletBlocker(this.account, 'system');
    if (blocker) return {status: 'blocked', requestId: command.requestId, blocker};
    if (command.expectedRevision !== this.account.revision) return reject('conflict');
    if (this.options.scenario === 'admin-mint-rejected' || setup && this.options.scenario === 'admin-reserve-error') return reject('rejected');
    const wallets = this.account.extras?.wallets;
    const walletBeforeMinor = getWalletView(this.account, 'system')?.balanceMinor;
    const supplyBeforeMinor = wallets?.totalSupply;
    if (walletBeforeMinor === undefined || supplyBeforeMinor === undefined || supplyBeforeMinor === null) return reject('invalid');
    const now = this.options.now();
    const prepared = prepareWalletOperation(this.account, {requestId: command.requestId, kind: 'emission', initiatorId: raw.context.actorId, sourceWalletId: 'issuance', destinationWalletId: 'system', amountMinor: command.amountMinor, feeMinor: 0}, now, (this.options.scenario === 'admin-mint-unknown' || setup && this.options.scenario === 'admin-reserve-unknown'));
    if (!prepared.ok) return prepared.reason === 'blocked' ? {status: 'blocked', requestId: command.requestId, blocker: prepared.blocker} : reject(prepared.reason === 'storage' ? 'storage' : 'invalid');
    const used = new Set(this.snapshot.admin.auditEvents.map((event) => event.id));
    let number = 501;
    while (used.has(`BX-E-${number}`)) number += 1;
    const input = {...command, reason: command.reason.trim()};
    const receipt: AdminMintReceipt = {requestId: command.requestId, number: `BX-E-${number}`, input, createdAt: now, walletBeforeMinor, walletAfterMinor: walletBeforeMinor + command.amountMinor, supplyBeforeMinor, supplyAfterMinor: supplyBeforeMinor + command.amountMinor};
    const result: AdminFinancialResult = {status: (this.options.scenario === 'admin-mint-unknown' || setup && this.options.scenario === 'admin-reserve-unknown') ? 'unknown' : 'confirmed', receipt};
    const event = {id: receipt.number, requestId: command.requestId, actorId: raw.context.actorId, actorName: 'Мария Иванова', time: now, reason: input.reason, action: setup ? 'reserve-setup' as const : 'emission' as const, subject: 'Системный кошелёк', result: 'completed' as const, before: {walletBalanceMinor: walletBeforeMinor, totalSupplyMinor: supplyBeforeMinor, revision: command.expectedRevision}, after: {amountMinor: command.amountMinor, walletBalanceMinor: receipt.walletAfterMinor, totalSupplyMinor: receipt.supplyAfterMinor}};
    const auditEvents = result.status === 'confirmed' ? appendAuditEvent(this.snapshot.admin, event).auditEvents : this.snapshot.admin.auditEvents;
    const next = {...prepared.account, extras: {...prepared.account.extras, admin: {...raw, auditEvents, mintRecords: [...(records ?? []), {command: input, result, event}], ...(setup ? {reserveState: undefined, reserveSetup: {initialReserveMinor: command.amountMinor, requestId: command.requestId}} : {})}}};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, now));
    return result;
    }, command.requestId);
  }

  readonly adjustUserBalance = (command: AdminAdjustmentCommand): Promise<AdminFinancialResult> => this.mintTransaction(() => {
    const reject = (reason: 'invalid' | 'denied' | 'conflict' | 'storage'): AdminFinancialResult => ({status: 'rejected', requestId: command.requestId, reason});
    const raw = this.account.extras?.admin;
    if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return reject('denied');
    const recipient = this.adminIdentities().find((item) => item.kind === 'user' && item.id === command.recipientId);
    const destinationWalletId = typeof command.recipientId === 'string' ? adminUserWalletId(command.recipientId) : undefined;
    if (!recipient || !destinationWalletId || recipient.walletId !== destinationWalletId || !Number.isSafeInteger(command.amountMinor) || command.amountMinor <= 0 || typeof command.reason !== 'string' || !command.reason.trim() || typeof command.requestId !== 'string' || !command.requestId.trim() || command.requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0) return reject('invalid');
    if (this.snapshot.admin.auditStatus !== 'ready') return reject('storage');
    const records = adjustmentRecordsForAccount((raw as Record<string, unknown>).adjustmentRecords, this.account);
    const mintRecords = mintRecordsForAccount((raw as Record<string, unknown>).mintRecords, this.account);
    if (!records || !mintRecords) return reject('storage');
    const prior = records.find((entry) => entry.command.requestId === command.requestId);
    if (prior) return prior.command.recipientId === command.recipientId && prior.command.amountMinor === command.amountMinor && prior.command.reason === command.reason.trim() && prior.command.expectedRevision === command.expectedRevision ? prior.result : reject('conflict');
    if (this.snapshot.admin.auditEvents.some((event) => event.requestId === command.requestId) || this.account.operations.some((operation) => operation.id === command.requestId)) return reject('conflict');
    const blocker = getWalletBlocker(this.account, 'system') ?? getWalletBlocker(this.account, destinationWalletId);
    if (blocker) return {status: 'blocked', requestId: command.requestId, blocker};
    if (destinationWalletId === USER_WALLET_ID) {
      const unknownTradeId = this.account.extras?.unknownTradeId;
      if (typeof unknownTradeId === 'string') return {status: 'blocked', requestId: command.requestId, blocker: {kind: 'trade', id: unknownTradeId}};
      const payment = savedPayment(this.account);
      if (payment?.status === 'unknown' && payment.requestId) return {status: 'blocked', requestId: command.requestId, blocker: {kind: 'payment', id: payment.requestId}};
    }
    const walletBeforeMinor = getWalletView(this.account, 'system')?.balanceMinor;
    const recipientBeforeMinor = getWalletView(this.account, destinationWalletId)?.balanceMinor ?? (destinationWalletId === USER_WALLET_ID ? undefined : 0);
    const supplyBeforeMinor = this.account.extras?.wallets?.totalSupply;
    if (walletBeforeMinor === undefined || recipientBeforeMinor === undefined || supplyBeforeMinor === undefined || supplyBeforeMinor === null) return reject('invalid');
    if (command.amountMinor > walletBeforeMinor) return {status: 'rejected', requestId: command.requestId, reason: 'funds', shortageMinor: command.amountMinor - walletBeforeMinor};
    if (command.expectedRevision !== this.account.revision) return reject('conflict');
    const now = this.options.now();
    const wallets = this.account.extras?.wallets;
    const funded = wallets && destinationWalletId !== USER_WALLET_ID && wallets.balances[destinationWalletId] === undefined ? {...this.account, extras: {...this.account.extras, wallets: {...wallets, balances: {...wallets.balances, [destinationWalletId]: 0}}}} : this.account;
    const prepared = prepareWalletOperation(funded, {requestId: command.requestId, kind: 'adjustment', initiatorId: raw.context.actorId, sourceWalletId: 'system', destinationWalletId, amountMinor: command.amountMinor, feeMinor: 0}, now, this.options.scenario === 'admin-adjustment-unknown');
    if (!prepared.ok) return prepared.reason === 'blocked' ? {status: 'blocked', requestId: command.requestId, blocker: prepared.blocker} : reject(prepared.reason === 'storage' ? 'storage' : 'invalid');
    const used = new Set(this.snapshot.admin.auditEvents.map((event) => event.id));
    let number = 104;
    while (used.has(`BX-C-${number}`)) number += 1;
    const input = {...command, reason: command.reason.trim()};
    const receipt: AdminAdjustmentReceipt = {requestId: command.requestId, number: `BX-C-${number}`, input, createdAt: now, walletBeforeMinor, walletAfterMinor: walletBeforeMinor - command.amountMinor, recipientBeforeMinor, recipientAfterMinor: recipientBeforeMinor + command.amountMinor, supplyBeforeMinor, supplyAfterMinor: supplyBeforeMinor};
    const result: AdminAdjustmentRecord['result'] = {status: this.options.scenario === 'admin-adjustment-unknown' ? 'unknown' : 'confirmed', receipt};
    const event = {id: receipt.number, requestId: command.requestId, actorId: raw.context.actorId, actorName: 'Мария Иванова', time: now, reason: input.reason, action: 'adjustment' as const, subject: command.recipientId, result: 'completed' as const, before: {walletBalanceMinor: walletBeforeMinor, recipientBalanceMinor: recipientBeforeMinor, totalSupplyMinor: supplyBeforeMinor, revision: command.expectedRevision}, after: {amountMinor: command.amountMinor, walletBalanceMinor: receipt.walletAfterMinor, recipientBalanceMinor: receipt.recipientAfterMinor, totalSupplyMinor: supplyBeforeMinor}};
    const auditEvents = result.status === 'confirmed' ? appendAuditEvent(this.snapshot.admin, event).auditEvents : this.snapshot.admin.auditEvents;
    const next = {...prepared.account, extras: {...prepared.account.extras, admin: {...raw, auditEvents, adjustmentRecords: [...records, {command: input, result, event}]}}};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, now));
    return result;
  }, command.requestId);

  readonly checkAdminFinancialOperation = (requestId: string): Promise<AdminFinancialResult> => this.mintTransaction(() => {
    const reject = (reason: 'invalid' | 'denied' | 'storage'): AdminFinancialResult => ({status: 'rejected', requestId, reason});
    const raw = this.account.extras?.admin;
    if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return reject('denied');
    const records = mintRecordsForAccount((raw as Record<string, unknown>).mintRecords, this.account);
    if (!records) return reject('storage');
    const adjustments = adjustmentRecordsForAccount((raw as Record<string, unknown>).adjustmentRecords, this.account);
    if (!adjustments) return reject('storage');
    const adjustment = adjustments.find((entry) => entry.command.requestId === requestId);
    if (adjustment) {
      if (adjustment.result.status === 'confirmed') return adjustment.result;
      if (this.snapshot.admin.auditStatus !== 'ready') return reject('storage');
      const prepared = reconcileWalletOperation(this.account, requestId);
      if (!prepared.ok) return reject('storage');
      const result: AdminAdjustmentRecord['result'] = {status: 'confirmed', receipt: adjustment.result.receipt};
      const auditEvents = appendAuditEvent(this.snapshot.admin, adjustment.event).auditEvents;
      const next = {...prepared.account, extras: {...prepared.account.extras, admin: {...raw, auditEvents, adjustmentRecords: adjustments.map((entry) => entry === adjustment ? {...entry, result} : entry)}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return result;
    }
    const prior = records.find((entry) => entry.command.requestId === requestId);
    if (!prior || !prior.result || !prior.event) return reject('invalid');
    if (prior.result.status === 'confirmed') return prior.result as AdminFinancialResult;
    if (prior.result.status !== 'unknown' || this.snapshot.admin.auditStatus !== 'ready') return reject('storage');
    const prepared = reconcileWalletOperation(this.account, requestId);
    if (!prepared.ok) return reject('storage');
    const result: AdminFinancialResult = {status: 'confirmed', receipt: prior.result.receipt};
    const auditEvents = appendAuditEvent(this.snapshot.admin, prior.event).auditEvents;
    const next = {...prepared.account, extras: {...prepared.account.extras, admin: {...raw, auditEvents, mintRecords: records.map((entry) => entry === prior ? {...entry, result} : entry)}}};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, this.options.now()));
    return result;
  }, requestId);

  readonly setRewardDailyLimit = async (botId: string, limitMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminSettingsResult> => {
    const run = (): AdminSettingsResult => {
      this.applyAccount(readAccount(this.options.storage));
      const raw = this.account.extras?.admin ?? initialAdmin(this.options.scenario);
      if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
      if (typeof botId !== 'string' || !botId.trim() || !Number.isSafeInteger(limitMinor) || limitMinor < 0 || typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1)) return {ok: false, reason: 'invalid'};
      const admin = this.snapshot.admin;
      const limits = rewardLimitSettings((raw as Record<string, unknown>).rewardLimits);
      if (admin.auditStatus !== 'ready' || !limits) return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) {
        if (prior.action !== 'reward-limit' || prior.subject !== botId || prior.reason !== reason.trim() || prior.before.revision !== expectedRevision || prior.after.amountMinor !== limitMinor) return {ok: false, reason: 'conflict'};
        return {ok: true, setting: {amountMinor: limitMinor, revision: expectedRevision + 1}, event: prior};
      }
      const budget = this.snapshot.reward.budgets[botId];
      if (!budget || budget.revision !== expectedRevision || budget.dailyLimitMinor === limitMinor) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const setting = {amountMinor: limitMinor, revision: expectedRevision + 1};
      const used = new Set(admin.auditEvents.map((event) => event.id));
      let number = 216;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event = {id: `BX-A-${number}`, requestId, actorId: raw.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: reason.trim(), action: 'reward-limit' as const, subject: botId, result: 'saved' as const, before: {amountMinor: budget.dailyLimitMinor, revision: budget.revision}, after: {amountMinor: limitMinor, revision: setting.revision}};
      const updated = appendAuditEvent(admin, event);
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, rewardLimits: {...limits, [botId]: setting}, auditEvents: updated.auditEvents}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, setting, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly getGlobalTradeLimit = (): import('./admin-contracts').GlobalTradeLimitReadResult => {
    if (this.activityReadFailed) return {ok: false, reason: 'storage'};
    const raw = this.account.extras?.admin;
    if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
    const value = (raw as Record<string, unknown>).globalTradeLimit;
    if (value === undefined) return {ok: true, setting: null};
    return validInitialBalance(value) ? {ok: true, setting: value} : {ok: false, reason: 'storage'};
  };

  readonly setGlobalTradeLimit = async (amountMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminSettingsResult> => {
    const run = (): AdminSettingsResult => {
      if (!this.options.storage) return {ok: false, reason: 'storage'};
      this.applyAccount(readAccount(this.options.storage));
      const raw = this.account.extras?.admin;
      if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1)) return {ok: false, reason: 'invalid'};
      const admin = this.snapshot.admin;
      const current = this.getGlobalTradeLimit();
      if (!current.ok || admin.auditStatus !== 'ready') return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) {
        if (prior.action !== 'global-trading-limit' || prior.reason !== reason.trim() || prior.before.revision !== expectedRevision || prior.after.amountMinor !== amountMinor) return {ok: false, reason: 'conflict'};
        return {ok: true, setting: {amountMinor, revision: expectedRevision + 1}, event: prior};
      }
      if (this.account.operations.some((operation) => operation.id === requestId)) return {ok: false, reason: 'conflict'};
      if ((current.setting?.revision ?? 0) !== expectedRevision || current.setting?.amountMinor === amountMinor) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const setting = {amountMinor, revision: expectedRevision + 1};
      const used = new Set(admin.auditEvents.map((event) => event.id));
      let number = 217;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event = {id: `BX-A-${number}`, requestId, actorId: raw.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: reason.trim(), action: 'global-trading-limit' as const, subject: 'Лимит сделки', result: 'saved' as const, before: {amountMinor: current.setting?.amountMinor ?? 0, revision: expectedRevision}, after: {amountMinor, revision: setting.revision}};
      const updated = appendAuditEvent(admin, event);
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, globalTradeLimit: setting, auditEvents: updated.auditEvents}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, setting, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly setInitialBalance = async (amountMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminSettingsResult> => {
    const run = (): AdminSettingsResult => {
      this.applyAccount(readAccount(this.options.storage));
      const raw = this.account.extras?.admin;
      if (!validAdminData(raw) || !raw.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1)) return {ok: false, reason: 'invalid'};
      const admin = this.snapshot.admin;
      if (admin.auditStatus !== 'ready' || !admin.initialBalance) return {ok: false, reason: 'storage'};
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) {
        if (prior.action !== 'initial-balance' || prior.reason !== reason.trim() || prior.before.revision !== expectedRevision || prior.after.amountMinor !== amountMinor) return {ok: false, reason: 'conflict'};
        return {ok: true, setting: {amountMinor, revision: expectedRevision + 1}, event: prior};
      }
      const previous = admin.initialBalance;
      if (previous.revision !== expectedRevision || previous.amountMinor === amountMinor) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const setting = {amountMinor, revision: expectedRevision + 1};
      const used = new Set(admin.auditEvents.map((event) => event.id));
      let number = 212;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event = {id: `BX-A-${number}`, requestId, actorId: raw.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: reason.trim(), action: 'initial-balance' as const, subject: 'Начальное начисление', result: 'saved' as const, before: {amountMinor: previous.amountMinor, revision: previous.revision}, after: {amountMinor, revision: setting.revision}};
      const updated = appendAuditEvent(admin, event);
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, initialBalance: setting, auditEvents: updated.auditEvents}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, setting, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly setMarketLimit = async (symbol: Symbol, maxOrderGrossMinor: number, reason: string, expectedRevision: number, requestId: string): Promise<AdminMarketResult> => {
    const run = (): AdminMarketResult => {
      this.applyAccount(readAccount(this.options.storage));
      const admin = this.snapshot.admin;
      if (!admin.context.permissions.includes('economy')) return {ok: false, reason: 'denied'};
      if (typeof reason !== 'string' || !reason.trim() || typeof requestId !== 'string' || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(expectedRevision + 1) || !Number.isSafeInteger(maxOrderGrossMinor) || maxOrderGrossMinor <= 0) return {ok: false, reason: 'invalid'};
      if (admin.auditStatus !== 'ready') return {ok: false, reason: 'storage'};
      const previous = admin.markets.find((item) => item.symbol === symbol);
      const prior = admin.auditEvents.find((event) => event.requestId === requestId);
      if (prior) {
        if (previous && prior.action === 'trading-limit' && prior.subject === symbol && prior.reason === reason.trim() && prior.before.revision === expectedRevision && prior.after.limitMinor === maxOrderGrossMinor) {
          const recorded = prior.resultMarket ?? (previous.revision === expectedRevision + 1 ? previous : undefined);
          return recorded ? {ok: true, market: recorded, event: prior} : {ok: false, reason: 'conflict'};
        }
        return {ok: false, reason: 'conflict'};
      }
      if (!previous || previous.revision !== expectedRevision || previous.maxOrderGrossMinor === maxOrderGrossMinor) return {ok: false, reason: 'conflict'};
      if (!Number.isSafeInteger(this.account.revision + 1)) return {ok: false, reason: 'storage'};
      const market: AdminMarket = {...previous, maxOrderGrossMinor, revision: expectedRevision + 1};
      const used = new Set(admin.auditEvents.map((item) => item.id));
      let number = 211;
      while (used.has(`BX-A-${number}`)) number += 1;
      const event = {id: `BX-A-${number}`, requestId, actorId: admin.context.actorId, actorName: 'Мария Иванова', time: this.options.now(), reason: reason.trim(), action: 'trading-limit' as const, subject: symbol, result: 'saved' as const, resultMarket: market, before: {limitMinor: previous.maxOrderGrossMinor ?? 0, revision: previous.revision}, after: {limitMinor: maxOrderGrossMinor, revision: market.revision}};
      const updated = appendAuditEvent(admin, event);
      const raw = this.account.extras?.admin as Record<string, unknown> | undefined;
      const next = {...this.account, revision: this.account.revision + 1, extras: {...this.account.extras, admin: {...raw, context: admin.context, auditEvents: updated.auditEvents, markets: [...admin.markets.filter((item) => item.symbol !== symbol), market]}}};
      writeAccount(this.options.storage, next);
      this.account = next;
      this.publish(withAccount(this.snapshot, next, this.options.now()));
      return {ok: true, market, event};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); }
    catch { return {ok: false, reason: 'storage'}; }
  };

  readonly buy = (order: TradeOrder): Promise<OperationResult> => this.submitTrade('buy', order);
  readonly sell = (order: TradeOrder): Promise<OperationResult> => this.submitTrade('sell', order);

  private async submitTrade(side: TradeSide, order: TradeOrder): Promise<OperationResult> {
    const result = await this.transact(() => this.trade(side, order));
    await this.options.waitForTrade?.();
    if (!result.ok && result.reason === 'unknown' && this.options.waitForTrade && this.options.scenario !== 'trade-unknown') {
      return this.checkTrade(order.id);
    }
    return result;
  }

  readonly checkTrade = (id: string): Promise<OperationResult> => this.transact(() => {
    const operation = this.account.operations.find((item) => item.id === id && (item.kind === 'buy' || item.kind === 'sell'));
    if (this.account.extras?.unknownTradeId !== id) return operation ? {ok: true, operation} : {ok: false, reason: 'invalid'};
    if (!operation) return {ok: false, reason: 'unknown'};
    const extras = {...this.account.extras};
    delete extras.unknownTradeId;
    delete extras.unknownPreviousHolding;
    delete extras.unknownPreviousSystem;
    const account = {...this.account, revision: this.account.revision + 1, extras};
    writeAccount(this.options.storage, account);
    this.account = account;
    this.publish(withAccount(this.snapshot, account, this.options.now()));
    return {ok: true, operation};
  });

  readonly executeWalletOperation = async (command: WalletCommand): Promise<WalletResult> => {
    const run = (): WalletResult => {
      this.applyAccount(readAccount(this.options.storage));
      if (command.kind === 'emission' && command.sourceWalletId === 'issuance') return {ok: false, reason: 'invalid'};
      if (this.account.operations.some((operation) => operation.id === command.requestId)) {
        const replay = prepareWalletOperation(this.account, command, this.options.now());
        return replay.ok ? {ok: true, operation: replay.operation} : replay;
      }
      const userInvolved = [command.sourceWalletId, command.destinationWalletId, 'system'].includes(USER_WALLET_ID);
      if (userInvolved && typeof this.account.extras?.unknownTradeId === 'string') return {ok: false, reason: 'blocked', blocker: {kind: 'trade', id: this.account.extras.unknownTradeId}};
      const payment = savedPayment(this.account);
      if (userInvolved && payment?.status === 'unknown' && payment.requestId) return {ok: false, reason: 'blocked', blocker: {kind: 'payment', id: payment.requestId}};
      const prepared = prepareWalletOperation(this.account, command, this.options.now(), this.options.scenario === 'wallet-ledger-unknown');
      if (!prepared.ok) return prepared;
      if (prepared.account !== this.account) {
        if (this.options.scenario === 'wallet-ledger-storage-error') return {ok: false, reason: 'storage'};
        writeAccount(this.options.storage, prepared.account);
        this.account = prepared.account;
        this.publish(withAccount(this.snapshot, this.account, this.options.now()));
      }
      return this.account.extras?.wallets && walletPending(this.account.extras.wallets).some((item) => item.requestId === command.requestId) ? {ok: false, reason: 'unknown'} : {ok: true, operation: prepared.operation};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly checkWalletOperation = async (requestId: string): Promise<WalletResult> => {
    const run = (): WalletResult => {
      this.applyAccount(readAccount(this.options.storage));
      const original = this.account.operations.find((operation) => operation.id === requestId);
      if (original?.kind === 'emission' && original.sourceWalletId === 'issuance') return {ok: false, reason: 'invalid'};
      const prepared = reconcileWalletOperation(this.account, requestId);
      if (!prepared.ok) return prepared;
      if (prepared.account !== this.account) {
        writeAccount(this.options.storage, prepared.account);
        this.account = prepared.account;
        this.publish(withAccount(this.snapshot, this.account, this.options.now()));
      }
      return {ok: true, operation: prepared.operation};
    };
    try { return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run(); } catch { return {ok: false, reason: 'storage'}; }
  };

  readonly claimBonus = (): Promise<OperationResult> => this.transact(() => {
    const blocker = getWalletBlocker(this.account, USER_WALLET_ID);
    if (blocker) return {ok: false, reason: 'blocked', blocker};
    const unknownTradeId = this.account.extras?.unknownTradeId;
    if (typeof unknownTradeId === 'string') return {ok: false, reason: 'blocked', blocker: {kind: 'trade', id: unknownTradeId}};
    const payment = savedPayment(this.account);
    if (payment?.status === 'unknown' && payment.requestId) return {ok: false, reason: 'blocked', blocker: {kind: 'payment', id: payment.requestId}};
    const now = this.options.now();
    const day = localDay(now);
    if (this.account.claimedOn === day) return {ok: false, reason: 'claimed'};

    const operation: Operation = {id: `bonus-${day}`, kind: 'bonus', date: now, amount: DAILY_BONUS};
    if (this.account.operations.some(({id}) => id === operation.id)) return {ok: false, reason: 'claimed'};
    const wallets = this.account.extras?.wallets;
    const totalSupply = wallets?.totalSupply;
    if (totalSupply !== undefined && totalSupply !== null && !Number.isSafeInteger(totalSupply + DAILY_BONUS)) return {ok: false, reason: 'invalid'};
    const extras = wallets && totalSupply !== null && totalSupply !== undefined ? {...this.account.extras, wallets: {...wallets, totalSupply: totalSupply + DAILY_BONUS}} : this.account.extras;
    return this.commit({...this.account, balance: this.account.balance + DAILY_BONUS, claimedOn: day, ...(extras ? {extras} : {})}, operation);
  });

  readonly getPaymentRequest = (id: string): PaymentRequest | undefined => {
    const payment = this.snapshot.payments.find((item) => item.id === id);
    return payment?.status === 'open' && payment.expiresAt <= this.options.now() ? {...payment, status: 'expired'} : payment;
  };

  private async paymentTransaction(action: () => PaymentResult): Promise<PaymentResult> {
    const run = (): PaymentResult => {
      this.applyAccount(readAccount(this.options.storage));
      return action();
    };
    try {
      const exclusive = this.options.exclusive as ((callback: () => PaymentResult) => Promise<PaymentResult>) | undefined;
      return exclusive ? await exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run();
    } catch {
      return {ok: false, reason: 'storage'};
    }
  }

  private savePayment(payment: PaymentRequest, operation?: Operation): void {
    const next = {...this.account, revision: this.account.revision + 1,
      balance: operation ? this.account.balance - operation.amount : this.account.balance,
      operations: operation ? [operation, ...this.account.operations] : this.account.operations,
      extras: {...this.account.extras, payments: payment}};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, this.options.now()));
  }

  readonly payService = async (id: string, requestId: string, expectedTotal: number): Promise<PaymentResult> => {
    const result = await this.paymentTransaction(() => {
      const payment = this.getPaymentRequest(id);
      const blocker = getWalletBlocker(this.account, USER_WALLET_ID);
      if (blocker) return {ok: false, reason: 'blocked', blocker};
      if (!payment || !requestId.trim() || requestId.length > MAX_REQUEST_ID_LENGTH || requestId.startsWith('bonus-') || requestId.startsWith('demo-') ||
        !Number.isSafeInteger(expectedTotal) || expectedTotal < 1) return {ok: false, reason: 'invalid'};
      if (payment.requestId === requestId && payment.total === expectedTotal && payment.status === 'paid') return {ok: true, request: payment};
      if (payment.status === 'unknown') return {ok: false, reason: 'unknown'};
      if (payment.status !== 'open' || this.account.operations.some((item) => item.id === requestId)) return {ok: false, reason: 'invalid'};
      if (typeof this.account.extras?.unknownTradeId === 'string') {
        return {ok: false, reason: 'blocked', blocker: {kind: 'trade', id: this.account.extras.unknownTradeId}};
      }
      const total = payment.amount + Math.round(payment.amount * this.snapshot.fees.serviceBps / MAX_FEE_BPS);
      if (!Number.isSafeInteger(total)) return {ok: false, reason: 'invalid'};
      if (expectedTotal !== total) return {ok: false, reason: 'price-changed'};
      if (this.account.balance < total) return {ok: false, reason: 'funds'};
      const status = this.options.scenario === 'payment-unknown' ? 'unknown' : 'paid';
      const updated: PaymentRequest = {...payment, status, requestId, total, balanceAfter: this.account.balance - total};
      const operation: Operation = {id: requestId, kind: 'payment', date: this.options.now(), amount: total, recipient: payment.recipient};
      this.savePayment(updated, operation);
      return status === 'unknown' ? {ok: false, reason: 'unknown'} : {ok: true, request: updated};
    });
    await this.options.waitForTrade?.();
    return result;
  };

  readonly cancelPayment = (id: string): Promise<PaymentResult> => this.paymentTransaction(() => {
    const payment = this.getPaymentRequest(id);
    if (!payment || payment.status !== 'open') return {ok: false, reason: 'invalid'};
    const updated: PaymentRequest = {...payment, status: 'canceled'};
    this.savePayment(updated);
    return {ok: true, request: updated};
  });

  readonly checkPayment = (requestId: string): Promise<PaymentResult> => this.paymentTransaction(() => {
    const payment = this.snapshot.payments.find((item) => item.requestId === requestId);
    if (!payment || !requestId) return {ok: false, reason: 'invalid'};
    if (payment.status === 'paid') return {ok: true, request: payment};
    if (payment.status !== 'unknown') return {ok: false, reason: 'invalid'};
    const updated: PaymentRequest = {...payment, status: 'paid'};
    this.savePayment(updated);
    return {ok: true, request: updated};
  });

  private async transact(operation: () => OperationResult): Promise<OperationResult> {
    const run = (): OperationResult => {
      this.applyAccount(readAccount(this.options.storage));
      return operation();
    };
    try {
      return this.options.exclusive ? await this.options.exclusive(run) : this.options.requireFinancialLock ? {ok: false, reason: 'storage'} : run();
    } catch {
      return {ok: false, reason: 'storage'};
    }
  }

  private trade(side: TradeSide, order: TradeOrder): OperationResult {
    const {symbol, quantity, id, unitPrice, feeBps, quoteRevision} = order;
    const blocker = getWalletBlocker(this.account, USER_WALLET_ID);
    if (blocker) return {ok: false, reason: 'blocked', blocker};
    const unknownTradeId = this.account.extras?.unknownTradeId;
    if (typeof unknownTradeId === 'string') {
      return unknownTradeId === id ? {ok: false, reason: 'unknown'} :
        {ok: false, reason: 'blocked', blocker: {kind: 'trade', id: unknownTradeId}};
    }
    const unknownPayment = savedPayment(this.account);
    if (unknownPayment?.status === 'unknown' && unknownPayment.requestId) {
      return {ok: false, reason: 'blocked', blocker: {kind: 'payment', id: unknownPayment.requestId}};
    }
    if (!id || id.length > 128 || id.startsWith('bonus-') || id.startsWith('demo-') ||
      !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_TRADE_QUANTITY ||
      !Number.isSafeInteger(unitPrice) || unitPrice < 1 || !Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS) {
      return {ok: false, reason: 'invalid'};
    }
    const previous = this.account.operations.find((operation) => operation.id === id);
    if (previous) {
      return previous.kind === side && previous.symbol === symbol && previous.quantity === quantity &&
        previous.breakdown?.unitPrice === unitPrice && previous.breakdown.feeBps === feeBps
        ? {ok: true, operation: previous}
        : {ok: false, reason: 'invalid'};
    }
    const quote = this.snapshot.quotes.find((item) => item.symbol === symbol);
    if (!quote || quote.tradingStatus === 'paused' || quote.tradingStatus === 'delisted' || quote.tradingStatus === 'sell-only' && side === 'buy') return {ok: false, reason: 'invalid'};
    if (quote.metrics?.dataStatus === 'stale' || quote.metrics?.dataStatus === 'error') return {ok: false, reason: 'stale'};
    if (this.options.scenario === 'buy-repriced' && quote.price === REPRICED_SCENARIO_INITIAL_PRICE_CENTS) {
      this.publish({...this.snapshot, quotes: this.snapshot.quotes.map((item) => item.symbol === symbol ? {...item, price: REPRICED_SCENARIO_PRICE_CENTS} : item)});
      return {ok: false, reason: 'price-changed'};
    }
    if (this.options.scenario === 'sell-repriced' && side === 'sell' && quote.price === REPRICED_SCENARIO_INITIAL_PRICE_CENTS) {
      this.publish({...this.snapshot, quotes: this.snapshot.quotes.map((item) => item.symbol === symbol ? {...item, price: REPRICED_SELL_PRICE_CENTS} : item)});
      return {ok: false, reason: 'price-changed'};
    }
    const executionPrice = side === 'buy' ? quote.execution?.buyPriceMinor ?? quote.price : quote.execution?.sellPriceMinor ?? quote.price;
    const currentRevision = side === 'buy' ? quote.execution?.buyRevision : quote.execution?.sellRevision;
    const initialQuote = this.initialQuotes.get(symbol);
    const adminConditions = this.account.extras?.admin as {globalTradeLimit?: unknown; markets?: readonly {symbol: Symbol; revision: number}[]} | undefined;
    const marketRevision = adminConditions?.markets?.find((market) => market.symbol === symbol)?.revision ?? 0;
    const changedConditions = Boolean(this.account.extras?.feeSave || adminConditions?.globalTradeLimit || marketRevision > 0 || !initialQuote ||
      quote.price !== initialQuote.price || quote.executionAfterMinor !== initialQuote.executionAfterMinor ||
      quote.history.at(-1)?.at !== initialQuote.history.at(-1)?.at);
    if (executionPrice !== unitPrice || quoteRevision !== undefined && quoteRevision !== currentRevision || quoteRevision === undefined && changedConditions) return {ok: false, reason: 'price-changed'};
    if (feeBps !== this.snapshot.fees[side === 'buy' ? 'buyBps' : 'sellBps']) return {ok: false, reason: 'price-changed'};

    const {balance, holdings} = this.account;
    const held = holdings[symbol];
    const rawReserves = this.account.extras?.shareReserves;
    if (rawReserves !== undefined && !validShareReserves(rawReserves, holdings)) return {ok: false, reason: 'storage'};
    const reserves = validShareReserves(rawReserves, holdings) ? rawReserves : {};
    const reserve = reserves[symbol] ?? initialShareReserve(symbol, held?.quantity ?? 0, this.options.scenario, quote.initialIssuance);
    if (reserve.issuedShares !== reserve.reserveShares + reserve.externalHeldShares + (held?.quantity ?? 0) || quote.initialIssuance !== undefined && reserve.issuedShares !== quote.initialIssuance) return {ok: false, reason: 'storage'};
    const systemBlocker = getWalletBlocker(this.account, 'system');
    if (systemBlocker) return {ok: false, reason: 'blocked', blocker: systemBlocker};
    const system = getWalletView(this.account, 'system')?.balanceMinor;
    if (system === undefined) return {ok: false, reason: 'storage'};
    const breakdown = {quantity, unitPrice, feeBps, ...tradePreview(side, quantity, unitPrice, feeBps)};
    const limit = this.snapshot.admin.markets.find((market) => market.symbol === symbol)?.maxOrderGrossMinor;
    const rawAdmin = this.account.extras?.admin as Record<string, unknown> | undefined;
    const globalLimit = rawAdmin?.globalTradeLimit;
    if (!Number.isSafeInteger(breakdown.gross)) return {ok: false, reason: 'invalid'};
    if (globalLimit !== undefined && !validInitialBalance(globalLimit)) return {ok: false, reason: 'storage'};
    if (limit !== undefined && breakdown.gross > limit || validInitialBalance(globalLimit) && breakdown.gross > globalLimit.amountMinor) return {ok: false, reason: 'limit'};
    const amount = breakdown.total;
    const next = {...holdings};
    const buying = side === 'buy';

    if (buying) {
      if (quantity > reserve.reserveShares) return {ok: false, reason: 'reserve-shares'};
      if (amount > balance) return {ok: false, reason: 'funds'};
      next[symbol] = {quantity: (held?.quantity ?? 0) + quantity, cost: (held?.cost ?? 0) + amount};
    } else {
      if (!held || quantity > held.quantity) return {ok: false, reason: 'shares'};
      if (amount > system) return {ok: false, reason: 'reserve-bc'};
      const remaining = held.quantity - quantity;
      if (remaining > 0) next[symbol] = {quantity: remaining, cost: Math.round(held.cost * (remaining / held.quantity))};
      else delete next[symbol];
    }

    const operation: Operation = {id, kind: side, date: this.options.now(), amount, symbol, quantity, breakdown};
    const unknown = this.options.scenario === 'trade-unknown' || Boolean(this.options.waitForTrade);
    const nextSystem = system + (buying ? amount : -amount);
    if (!Number.isSafeInteger(nextSystem) || nextSystem < 0) return {ok: false, reason: 'invalid'};
    const wallets = this.account.extras?.wallets ?? {totalSupply: null, balances: {bot: 0, system: 0}};
    const extras = {...this.account.extras, wallets: {...wallets, balances: {...wallets.balances, system: nextSystem}},
      shareReserves: {...reserves, [symbol]: {...reserve, reserveShares: reserve.reserveShares + (buying ? -quantity : quantity)}},
      ...(unknown ? {unknownTradeId: id, unknownPreviousHolding: held ?? null, unknownPreviousSystem: system} : {})};
    const result = this.commit({...this.account, balance: balance + (buying ? -amount : amount), holdings: next, extras}, operation);
    return result.ok && unknown ? {ok: false, reason: 'unknown'} : result;
  }

  private commit(account: Account, operation: Operation): OperationResult {
    if (!Number.isSafeInteger(account.balance) || Object.values(account.holdings).some(({quantity, cost}) =>
      !Number.isSafeInteger(quantity) || !Number.isSafeInteger(cost))) {
      return {ok: false, reason: 'invalid'};
    }
    const next = {...account, revision: account.revision + 1, operations: [operation, ...account.operations]};
    writeAccount(this.options.storage, next);
    this.account = next;
    this.publish(withAccount(this.snapshot, next, operation.date));
    return {ok: true, operation};
  }

  private tick(): void {
    const now = this.options.now();
    const quotes = this.snapshot.quotes.map((quote) => {
      const lastAt = quote.history.at(-1)?.at ?? 0;
      if (now <= lastAt) return quote;
      const change = (this.options.random() * 2 - 1) * MAX_PRICE_MOVE;
      const price = Math.max(1, Math.min(MAX_QUOTE_PRICE, Math.round(quote.price * (1 + change))));
      const history = advanceHistory(quote.history, {at: now, price});
      const weekBefore = now - 7 * DAY_MS;
      let priorPrice = quote.priorPrice;
      for (let index = history.length - 1; index >= 0; index--) {
        const entry = history[index];
        if (entry && entry.at <= weekBefore) {
          priorPrice = entry.price;
          break;
        }
      }
      return {...quote, price, history, priorPrice} satisfies Quote;
    });
    this.publish(withAccount({...this.snapshot, quotes}, this.account, now));
  }

  private publish(snapshot: AppSnapshot): void {
    const records = this.account.extras?.votes;
    this.snapshot = {...snapshot, quotes: projectMarket(snapshot.quotes, validVoteRecords(records) ? records : {}, this.options.now(), this.voteReadRecovered && (this.options.scenario === 'market-votes-error' || this.options.scenario === 'market-stale') ? undefined : this.options.scenario, this.account, snapshot.fees)};
    for (const listener of this.listeners) listener();
  }
}
