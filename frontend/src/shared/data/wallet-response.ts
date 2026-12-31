import {dividendReceipt} from './dividends-client';
import type {WalletPageData, WalletRef, WalletResultHeader} from './contracts';
import type {BotBalance, WalletEntry, WalletQuote, WalletReceipt, WalletTerms} from './wallet-contracts';
import {sameWallet} from './wallet-values';
import {count, instant, positiveInt64 as id, record} from './wire-values';

export const maxWalletPageItems = 20;

export function invalidWalletData(): never {
  throw new Error('Invalid wallet response');
}

export function walletRef(v: unknown): v is WalletRef {
  return record(v) && id(v.id) && (v.kind === 'user' || v.kind === 'bot');
}

export function botBalance(v: unknown): v is BotBalance {
  return record(v) && id(v.botId) && typeof v.username === 'string' && count(v.revision) &&
    count(v.availableMinor) && count(v.lockedMinor);
}

export function walletPage<T>(v: unknown, valid: (item: unknown) => item is T, cursor: string): v is WalletPageData<T> {
  return record(v) && Array.isArray(v.items) && v.items.length <= maxWalletPageItems && v.items.every(valid) &&
    (v.nextCursor === undefined || v.items.length > 0 && id(v.nextCursor) && v.nextCursor !== cursor);
}

// The settings API preserves the exact decimal string, including leading zeroes.
export function walletRate(value: unknown): value is string {
  return typeof value === 'string' && /^(?:\d+(?:\.\d+)?|-0+(?:\.0+)?)$/.test(value);
}

function terms(v: unknown): v is WalletTerms {
  return record(v) && walletRef(v.sender) && walletRef(v.recipient) && id(v.amountMinor) && typeof v.message === 'string' &&
    count(v.feeMinor) && count(v.totalMinor) && typeof v.rate === 'string' && (v.rate === '' || walletRate(v.rate)) &&
    (v.paymentId === undefined || id(v.paymentId)) && count(v.initiatorId) &&
    (v.initiator === 'user' || v.initiator === 'bot' || v.initiator === 'owner' || v.initiator === '');
}

function priced(v: WalletTerms): boolean {
  return !!v.rate && !!v.initiator && id(v.initiatorId) && !sameWallet(v.sender, v.recipient) &&
    BigInt(v.amountMinor) + BigInt(v.feeMinor) === BigInt(v.totalMinor);
}

export function walletQuote(v: unknown): v is WalletQuote {
  if (!record(v) || !terms(v) || !count(v.availableMinor) || !count(v.afterMinor)) return false;
  if (v.shortfallMinor !== undefined && !id(v.shortfallMinor)) return false;
  if (v.code !== undefined) return typeof v.code === 'string' && !!v.code;
  return priced(v) && typeof v.confirmation === 'string' && !!v.confirmation &&
    BigInt(v.availableMinor) - BigInt(v.totalMinor) === BigInt(v.afterMinor);
}

export function walletEntry(v: unknown): v is WalletEntry {
  if (!record(v) || !id(v.operationId) || !instant(v.createdAt) || !count(v.afterMinor) ||
      typeof v.amountMinor !== 'string' || !/^-?\d+$/.test(v.amountMinor) ||
      typeof v.kind !== 'string' || v.feeMinor !== undefined && !count(v.feeMinor)) return false;
  const t = v.transfer;
  if (v.kind === 'dividend') return t === undefined && v.originalOperationId === undefined &&
    v.refundOperationId === undefined && dividendReceipt(v.dividend, v.amountMinor.replace(/^-/, ''));
  if (v.dividend !== undefined) return false;
  if (v.kind === 'refund') {
    return id(v.originalOperationId) && v.originalOperationId !== v.operationId && v.refundOperationId === undefined &&
      terms(t) && priced(t) && t.sender.kind === 'bot' && t.recipient.kind === 'user' &&
      t.initiator === 'bot' && t.initiatorId === t.sender.id &&
      (v.amountMinor === t.totalMinor || v.amountMinor === '-' + t.amountMinor);
  }
  if (v.originalOperationId !== undefined || v.refundOperationId !== undefined &&
      (!id(v.refundOperationId) || v.refundOperationId === v.operationId ||
        v.kind !== 'payment' && v.kind !== 'transfer')) return false;
  if (!['transfer', 'reward', 'payment'].includes(v.kind)) return t === undefined;
  return terms(t) && priced(t) && (v.amountMinor === t.amountMinor || v.amountMinor === '-' + t.totalMinor);
}

export function walletHeader(v: unknown): v is WalletResultHeader {
  return record(v) && instant(v.createdAt) && typeof v.kind === 'string' && typeof v.requestId === 'string' &&
    (v.status === 'confirmed' ? v.code === undefined : v.status === 'rejected' && typeof v.code === 'string' && !!v.code);
}

export function walletReceipt(v: unknown): v is WalletReceipt {
  return record(v) && walletHeader(v) && (v.kind === 'payment' || v.kind === 'transfer' || v.kind === 'reward') &&
    walletQuote(v.quote) && (v.status === 'confirmed' ? id(v.operationId) && !v.quote.code : v.operationId === undefined);
}
