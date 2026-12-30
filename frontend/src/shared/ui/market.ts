import {daysPerWeek} from '../data/contracts';
import type {PricePoint, PublishedMarket, TradingStatus} from '../data/contracts';

export const tradingLabels: Record<TradingStatus, string> = {
  awaiting_open: 'Ожидает открытия', listed: 'Торги открыты', suspended: 'Торги приостановлены',
  sell_only: 'Только продажа', settled: 'Выкуп завершён', delisted: 'Рынок исключён',
};

export function marketAvailable(status: TradingStatus | undefined): boolean {
  return status === 'listed' || status === 'suspended' || status === 'sell_only';
}

const money = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 2});
const decimal = new Intl.NumberFormat('ru-RU', {minimumFractionDigits: 1, maximumFractionDigits: 1});
const plurals = new Intl.PluralRules('ru-RU');

const MINOR_PER_BC = 100n;
const coefficientDigits = 4;

export function formatCoefficient(value: string): string {
  const [whole = '', fraction = ''] = value.split('.');
  if (fraction.length <= coefficientDigits) return value.replace('.', ',');
  const kept = fraction.slice(0, coefficientDigits);
  const rest = fraction.slice(coefficientDigits);
  if (!/[1-9]/.test(rest)) return whole + ',' + kept;

  // Read the rounding digit before any conversion to floating point.
  const magnitude = BigInt(whole.replace('-', '') + kept) + (rest.charAt(0) >= '5' ? 1n : 0n);
  const digits = magnitude.toString().padStart(coefficientDigits + 1, '0');
  const sign = whole.startsWith('-') && magnitude !== 0n ? '−' : '';
  return '≈' + sign + digits.slice(0, -coefficientDigits) + ',' + digits.slice(-coefficientDigits);
}

export function formatBcInput(amount: number): string {
  const value = BigInt(amount);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / MINOR_PER_BC;
  const fraction = (absolute % MINOR_PER_BC).toString().padStart(2, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function formatBc(amount: number): string {
  if (!Number.isSafeInteger(amount)) return `${money.format(amount / 100)} BC`;
  const [whole = '', fraction] = formatBcInput(amount).split('.');
  const negativeZero = whole === '-0' ? '-' : '';
  return `${negativeZero}${money.format(BigInt(whole))}${fraction ? `,${fraction}` : ''} BC`;
}

export function formatNumber(value: number): string {
  return decimal.format(value);
}

export function signedPercent(value: number): string {
  return `${value < 0 ? '−' : value > 0 ? '+' : ''}${decimal.format(Math.abs(value))}%`;
}

export function changePercent(price: number, priorPrice: number): number {
  return priorPrice > 0 ? (price / priorPrice - 1) * 100 : 0;
}

const chartScale = 1_000_000n;
const basisPointsPerUnit = 10_000n;

// Normalize before converting to Number so adjacent prices above
// Number.MAX_SAFE_INTEGER stay distinguishable on both charts.
export function priceChart(prices: readonly bigint[], timeAt?: (index: number) => number): {
  low: bigint; high: bigint; points: PricePoint[];
} {
  const low = prices.reduce((a: bigint, b: bigint): bigint => a < b ? a : b);
  const high = prices.reduce((a: bigint, b: bigint): bigint => a > b ? a : b);
  const points = prices.map((price: bigint, index: number): PricePoint => ({
    at: timeAt ? timeAt(index) : index,
    price: high === low ? 0 : Number((price - low) * chartScale / (high - low)),
  }));
  return {low, high, points};
}

interface WeekTrend {
  label: string;
  tone: 'positive' | 'negative' | 'neutral';
  points: PricePoint[];
}

// Keep minor units exact until the rounded percentage and chart coordinates
// have been calculated. A partial week has no comparable opening price.
export function weekTrend(quote: Pick<PublishedMarket, 'priceMinor' | 'weekPricesMinor'>): WeekTrend | undefined {
  if (quote.weekPricesMinor?.length !== daysPerWeek) return undefined;
  const prices = [...quote.weekPricesMinor, quote.priceMinor].map(BigInt);
  const start = prices[0]!;
  const delta = prices.at(-1)! - start;
  const magnitude = delta < 0n ? -delta : delta;
  const percent = (magnitude * basisPointsPerUnit + start / 2n) / start;
  const sign = percent === 0n ? '' : delta < 0n ? '−' : '+';
  return {
    label: sign + (percent / 100n).toLocaleString('ru-RU') + ',' + (percent % 100n).toString().padStart(2, '0') + '%',
    tone: delta < 0n ? 'negative' : delta > 0n ? 'positive' : 'neutral',
    points: priceChart(prices).points,
  };
}

export function pluralCount(count: number, forms: readonly [string, string, string]): string {
  const rule = plurals.select(count);
  return `${count} ${rule === 'one' ? forms[0] : rule === 'few' ? forms[1] : forms[2]}`;
}

export function shares(count: number): string {
  return pluralCount(count, ['акцию', 'акции', 'акций']);
}

export function shareQuantity(value: string): string {
  const count = BigInt(value);
  const rule = plurals.select(Number(count % 100n));
  const unit = rule === 'one' ? 'акция' : rule === 'few' ? 'акции' : 'акций';
  return count.toLocaleString('ru-RU') + ' ' + unit;
}
