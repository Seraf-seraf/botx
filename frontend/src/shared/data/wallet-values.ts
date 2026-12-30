import type {WalletRef} from './contracts';
import {positiveInt64} from './wire-values';

// Match Go strings.TrimSpace. JS trim omits U+0085 and strips U+FEFF.
const walletSpace = /\p{White_Space}/u;

export function trimWalletText(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && walletSpace.test(value.charAt(start))) start++;
  while (end > start && walletSpace.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

export function minorUnits(value: string): string | undefined {
  const normalized = value.trim().replace(/^0+(?=\d)/, '');
  const match = /^(0|[1-9]\d{0,16})(?:[.,](\d{1,2}))?$/.exec(normalized);
  if (!match) return;
  const amount = String(BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0')));
  return positiveInt64(amount) ? amount : undefined;
}

export function sameWallet(a: WalletRef, b: WalletRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

// Show the ledger's half-up fee in minor units. The server rechecks the rate on debit.
export function walletFee(amountMinor: string, rate: string): string {
  const [whole, fraction = ''] = rate.split('.');
  const divisor = 100n * 10n ** BigInt(fraction.length);
  return String((BigInt(amountMinor) * BigInt(whole! + fraction) + divisor / 2n) / divisor);
}
