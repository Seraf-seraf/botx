import type {ApiScope, ExecutionQuote, TradeResult} from './contracts';
import {settingsValues as dividendSettingsValues} from './dividends-client';
import {ApiError} from './economy-client';
import type {EconomyClient, Preview, Session} from './economy-client';
import type {PublicationRecord} from './news-contracts';
import {count, instant, positiveInt64 as positive, record} from './wire-values';
import {validQuote, validResult as validTradingResult} from './trading-client';

const agentPath = '/me/agent-connections';
const intentPath = '/me/agent-intents';
const storagePrefix = 'botx.pending.integration.';
const setBotDividends = 'set_bot_dividend_settings';
const maxDividendRatePercent = 100;
type Audience = 'client' | 'admin';

// The signed public client ID contains the name supplied by the app. It is
// a display hint only. Use the complete ID for all comparisons and requests.
export function agentLabel(id: string): string {
  if (!id.startsWith('dcr1.')) return id;
  const [, install, metadata] = id.split('.');
  const suffix = ' · ' + (install ?? '').slice(0, 6);
  try {
    const bytes = Uint8Array.from(atob((metadata ?? '').replaceAll('-', '+').replaceAll('_', '/')),
      (c: string): number => c.charCodeAt(0));
    const name: unknown = JSON.parse(new TextDecoder().decode(bytes)).client_name;
    if (typeof name === 'string' && name.trim()) return name.trim() + suffix;
  } catch {
    // Unknown or malformed metadata must not hide a revocable connection.
  }
  return 'MCP-клиент' + suffix;
}

export async function finishAgentLogin(code: string, signal: AbortSignal): Promise<string | undefined> {
  const res = await fetch('/oauth/complete', {method: 'POST', signal, credentials: 'same-origin', redirect: 'error',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({authorization: code})});
  if (res.status === 202) return undefined;
  if (!res.ok) throw new AgentLoginError(res.status >= 500 || res.status === 408 || res.status === 425 || res.status === 429, res.status);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new AgentLoginError(false);
  }
  if (typeof body !== 'object' || body === null || !('redirectUri' in body) || typeof body.redirectUri !== 'string') {
    throw new AgentLoginError(false);
  }
  const {redirectUri} = body;
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    throw new AgentLoginError(false);
  }
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback || url.username || url.password || url.hash ||
    !url.searchParams.get('code')) throw new AgentLoginError(false);
  return url.href;
}

interface Connection {
  id: string;
  ownerId: string;
  revision: string;
  revokedAt?: string;
}
export interface AgentConnection extends Connection {
  clientId: string;
  audience: Audience;
}
export interface BotConnection extends Connection {
  audience: 'http';
  botId: string;
  mask: string;
  scopes: ApiScope[];
  webhookUrl?: string;
  lastDelivery?: {
    paymentId: string;
    status: 'pending' | 'delivering' | 'delivered' | 'failed' | 'canceled';
    attempts: number;
    updatedAt: string;
  };
}
export interface Authorization {
  clientId: string;
  audience: Audience;
  expiresAt: string;
  redirectUri: string;
}
interface Page<T> {items: T[]; nextCursor?: string}
export interface BotConnections extends Page<BotConnection> {webhooksAvailable: boolean}
interface AdminTerms {
  reason: string;
  expectedRevision: string;
  reviewedRevision?: string;
  publication?: Pick<PublicationRecord, 'botName' | 'username' | 'authorName' | 'draft'>;
  ticker?: string;
  basePriceMinor?: string;
  issuedQuantity?: string;
  phase?: string;
  values?: Record<string, string>;
  clear?: string[];
  resetValues?: Record<string, string>;
  amountMinor?: string;
  preview?: Preview;
}
interface AdminResult {
  operationId?: string;
  code?: string;
  revision?: string;
  applicationStatus?: string;
}

