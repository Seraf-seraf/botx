import type {TransferPermission} from './wallet-contracts';
import type {Operation, PendingFinancialOperation} from './contracts';
import type {Account} from './storage';
import type {Recipient, TransferInput, TransferPreviewResult, TransferState, WalletCommand, WalletPending, WalletPreparation, Wallets, WalletView} from './wallet-contracts';

export const USER_WALLET_ID = 'user';
export const SYSTEM_WALLET_ID = 'system';
const ISSUANCE_WALLET_ID = 'issuance';
const MAX_ID_LENGTH = 128;
const kinds = ['transfer', 'reward', 'emission', 'adjustment'];
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const id = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH;
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const fingerprint = (command: WalletCommand): string => JSON.stringify([command.kind, command.initiatorId, command.sourceWalletId, command.destinationWalletId, command.amountMinor, command.feeMinor]);

export function validWalletCommand(value: unknown): value is WalletCommand {
  return object(value) && id(value.requestId) && !value.requestId.startsWith('bonus-') && !value.requestId.startsWith('demo-') &&
    kinds.includes(String(value.kind)) && id(value.initiatorId) && id(value.sourceWalletId) && id(value.destinationWalletId) &&
    value.sourceWalletId !== value.destinationWalletId && whole(value.amountMinor) && value.amountMinor > 0 && whole(value.feeMinor) &&
    whole(value.amountMinor + value.feeMinor);
}

export function validWalletOperation(value: unknown): value is Operation {
  if (!object(value) || !validWalletCommand(value.parameters)) return false;
  const command = value.parameters;
  return value.id === command.requestId && value.kind === command.kind && value.initiatorId === command.initiatorId &&
    value.sourceWalletId === command.sourceWalletId && value.destinationWalletId === command.destinationWalletId &&
    value.amount === command.amountMinor && value.amountMinor === command.amountMinor && value.feeMinor === command.feeMinor &&
    value.debitMinor === command.amountMinor + command.feeMinor && whole(value.createdAt) && value.date === value.createdAt &&
    value.status === 'confirmed' && value.fingerprint === fingerprint(command) && value.result === 'confirmed';
}

function validPending(value: unknown): value is WalletPending {
  if (!object(value) || value.status !== 'unknown' || !validWalletCommand(value.command) || value.requestId !== value.command.requestId ||
    value.fingerprint !== fingerprint(value.command) || !validWalletOperation(value.operation) || value.operation.id !== value.command.requestId ||
    value.operation.fingerprint !== value.fingerprint || !object(value.previous)) return false;
  const previous = value.previous;
  const affected = value.command.kind === 'emission' && value.command.sourceWalletId === ISSUANCE_WALLET_ID ? [SYSTEM_WALLET_ID] : [...new Set([value.command.sourceWalletId, value.command.destinationWalletId, ...(value.command.feeMinor ? [SYSTEM_WALLET_ID] : [])])];
  return Object.keys(previous).length === affected.length && affected.every((key) => whole(previous[key]));
}

export function walletPending(state: Wallets): readonly WalletPending[] {
  return state.pending === undefined ? [] : Array.isArray(state.pending) ? state.pending : [state.pending as WalletPending];
}

export function validWallets(value: unknown): value is Wallets {
  if (!object(value) || !(value.totalSupply === null || whole(value.totalSupply)) || !object(value.balances) || USER_WALLET_ID in value.balances ||
    !Object.entries(value.balances).every(([key, amount]) => id(key) && whole(amount))) return false;
  if (value.permissions !== undefined && (!Array.isArray(value.permissions) || !value.permissions.every((permission: unknown) => object(permission) &&
    id(permission.id) && id(permission.grantorWalletId) && id(permission.granteeBotId) && whole(permission.maxAmountMinor) &&
    whole(permission.remainingBudgetMinor) && whole(permission.revision) && (permission.status === 'active' || permission.status === 'revoked')) ||
    new Set(value.permissions.map((permission: {id: string}) => permission.id)).size !== value.permissions.length)) return false;
  const pending: unknown[] = value.pending === undefined ? [] : Array.isArray(value.pending) ? value.pending : [value.pending];
  if (!pending.every(validPending)) return false;
  const ids = new Set<string>();
  const affected = new Set<string>();
  for (const item of pending) {
    if (ids.has(item.requestId)) return false;
    ids.add(item.requestId);
    for (const walletId of Object.keys(item.previous)) {
      if (affected.has(walletId)) return false;
      affected.add(walletId);
    }
  }
  return true;
}

