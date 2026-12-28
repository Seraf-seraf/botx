import type {TradingStatus} from '../data/contracts';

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