interface BotDividendTerms extends AdminTerms {
  botId: string;
  username: string;
  expectedDefaultRevision: string;
  expectedDividendDay: string;
  before: Record<string, string>;
  resetValues: Record<string, string>;
}
export type AgentIntent = {
  id: string;
  requestId: string;
  connectionId: string;
  clientId: string;
  userId: string;
  target: string;
  revision: string;
  expiresAt: string;
  clientRequestedAtMs?: number;
  decidedAt?: string;
  status: 'pending' | 'declined' | 'expired' | 'confirmed' | 'rejected';
} & (
  {audience: 'client'; kind: 'buy_shares' | 'sell_shares'; quoteId: string; terms: ExecutionQuote; result?: TradeResult} |
  {audience: 'admin'; kind: string; terms: AdminTerms; result?: AdminResult}
);

export function isBotDividendIntent(item: AgentIntent): item is AgentIntent & {
  audience: 'admin'; kind: typeof setBotDividends; terms: BotDividendTerms;
} {
  return item.audience === 'admin' && item.kind === setBotDividends;
}

export type ConnectionKind = 'key_issue' | 'key_rotate' | 'key_revoke' | 'key_scopes' | 'webhook_set' |
  'webhook_disable' | 'agent_consent' | 'agent_revoke';
export interface ConnectionResult {
  requestId: string;
  kind: ConnectionKind;
  status: 'confirmed' | 'rejected';
  code?: string;
  connection: BotConnection | AgentConnection;
  key?: string;
  redirectUri?: string;
}
export type IntegrationResult = ConnectionResult | AgentIntent;
export type SubmitIntegration = (command: () => Promise<IntegrationResult>) => void;

export type IntegrationKind = ConnectionKind | 'intent_confirm' | 'intent_decline';
interface Reference {
  requestId: string;
  kind: IntegrationKind;
  id?: string;
  botId?: string;
}

export class UnresolvedIntegration extends Error {
  constructor(readonly requestId: string) {
    super('Integration outcome unknown');
  }
}

export class AgentLoginError extends Error {
  constructor(readonly retryable: boolean, readonly status?: number) {
    super('Unable to complete agent login');
  }
}