function wallets(account: Account): Wallets {
  return account.extras?.wallets ?? {totalSupply: null, balances: {bot: 0, system: 0}};
}

export function getWalletView(account: Account, walletId: string): WalletView | undefined {
  const state = wallets(account);
  const previousTradeSystem = walletId === SYSTEM_WALLET_ID && typeof account.extras?.unknownTradeId === 'string' && typeof account.extras.unknownPreviousSystem === 'number' ? account.extras.unknownPreviousSystem : undefined;
  const balance = previousTradeSystem ?? walletPending(state).find((item) => walletId in item.previous)?.previous[walletId] ?? (walletId === USER_WALLET_ID ? account.balance : state.balances[walletId]);
  return balance === undefined ? undefined : {id: walletId, balanceMinor: balance};
}

export function getWalletBlocker(account: Account, walletId: string): PendingFinancialOperation | undefined {
  if (walletId === SYSTEM_WALLET_ID && typeof account.extras?.unknownTradeId === 'string' && typeof account.extras.unknownPreviousSystem === 'number') return {kind: 'trade', id: account.extras.unknownTradeId};
  const pending = walletPending(wallets(account)).find((item) => walletId in item.previous);
  return pending ? {kind: pending.command.kind, id: pending.command.requestId} : undefined;
}

export function prepareWalletOperation(account: Account, command: WalletCommand, now: number, unknown = false): WalletPreparation {
  if (!validWalletCommand(command) || !whole(now) || !Number.isFinite(new Date(now).getTime())) return {ok: false, reason: 'invalid'};
  const prior = account.operations.find((operation) => operation.id === command.requestId);
  if (prior) {
    if (!validWalletOperation(prior) || prior.fingerprint !== fingerprint(command)) return {ok: false, reason: 'invalid'};
    if (walletPending(wallets(account)).some((item) => item.requestId === command.requestId)) return {ok: false, reason: 'unknown'};
    return {ok: true, account, operation: prior};
  }
  if (!Number.isSafeInteger(account.revision + 1)) return {ok: false, reason: 'storage'};
  const state = wallets(account);
  const mint = command.kind === 'emission' && command.sourceWalletId === ISSUANCE_WALLET_ID && command.destinationWalletId === SYSTEM_WALLET_ID && command.feeMinor === 0;
  const affected = mint ? [SYSTEM_WALLET_ID] : [...new Set([command.sourceWalletId, command.destinationWalletId, ...(command.feeMinor ? [SYSTEM_WALLET_ID] : [])])];
  for (const walletId of affected) {
    const blocker = getWalletBlocker(account, walletId);
    if (blocker) return {ok: false, reason: 'blocked', blocker};
  }
  const source = mint ? command.amountMinor : getWalletView(account, command.sourceWalletId)?.balanceMinor;
  const destination = getWalletView(account, command.destinationWalletId)?.balanceMinor;
  const system = getWalletView(account, SYSTEM_WALLET_ID)?.balanceMinor;
  if (source === undefined || destination === undefined || system === undefined) return {ok: false, reason: 'invalid'};
  const debit = command.amountMinor + command.feeMinor;
  if (source < debit) return {ok: false, reason: 'funds'};
  if (mint && (state.totalSupply === null || !whole(state.totalSupply + command.amountMinor))) return {ok: false, reason: 'invalid'};
  const updates: Record<string, number> = mint ? {} : {[command.sourceWalletId]: source - debit};
  updates[command.destinationWalletId] = (updates[command.destinationWalletId] ?? destination) + command.amountMinor;
  if (command.feeMinor) updates[SYSTEM_WALLET_ID] = (updates[SYSTEM_WALLET_ID] ?? system) + command.feeMinor;
  if (!Object.values(updates).every(whole)) return {ok: false, reason: 'invalid'};
  const operation: Operation = {id: command.requestId, kind: command.kind, date: now, amount: command.amountMinor,
    initiatorId: command.initiatorId, sourceWalletId: command.sourceWalletId, destinationWalletId: command.destinationWalletId,
    amountMinor: command.amountMinor, feeMinor: command.feeMinor, debitMinor: debit, createdAt: now,
    status: 'confirmed', result: 'confirmed', fingerprint: fingerprint(command), parameters: {...command}};
  const balances = {...state.balances, ...updates};
  delete balances[USER_WALLET_ID];
  const previous = Object.fromEntries(affected.map((walletId) => [walletId, getWalletView(account, walletId)!.balanceMinor]));
  const nextWallets: Wallets = {...state, balances, ...(mint ? {totalSupply: state.totalSupply! + command.amountMinor} : {}), ...(unknown ? {pending: [...walletPending(state), {status: 'unknown' as const, requestId: command.requestId, command: {...command}, fingerprint: fingerprint(command), operation, previous}]} : {})};
  return {ok: true, operation, account: {...account, revision: account.revision + 1, balance: updates[USER_WALLET_ID] ?? account.balance,
    operations: [operation, ...account.operations], extras: {...account.extras, wallets: nextWallets}}};
}

