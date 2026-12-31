import type {EconomyClient, Policy as EconomyPolicy} from './economy-client';
import {count, decimal, positiveInt64, record} from './wire-values';

export interface DividendReceipt {
  marketId: string;
  ticker: string;
  day: string;
  baseMinor: string;
  bonusMinor: string;
}

type Status = 'calculated' | 'pending_reserve' | 'paid' | 'no_payout';
export interface DividendDay extends DividendReceipt {
  status: Status;
  rate: string;
  baseRate: string;
  bonusRate: string;
  deficitMinor?: string;
}
export interface MarketDividends {enabled: boolean; latest: DividendDay | null}
interface Credit extends DividendReceipt {
  amountMinor: string;
  status: Exclude<Status, 'no_payout'>;
  operationId?: string;
}
interface Page<T> {items: T[]; nextCursor?: string}
export interface MyDividends extends Page<Credit> {paidMinor: string; pendingMinor: string}
interface Policy {day: string; enabled: boolean; baseRate: string; maxBonusRate: string; costShareRate: string}
export interface DividendReport extends Page<DividendDay> {current: Policy; next: Policy}
export interface BotDividendSettings extends EconomyPolicy {
  botId: string;
  username: string;
  defaultRevision: string;
  resetValues: Record<string, string>;
  current: Policy;
  effectiveDay: string;
}

export function botDividendSettingsPath(botId: string): string {
  if (!positiveInt64(botId)) throw Error('Invalid bot ID');
  return '/bots/' + botId + '/dividends/settings';
}

const dividendRates = ['dividendBaseRate', 'dividendMaxBonusRate', 'dividendCostShareRate'];

export function settingsValues(values: unknown, defaults: boolean): values is Record<string, string> {
  if (!record(values)) return false;
  if (defaults && !['dividendEnabled', ...dividendRates].every((key) => key in values)) return false;
  return Object.entries(values).every(([key, value]) => key === 'dividendEnabled' ?
    value === 'true' || value === 'false' :
    dividendRates.includes(key) && typeof value === 'string' && /^\d+(\.\d+)?$/.test(value));
}

function date(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v));
}

function parts(v: Record<string, unknown>): v is Record<string, unknown> & DividendReceipt {
  return positiveInt64(v.marketId) && typeof v.ticker === 'string' && !!v.ticker && date(v.day) &&
    count(v.baseMinor) && count(v.bonusMinor);
}

export function dividendReceipt(v: unknown, amount: string): v is DividendReceipt {
  return record(v) && parts(v) && positiveInt64(amount) &&
    BigInt(v.baseMinor) + BigInt(v.bonusMinor) === BigInt(amount);
}

function credit(v: unknown): v is Credit {
  return record(v) && positiveInt64(v.amountMinor) && dividendReceipt(v, v.amountMinor) &&
    (v.status === 'paid' ? positiveInt64(v.operationId) :
      (v.status === 'calculated' || v.status === 'pending_reserve') && v.operationId === undefined);
}

function rate(v: unknown): boolean {
  return decimal(v) && !v.startsWith('-');
}

function day(v: unknown): v is DividendDay {
  return record(v) && parts(v) && rate(v.rate) && rate(v.baseRate) && rate(v.bonusRate) &&
    (v.status === 'paid' || v.status === 'no_payout' || v.status === 'calculated' || v.status === 'pending_reserve');
}

function policy(v: unknown): v is Policy {
  return record(v) && date(v.day) && typeof v.enabled === 'boolean' && rate(v.baseRate) && rate(v.maxBonusRate) &&
    rate(v.costShareRate);
}

function total(v: unknown): boolean {
  return typeof v === 'string' && /^\d+$/.test(v);
}

function page<T>(v: unknown, check: (item: unknown) => item is T): v is Page<T> {
  return record(v) && Array.isArray(v.items) && v.items.every(check) &&
    (v.nextCursor === undefined || typeof v.nextCursor === 'string' && !!v.nextCursor);
}

function query(cursor: string): string {
  return cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
}

export class DividendsClient {
  constructor(private readonly api: EconomyClient) {}

  async botSettings(botId: string, signal: AbortSignal): Promise<BotDividendSettings> {
    const settings = await this.api.request<BotDividendSettings>(botDividendSettingsPath(botId), 'GET', undefined,
      {signal, keepSessionOnForbidden: true});
    if (!record(settings) || settings.botId !== botId || typeof settings.username !== 'string' ||
      !/^[a-zA-Z0-9_]+$/.test(settings.username) || !count(settings.revision) || !count(settings.defaultRevision) ||
      !settingsValues(settings.values, false) || !settingsValues(settings.resetValues, true) ||
      !policy(settings.current) || !date(settings.effectiveDay) || settings.effectiveDay <= settings.current.day) {
      throw Error('Invalid bot dividend settings');
    }
    return settings;
  }

  async market(id: string, signal: AbortSignal): Promise<MarketDividends> {
    const v = await this.api.request<MarketDividends>('/dividends/markets/' + encodeURIComponent(id), 'GET', undefined, {signal});
    if (typeof v.enabled !== 'boolean' || v.latest !== null && (!day(v.latest) || v.latest.marketId !== id)) {
      throw Error('Invalid market dividends');
    }
    return v;
  }

  async personal(cursor: string, signal: AbortSignal): Promise<MyDividends> {
    const v = await this.api.request<MyDividends>('/dividends/me' + query(cursor), 'GET', undefined, {signal});
    if (!page(v, credit) || !total(v.paidMinor) || !total(v.pendingMinor)) throw Error('Invalid personal dividends');
    return v;
  }

  async report(cursor: string, signal: AbortSignal): Promise<DividendReport> {
    const v = await this.api.request<DividendReport>('/admin/dividends' + query(cursor), 'GET', undefined, {signal});
    if (!page(v, day) || !v.items.every((item) => count(item.deficitMinor)) || !policy(v.current) || !policy(v.next)) {
      throw Error('Invalid dividend report');
    }
    return v;
  }
}