function invalid(): never {
  throw new Error('Invalid integration response');
}
function checked(id: string): string {
  return positive(id) ? id : invalid();
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
function cursorQuery(cursor: string): string {
  return cursor ? '?cursor=' + checked(cursor) : '';
}
function botPath(botId: string): string {
  return '/owner/bots/' + checked(botId);
}
function connection(value: unknown): value is Connection {
  return record(value) && positive(value.id) && positive(value.ownerId) && positive(value.revision) &&
    (value.revokedAt === undefined || instant(value.revokedAt));
}
function agent(value: unknown): value is AgentConnection {
  return record(value) && connection(value) && text(value.clientId) &&
    (value.audience === 'client' || value.audience === 'admin');
}
function bot(value: unknown): value is BotConnection {
  return record(value) && connection(value) && value.audience === 'http' && positive(value.botId) &&
    text(value.mask) && /^bxk\.••••[A-Za-z0-9_-]{6}$/.test(value.mask) && Array.isArray(value.scopes) &&
    value.scopes.every((scope: string): boolean =>
      ['dividends', 'history', 'payments', 'publications', 'quotes', 'refunds', 'rewards', 'transfers'].includes(scope)) &&
    (value.webhookUrl === undefined || text(value.webhookUrl)) &&
    (value.lastDelivery === undefined || record(value.lastDelivery) && positive(value.lastDelivery.paymentId) &&
      instant(value.lastDelivery.updatedAt) && text(value.lastDelivery.status) && Number.isInteger(value.lastDelivery.attempts));
}
function page<T extends {id: string}>(value: Page<T>, cursor: string, valid: (item: T) => boolean): boolean {
  return Array.isArray(value.items) && value.items.every(valid) && (value.nextCursor === undefined ||
    positive(value.nextCursor) && value.nextCursor === value.items.at(-1)?.id && (!cursor || BigInt(value.nextCursor) < BigInt(cursor)));
}

function dividendValues(values: unknown, defaults = false): values is Record<string, string> {
  if (!dividendSettingsValues(values, defaults)) return false;
  return Object.entries(values).every(([name, value]): boolean => {
    if (name === 'dividendEnabled') return true;
    const [whole, fraction = ''] = value.split('.');
    return Number(whole) < maxDividendRatePercent ||
      Number(whole) === maxDividendRatePercent && !/[1-9]/.test(fraction);
  });
}

function dividendTerms(target: string, terms: Record<string, unknown>): boolean {
  const {expectedDividendDay: day, before, resetValues, values = {}, clear = []} = terms;
  if (!positive(target) || terms.botId !== target || !text(terms.username) || !/^[a-zA-Z0-9_]+$/.test(terms.username) ||
    !count(terms.expectedRevision) || !count(terms.expectedDefaultRevision) ||
    !text(day) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString() !== day + 'T00:00:00.000Z' ||
    terms.publication !== undefined || terms.preview !== undefined ||
    !dividendValues(before) || !dividendValues(resetValues, true) || !dividendValues(values) || !Array.isArray(clear)) {
    return false;
  }
  return Object.keys(values).length + clear.length > 0 && new Set(clear).size === clear.length &&
    clear.every((name: unknown): boolean => text(name) && Object.hasOwn(before, name) && !Object.hasOwn(values, name));
}

function adminTerms(kind: string, target: string, v: Record<string, unknown>): boolean {
  if (!text(v.reason)) return false;
  if (kind === setBotDividends) return dividendTerms(target, v);
  if (!positive(v.expectedRevision)) return false;
  switch (kind) {
    case 'approve_publication': case 'return_publication': case 'reject_publication': {
      const post = v.publication;
      if (!positive(target) || v.id !== target || !positive(v.reviewedRevision) ||
        !record(post) || !text(post.authorName) || typeof post.botName !== 'string' || typeof post.username !== 'string') return false;
      const draft = post.draft;
      return record(draft) && text(draft.title) && text(draft.body) && text(draft.category) &&
        [draft.version, draft.details, draft.link].every((field: unknown): boolean => field === undefined || typeof field === 'string');
    }
    case 'approve_listing':
      return v.id === target && text(v.ticker) && count(v.basePriceMinor) && count(v.issuedQuantity);
    case 'reject_listing': case 'return_listing':
      return v.id === target;
    case 'delist_market':
      return v.marketId === target && (v.phase === 'start' || v.phase === 'finish');
    case 'open_market': case 'suspend_market': case 'resume_market':
      return v.marketId === target;
    case 'set_platform_settings': case 'set_fee_rules':
      return (v.values === undefined || record(v.values) && Object.values(v.values).every(text)) &&
        (v.resetValues === undefined || record(v.resetValues) && Object.values(v.resetValues).every(text)) &&
        (v.clear === undefined || Array.isArray(v.clear) && v.clear.every(text)) && !!(v.values || v.clear);
    case 'issue_bc': case 'adjust_bc': {
      const p = v.preview;
      return record(p) && text(v.target) && target === v.target + '/' + (v.ownerId ?? '0') &&
        text(v.amountMinor) && /^-?\d+$/.test(v.amountMinor) && p.amountMinor === v.amountMinor &&
        p.target === v.target && p.ownerId === (v.ownerId ?? '0') &&
        [p.targetBeforeMinor, p.targetAfterMinor, p.reserveMinor, p.reserveAfterMinor, p.supplyMinor, p.supplyAfterMinor]
          .every((amount: unknown): boolean => text(amount) && /^-?\d+$/.test(amount));
    }
    default:
      return false;
  }
}

function validIntent(v: unknown, user: Session['user'], fromHistory = true): v is AgentIntent {
  if (!record(v) || !positive(v.id) || !positive(v.connectionId) || !positive(v.revision) || !text(v.clientId) ||
    !text(v.requestId) || !text(v.kind) || v.userId !== user.id || !text(v.target) || !instant(v.expiresAt) ||
    !text(v.status) || !['pending', 'confirmed', 'declined', 'rejected', 'expired'].includes(v.status) ||
    !record(v.terms) ||
    v.decidedAt !== undefined && !instant(v.decidedAt)) return false;
  if (v.audience === 'admin') {
    return user.roles.includes('admin') && v.terms.requestId === v.requestId && adminTerms(v.kind, v.target, v.terms);
  }
  const q = v.terms;
  const historical = v.status !== 'pending';
  if (v.audience !== 'client' || !validQuote(q, historical) || !q.quoteId || q.quoteId !== v.quoteId ||
    v.kind !== q.side + '_shares' || v.target !== q.marketId) return false;
  if (v.status === 'confirmed' || record(v.result) && v.result.quote !== undefined) {
    return validTradingResult(v.result, {userId: user.id, requestId: v.requestId,
      command: {quote: q, allowSlippage: fromHistory}}, historical && fromHistory) &&
      v.result.status === (v.status === 'confirmed' ? 'confirmed' : 'rejected');
  }
  return true;
}

export function activeFor(agents: AgentConnection[], item: AgentIntent): boolean {
  return agents.some((a: AgentConnection): boolean => !a.revokedAt && a.id === item.connectionId &&
    a.clientId === item.clientId && a.audience === item.audience);
}

export function integrationMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'result_pending') return 'Результат ещё не найден. Проверьте позже. Повторно запрос не отправляем.';
    switch (error.status) {
      case 400: case 422: return 'Проверьте параметры запроса.';
      case 403: case 404: return 'Подключение или поручение недоступно для этого аккаунта.';
      case 409: return 'Условия изменились. Обновите данные и проверьте результат.';
      case 503: return 'Сервис временно недоступен. Попробуйте позже.';
    }
  }
  return 'Не удалось получить данные. Проверьте соединение и попробуйте ещё раз.';
}