export function reconcileWalletOperation(account: Account, requestId: string): WalletPreparation {
  const state = wallets(account);
  const pending = walletPending(state).find((item) => item.requestId === requestId);
  if (pending) {
    if (!Number.isSafeInteger(account.revision + 1)) return {ok: false, reason: 'storage'};
    const remaining = walletPending(state).filter((item) => item.requestId !== requestId);
    const {pending: _pending, ...other} = state;
    const resolved = remaining.length ? {...other, pending: remaining} : other;
    return {ok: true, operation: pending.operation, account: {...account, revision: account.revision + 1, extras: {...account.extras, wallets: resolved}}};
  }
  const operation = account.operations.find((item) => item.id === requestId && validWalletOperation(item));
  return operation ? {ok: true, account, operation} : {ok: false, reason: 'invalid'};
}

const MINOR_PER_BC = 100;
const BASIS_POINTS = 10_000;

export function parseTransferAmount(value: string): number | null {
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const minor = Number(match[1]) * MINOR_PER_BC + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

export function activeTransferPermission(state: TransferState): TransferPermission | undefined {
  if (state.actor.kind !== 'bot') return undefined;
  const botId = state.actor.botId;
  return state.permissions.find((item) => item.grantorWalletId === USER_WALLET_ID && item.granteeBotId === botId && item.status === 'active');
}

export function quoteTransfer(input: TransferInput, recipients: readonly Recipient[], state: TransferState, availableMinor: number, feeBps: number, revision: number): TransferPreviewResult {
  if (state.status === 'error') return {ok: false, reason: 'storage'};
  if (!recipients.some((recipient) => recipient.id === input.recipientId && recipient.available)) return {ok: false, reason: 'recipient'};
  if (!whole(input.amountMinor) || input.amountMinor === 0 || typeof input.message !== 'string' || !whole(feeBps)) return {ok: false, reason: 'invalid'};
  const feeBig = (BigInt(input.amountMinor) * BigInt(feeBps) + BigInt(BASIS_POINTS / 2)) / BigInt(BASIS_POINTS);
  const feeMinor = Number(feeBig);
  const debitMinor = input.amountMinor + feeMinor;
  if (!whole(feeMinor) || !whole(debitMinor)) return {ok: false, reason: 'invalid'};
  if (state.actor.kind === 'bot') {
    const permission = activeTransferPermission(state);
    if (!permission || input.amountMinor > permission.maxAmountMinor || debitMinor > permission.remainingBudgetMinor) return {ok: false, reason: 'denied'};
  }
  if (debitMinor > availableMinor) return {ok: false, reason: 'funds', requiredMinor: debitMinor, availableMinor, shortfallMinor: debitMinor - availableMinor};
  return {ok: true, quote: {feeBps, feeMinor, debitMinor, balanceAfterMinor: availableMinor - debitMinor, quoteRevision: `${revision}:${feeBps}`}};
}

const REWARD_UTC_OFFSET_MS = 6 * 60 * 60 * 1000;
export function rewardDayKey(now: number): string {
  return new Date(now + REWARD_UTC_OFFSET_MS).toISOString().slice(0, 10);
}