export class IntegrationsClient {
  private user: Session['user'] = {id: '', roles: []};
  private pending: Reference[] = [];

  constructor(private readonly api: EconomyClient, private readonly onIntentConfirmed: () => void) {}

  open(user: Session['user']): void {
    this.close();
    this.user = user;
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (!key.startsWith(storagePrefix)) continue;
        try {
          const ref: Reference & {userId: string} = JSON.parse(sessionStorage.getItem(key) ?? '');
          if (ref.userId === user.id && text(ref.kind) && /^[a-f0-9-]{36}$/.test(ref.requestId) &&
            key === storagePrefix + ref.requestId && (ref.botId === undefined || positive(ref.botId)) &&
            (ref.id === undefined || positive(ref.id))) {
            this.pending.push(ref);
            continue;
          }
        } catch {
          // A malformed reference cannot be used to look up a result.
        }
        sessionStorage.removeItem(key);
      }
    } catch {
      // Browser storage can be disabled. Keep reads available.
    }
  }

  updateUser(user: Session['user']): void {
    if (this.user.id === user.id) this.user = user;
    else this.open(user);
  }

  close(): void {
    this.user = {id: '', roles: []};
    this.pending = [];
  }

  get unresolved(): boolean {
    return this.pending.length > 0;
  }

  get references(): readonly Reference[] {
    return this.pending;
  }

  private read<T>(path: string, signal: AbortSignal): Promise<T> {
    return this.api.request<T>(path, 'GET', undefined, {keepSessionOnForbidden: true, signal});
  }

  async authorization(handle: string, signal: AbortSignal): Promise<Authorization> {
    const {authorization: a} = await this.read<{authorization?: Authorization}>(
      agentPath + '?authorization=' + encodeURIComponent(handle), signal);
    if (!a || !text(a.clientId) || !instant(a.expiresAt) || !text(a.redirectUri)) return invalid();
    if (a.audience !== 'client' && !(a.audience === 'admin' && this.user.roles.includes('admin'))) {
      throw new ApiError(403, 'forbidden');
    }
    return a;
  }

  async agents(cursor: string, signal: AbortSignal): Promise<Page<AgentConnection>> {
    const result = await this.read<Page<AgentConnection>>(agentPath + cursorQuery(cursor), signal);
    return page(result, cursor, (a: AgentConnection): boolean => agent(a) && a.ownerId === this.user.id) ? result : invalid();
  }

  async intents(cursor: string, signal: AbortSignal): Promise<Page<AgentIntent>> {
    const clientRequestedAtMs = performance.now();
    const result = await this.read<Page<AgentIntent>>(intentPath + cursorQuery(cursor), signal);
    if (!page(result, cursor, (i: AgentIntent): boolean => validIntent(i, this.user))) return invalid();
    return {...result, items: result.items.map((item: AgentIntent): AgentIntent => ({...item, clientRequestedAtMs}))};
  }

  async intent(id: string, signal: AbortSignal): Promise<{item: AgentIntent; active: boolean}> {
    const clientRequestedAtMs = performance.now();
    const item = await this.read<AgentIntent>(intentPath + '/' + checked(id), signal);
    if (!validIntent(item, this.user) || item.id !== id) return invalid();
    if (item.status !== 'pending') return {item, active: false};
    const connections = await this.connectionsFor([item], signal);
    return {item: {...item, clientRequestedAtMs}, active: activeFor(connections.items, item)};
  }

  // Connections are ordered newest first. A reconnected client has a different ID.
  async connectionsFor(items: AgentIntent[], signal: AbortSignal): Promise<Page<AgentConnection>> {
    const ids = items.filter((i: AgentIntent): boolean => i.status === 'pending').map((i: AgentIntent): bigint => BigInt(i.connectionId));
    const result = await this.agents('', signal);
    while (result.nextCursor && ids.some((id: bigint): boolean => id < BigInt(result.nextCursor!))) {
      const more = await this.agents(result.nextCursor, signal);
      result.items.push(...more.items);
      if (more.nextCursor) result.nextCursor = more.nextCursor;
      else delete result.nextCursor;
    }
    return result;
  }

  async bot(botId: string, signal: AbortSignal): Promise<BotConnections> {
    const result = await this.read<BotConnections>(botPath(botId) + '/connections', signal);
    return page(result, '', (c: BotConnection): boolean => bot(c) && c.ownerId === this.user.id && c.botId === botId) &&
      typeof result.webhooksAvailable === 'boolean' ? result : invalid();
  }

  async inspect(id: string, signal: AbortSignal): Promise<BotConnection> {
    const c = await this.read<BotConnection>('/admin/connections/' + checked(id), signal);
    return bot(c) && c.id === id ? c : invalid();
  }

  async consent(handle: string, a: Authorization): Promise<ConnectionResult> {
    const result = await this.command({kind: 'agent_consent'}, agentPath, 'POST', {authorization: handle});
    if (!('connection' in result) || result.connection.audience !== a.audience ||
      result.connection.clientId !== a.clientId) return invalid();
    if (result.redirectUri) {
      const callback = new URL(result.redirectUri);
      const registered = new URL(a.redirectUri);
      if (!['http:', 'https:'].includes(callback.protocol) || callback.username || callback.password ||
        callback.hash || callback.origin !== registered.origin || callback.pathname !== registered.pathname ||
        !callback.searchParams.get('code')) return invalid();
    }
    return result;
  }

  revoke(a: AgentConnection): Promise<IntegrationResult> {
    return this.command({kind: 'agent_revoke', id: a.id}, agentPath + '/' + checked(a.id) + '/revoke',
      'POST', {expectedRevision: a.revision});
  }

  decide(item: AgentIntent, action: 'confirm' | 'decline'): Promise<IntegrationResult> {
    return this.command({kind: action === 'confirm' ? 'intent_confirm' : 'intent_decline', id: item.id},
      intentPath + '/' + checked(item.id) + '/' + action, 'POST', {expectedRevision: item.revision});
  }

  issue(botId: string, scopes: readonly ApiScope[], current?: BotConnection): Promise<IntegrationResult> {
    return this.command(current ? {kind: 'key_rotate', botId, id: current.id} : {kind: 'key_issue', botId},
      botPath(botId) + '/keys', 'POST', {expectedRevision: current?.revision ?? '0', connectionId: current?.id, scopes});
  }

  update(c: BotConnection, change: {scopes: readonly ApiScope[]} |
    {webhook: {enabled: false} | {enabled: true; url: string; secret: string}} | 'revoke'): Promise<IntegrationResult> {
    const path = botPath(c.botId) + '/connections/' + checked(c.id);
    const ref = {botId: c.botId, id: c.id};
    if (change === 'revoke') return this.command({...ref, kind: 'key_revoke'}, path + '/revoke', 'POST',
      {expectedRevision: c.revision});
    const kind = 'scopes' in change ? 'key_scopes' : change.webhook.enabled ? 'webhook_set' : 'webhook_disable';
    return this.command({...ref, kind}, path, 'PATCH', {expectedRevision: c.revision, ...change});
  }

  private forget(ref: Reference): void {
    this.pending = this.pending.filter((item: Reference): boolean => item !== ref);
    sessionStorage.removeItem(storagePrefix + ref.requestId);
  }

  private result(ref: Reference, result: IntegrationResult, restored: boolean): IntegrationResult {
    if (!this.pending.includes(ref)) throw new ApiError(401, 'expired');
    if (ref.kind === 'intent_confirm' || ref.kind === 'intent_decline') {
      if (!validIntent(result, this.user, restored) || result.id !== ref.id || result.status === 'pending') return invalid();
    } else {
      if (!('connection' in result) || result.kind !== ref.kind || result.requestId !== ref.requestId ||
        !['confirmed', 'rejected'].includes(result.status)) return invalid();
      const c = result.connection;
      if (ref.botId ? !bot(c) || c.botId !== ref.botId : !agent(c)) return invalid();
      if (c.ownerId !== this.user.id || ref.id && c.id !== ref.id) return invalid();
      if (restored || result.status !== 'confirmed') {
        delete result.key;
        delete result.redirectUri;
      }
    }
    this.forget(ref);
    if (!('connection' in result) && result.status === 'confirmed') this.onIntentConfirmed();
    return result;
  }

  private async command(target: Omit<Reference, 'requestId'>, url: string, method: 'POST' | 'PATCH',
    body: object): Promise<IntegrationResult> {
    const ref = {...target, requestId: crypto.randomUUID()};
    // Only the account and lookup identifiers survive a reload. No API key, webhook secret,
    // authorization handle or decision parameters are written to browser storage.
    sessionStorage.setItem(storagePrefix + ref.requestId, JSON.stringify({requestId: ref.requestId, kind: ref.kind,
      ...(ref.id ? {id: ref.id} : {}), ...(ref.botId ? {botId: ref.botId} : {}), userId: this.user.id}));
    this.pending.push(ref);
    try {
      const result = await this.api.request<IntegrationResult>(url, method, {...body, requestId: ref.requestId},
        {keepSessionOnForbidden: true});
      return this.result(ref, result, false);
    } catch (error) {
      // A direct refusal closes the session before the response reaches this client.
      if (error instanceof ApiError && error.status < 500 &&
        (this.pending.includes(ref) || error.status === 401 && error.code === 'unauthorized')) {
        if (error.status === 422 && validIntent(error.details, this.user)) return this.result(ref, error.details, false);
        this.forget(ref);
      }
      if (this.pending.includes(ref)) throw new UnresolvedIntegration(ref.requestId);
      throw error;
    }
  }

  async recover(requestId: string, signal: AbortSignal): Promise<IntegrationResult> {
    const ref = this.pending.find((item: Reference): boolean => item.requestId === requestId);
    if (!ref) return invalid();
    const path = ref.botId ? botPath(ref.botId) + '/connections' : ref.kind.startsWith('intent_') ? intentPath : agentPath;
    try {
      const result = await this.read<IntegrationResult>(path + '?requestId=' + encodeURIComponent(ref.requestId), signal);
      signal.throwIfAborted();
      return this.result(ref, result, true);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw new ApiError(404, 'result_pending');
      throw error;
    }
  }
}
