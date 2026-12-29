import type {WalletPageData, WalletRecipient, WalletRef, WalletResultHeader} from './contracts';
import {ApiError} from './economy-client';
import type {EconomyClient, Session} from './economy-client';
import {count, instant, record, validMarketId as id} from './pricing-client';
import type {
  BotBalance, BotPermission, BotPermissions, Invoice, PermissionEvent, PermissionReceipt,
  TransferAction, TransferOutcome, WalletEntry, WalletQuote, WalletReceipt, WalletTerms,
} from './wallet-contracts';

const permissionsPath = '/me/transfer-permissions';
const adminPath = '/admin/transfer-permissions';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function invalidWalletData(): never {
  throw new Error('Invalid wallet response');
}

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
  const match = /^(0|[1-9]\d{0,16})(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) return;
  const amount = String(BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0')));
  return id(amount) ? amount : undefined;
}

export function walletRef(v: unknown): v is WalletRef {
  return record(v) && id(v.id) && (v.kind === 'user' || v.kind === 'bot');
}

export function sameWallet(a: WalletRef, b: WalletRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

export function botBalance(v: unknown): v is BotBalance {
  return record(v) && id(v.botId) && typeof v.username === 'string' && count(v.revision) &&
    count(v.availableMinor) && count(v.lockedMinor);
}

export function walletPage<T>(v: unknown, valid: (item: unknown) => item is T, cursor: string): v is WalletPageData<T> {
  return record(v) && Array.isArray(v.items) && v.items.length <= 20 && v.items.every(valid) &&
    (v.nextCursor === undefined || v.items.length > 0 && id(v.nextCursor) && v.nextCursor !== cursor);
}

// The settings API preserves the exact decimal string, including leading zeroes.
export function walletRate(value: unknown): value is string {
  return typeof value === 'string' && /^(?:\d+(?:\.\d+)?|-0+(?:\.0+)?)$/.test(value);
}

// Show the ledger's half-up fee in minor units. The server rechecks the rate on debit.
export function walletFee(amountMinor: string, rate: string): string {
  const [whole, fraction = ''] = rate.split('.');
  const divisor = 100n * 10n ** BigInt(fraction.length);
  return String((BigInt(amountMinor) * BigInt(whole! + fraction) + divisor / 2n) / divisor);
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
  if (!['transfer', 'reward', 'payment'].includes(v.kind)) return v.transfer === undefined;
  const t = v.transfer;
  return terms(t) && priced(t) && (v.amountMinor === t.amountMinor || v.amountMinor === '-' + t.totalMinor);
}

function permission(v: unknown): v is BotPermission {
  return record(v) && id(v.userId) && id(v.botId) && typeof v.username === 'string' && instant(v.updatedAt) &&
    count(v.budgetMinor) && count(v.perTransferMinor) && count(v.spentMinor) && count(v.remainingMinor) &&
    BigInt(v.budgetMinor) === BigInt(v.spentMinor) + BigInt(v.remainingMinor) &&
    (v.status === '' ? v.id === '0' && v.revision === '0' :
      (v.status === 'active' || v.status === 'paused' || v.status === 'revoked') && id(v.id) && id(v.revision));
}

export function walletHeader(v: unknown): v is WalletResultHeader {
  return record(v) && instant(v.createdAt) && typeof v.kind === 'string' && typeof v.requestId === 'string' &&
    (v.status === 'confirmed' ? v.code === undefined : v.status === 'rejected' && typeof v.code === 'string' && !!v.code);
}

export function walletReceipt(v: unknown): v is WalletReceipt {
  return record(v) && walletHeader(v) && (v.kind === 'payment' || v.kind === 'transfer' || v.kind === 'reward') &&
    walletQuote(v.quote) && (v.status === 'confirmed' ? id(v.operationId) && !v.quote.code : v.operationId === undefined);
}

function permissionReceipt(v: unknown): v is PermissionReceipt {
  if (!record(v) || !walletHeader(v) || !permission(v.permission)) return false;
  if (v.kind === 'permission_pause') return v.status === 'rejected' || v.permission.status === 'paused';
  if (v.kind === 'permission_resume') return v.status === 'rejected' || v.permission.status === 'active';
  return (v.kind === 'permission_grant' || v.kind === 'permission_update' || v.kind === 'permission_revoke' ||
    v.kind === 'permission_admin_revoke') && (v.status === 'rejected' || !!v.permission.status);
}

function restrictsAccess(kind: string): boolean {
  return kind === 'permission_pause' || kind === 'permission_revoke' || kind === 'permission_admin_revoke';
}

export type PendingDebit = Pick<WalletTerms, 'sender' | 'recipient' | 'amountMinor'> & {
  totalMinor?: string;
  invoice?: Pick<Invoice, 'id' | 'providerUsername' | 'purpose'>;
};

interface Pending<R> {
  storageKey: string;
  reference: string;
  requestId: string;
  kind: string;
  debit?: PendingDebit;
  send?: () => Promise<unknown>;
  matches?: (result: R) => boolean;
}

// Pause and resume also retain the bot ID for receipt validation. The
// immutable request body for a 404 replay lives in the active session only.
export class WalletCommands<R extends WalletResultHeader> {
  private pending: Pending<R>[] = [];
  protected userId = '';

  constructor(
    protected readonly api: EconomyClient,
    private readonly storageKey: string,
    private readonly kinds: readonly string[],
    private readonly validate: (v: unknown) => v is R,
  ) {}

  get unresolved(): boolean {
    return this.pending.length > 0;
  }

  get restored(): boolean {
    return this.unresolved && !this.pending[0]?.send;
  }

  get references(): {kind: string; requestId: string; debit: PendingDebit | undefined}[] {
    return this.pending.map(({kind, requestId, debit}) => ({kind, requestId, debit}));
  }

  open(user: Session['user']): void {
    this.close();
    this.userId = user.id;
    try {
      this.restore(this.storageKey);
      const prefix = this.storageKey + '.revoke.';
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith(prefix)) this.restore(key);
      }
    } catch {
      // Read-only screens remain available when storage is disabled.
    }
  }

  private restore(storageKey: string): void {
    const reference = sessionStorage.getItem(storageKey);
    if (!reference) return;
    let marker: unknown;
    try {
      marker = JSON.parse(reference);
    } catch {
      sessionStorage.removeItem(storageKey);
      return;
    }
    if (record(marker) && marker.userId === this.userId && typeof marker.requestId === 'string' &&
        uuid.test(marker.requestId) && typeof marker.kind === 'string' && this.kinds.includes(marker.kind) &&
        (storageKey === this.storageKey || restrictsAccess(marker.kind) &&
          storageKey === this.storageKey + '.revoke.' + marker.requestId)) {
      const command: Pending<R> = {storageKey, reference, kind: marker.kind, requestId: marker.requestId};
      if (marker.kind === 'permission_pause' || marker.kind === 'permission_resume') {
        const {botId} = marker;
        if (!id(botId)) {
          sessionStorage.removeItem(storageKey);
          return;
        }
        command.matches = (value: R): boolean => permissionReceipt(value) &&
          value.permission.userId === this.userId && value.permission.botId === botId;
      }
      this.pending.unshift(command);
    } else sessionStorage.removeItem(storageKey);
  }

  close(): void {
    this.userId = '';
    this.pending = [];
  }

  private clear(command: Pending<R>): void {
    if (sessionStorage.getItem(command.storageKey) === command.reference) sessionStorage.removeItem(command.storageKey);
    this.pending = this.pending.filter((item): boolean => item !== command);
  }

  private finish(value: unknown, command: Pending<R>): R {
    if (!this.pending.includes(command) || !this.validate(value) || value.requestId !== command.requestId ||
        value.kind !== command.kind || command.matches && !command.matches(value)) invalidWalletData();
    this.clear(command);
    return value;
  }

  protected async execute(
    kind: R['kind'], method: string, path: string, input: object, matches: (result: R) => boolean,
    details?: PendingDebit | {botId: string},
  ): Promise<R> {
    if (!this.userId || this.unresolved && !restrictsAccess(kind)) invalidWalletData();
    const requestId = crypto.randomUUID();
    const botId = details && 'botId' in details ? details.botId : undefined;
    const reference = JSON.stringify({userId: this.userId, requestId, kind, botId});
    const body = structuredClone({...input, requestId});
    // Pausing and revoking must not replace the unresolved debit's key.
    const storageKey = this.unresolved ? this.storageKey + '.revoke.' + requestId : this.storageKey;
    sessionStorage.setItem(storageKey, reference);
    const send = (): Promise<unknown> => this.api.request(path, method, body, {keepSessionOnForbidden: true});
    const command: Pending<R> = {storageKey, requestId, reference, kind, send, matches};
    // Display details belong to the live session, never to the stored marker.
    if (details && 'sender' in details) command.debit = structuredClone(details);
    this.pending.unshift(command);
    try {
      return this.finish(await send(), command);
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status < 500 && (this.pending.includes(command) ||
          error.status === 401 && error.code === 'unauthorized')) {
        this.clear(command);
        throw error;
      }
      if (!this.pending.includes(command)) throw error;
      return this.recover(requestId);
    }
  }

  async recover(requestId?: string): Promise<R> {
    const command = requestId ? this.pending.find((item): boolean => item.requestId === requestId) : this.pending[0];
    if (!command) invalidWalletData();
    const path = ['transfer', 'reward', 'payment'].includes(command.kind) ? '/requests/' : '/payments/requests/';
    try {
      return this.finish(await this.read(path + command.requestId), command);
    } catch (error: unknown) {
      if (!(error instanceof ApiError) || error.status !== 404 || !this.pending.includes(command) || !command.send) throw error;
      try {
        return this.finish(await command.send(), command);
      } catch (failure: unknown) {
        // These deterministic format errors reject the same body before execution.
        // Auth changes, storage errors or another lost reply leave the outcome unknown.
        if (failure instanceof ApiError && (
          failure.status === 400 && failure.code === 'invalid_request' ||
          failure.status === 413 && failure.code === 'payload_too_large' ||
          failure.status === 415 && failure.code === 'unsupported_media_type'
        )) this.clear(command);
        throw failure;
      }
    }
  }

  protected read(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.api.request(path, 'GET', undefined, {keepSessionOnForbidden: true, ...(signal ? {signal} : {})});
  }
}

export class TransfersClient extends WalletCommands<TransferOutcome> {
  constructor(api: EconomyClient) {
    super(api, 'botx.pending.transfers',
      ['transfer', 'permission_grant', 'permission_update', 'permission_pause', 'permission_resume',
        'permission_revoke', 'permission_admin_revoke'],
      (v: unknown): v is TransferOutcome => permissionReceipt(v) || walletReceipt(v) && v.kind === 'transfer');
  }

  pendingTransfer(botId = ''): PendingDebit | undefined {
    const debit = this.references.find(({kind}) => kind === 'transfer')?.debit;
    const wallet: WalletRef = botId ? {kind: 'bot', id: botId} : {kind: 'user', id: this.userId};
    return debit && sameWallet(debit.sender, wallet) ? debit : undefined;
  }

  async recipients(query: string, cursor: string, signal: AbortSignal): Promise<WalletPageData<WalletRecipient>> {
    const params = new URLSearchParams({q: query});
    if (cursor) params.set('cursor', cursor);
    const page = await this.read('/recipients?' + params, signal);
    const valid = (item: unknown): item is WalletRecipient =>
      record(item) && walletRef(item) && typeof item.username === 'string';
    if (!record(page) || !Array.isArray(page.items) || page.items.length > 20 || !page.items.every(valid)) invalidWalletData();
    if (page.nextCursor === undefined) return {items: page.items};
    const last = page.items.at(-1);
    if (!last || page.nextCursor !== last.id + ':' + last.kind || page.nextCursor === cursor) invalidWalletData();
    return {items: page.items, nextCursor: page.nextCursor};
  }

  async bot(botId: string, signal: AbortSignal): Promise<BotBalance> {
    if (!id(botId)) invalidWalletData();
    const value = await this.read('/owner/bots/' + botId + '/wallet', signal);
    if (!botBalance(value) || value.botId !== botId) invalidWalletData();
    return value;
  }

  async quote(
    recipient: WalletRef, amountMinor: string, rawMessage: string, botId: string, signal: AbortSignal,
  ): Promise<WalletQuote> {
    const message = trimWalletText(rawMessage);
    const sender: WalletRef = botId ? {kind: 'bot', id: botId} : {kind: 'user', id: this.userId};
    const body = {recipient, amountMinor, message, ...(botId ? {sourceBotId: botId} : {})};
    let value: unknown;
    try {
      value = await this.api.request('/transfers/quote', 'POST', body, {signal, keepSessionOnForbidden: true});
    } catch (error: unknown) {
      if (!(error instanceof ApiError) || error.status !== 422) throw error;
      value = error.details;
    }
    if (!walletQuote(value) || !sameWallet(value.recipient, recipient) || !sameWallet(value.sender, sender) ||
        value.amountMinor !== amountMinor || value.message !== message) invalidWalletData();
    return value;
  }

  submit(action: TransferAction): Promise<TransferOutcome> {
    const {kind} = action;
    if (kind === 'transfer') {
      const {recipient, sender, amountMinor, message, confirmation} = action.quote;
      if (!confirmation || action.quote.code) invalidWalletData();
      const body = {recipient, amountMinor, message, confirmation, confirmed: true,
        ...(sender.kind === 'bot' ? {sourceBotId: sender.id} : {})};
      return this.execute(kind, 'POST', '/transfers', body, (r: TransferOutcome): boolean =>
        'quote' in r && sameWallet(r.quote.recipient, recipient) && sameWallet(r.quote.sender, sender) &&
        r.quote.amountMinor === amountMinor && r.quote.message === message &&
        (r.status === 'rejected' || r.quote.confirmation === confirmation),
      {sender, recipient, amountMinor, totalMinor: action.quote.totalMinor});
    }
    const {expectedRevision} = action;
    if (kind === 'permission_admin_revoke') {
      return this.execute(kind, 'POST', adminPath + '/' + action.id + '/revoke', {expectedRevision, reason: action.reason},
        (r: TransferOutcome): boolean => 'permission' in r && r.permission.id === action.id);
    }
    const path = permissionsPath + '/' + action.botId;
    const matches = (r: TransferOutcome): boolean => 'permission' in r && r.permission.botId === action.botId &&
      r.permission.userId === this.userId;
    if (kind === 'permission_revoke') return this.execute(kind, 'DELETE', path, {expectedRevision}, matches);
    if ('perTransferMinor' in action) {
      return this.execute(kind, 'PUT', path, {
        action: kind === 'permission_grant' ? 'grant' : 'update',
        expectedRevision, perTransferMinor: action.perTransferMinor, budgetMinor: action.budgetMinor,
      }, matches);
    }
    return this.execute(kind, 'PUT', path, {
      action: kind === 'permission_pause' ? 'pause' : 'resume', expectedRevision,
    }, matches, {botId: action.botId});
  }

  async permissions(admin: boolean, cursor: string, signal: AbortSignal): Promise<BotPermissions> {
    const path = admin ? adminPath : permissionsPath;
    const page = await this.read(path + (cursor ? '?cursor=' + cursor : ''), signal);
    if (!record(page) || !walletPage(page, permission, cursor) || !count(page.total) || !count(page.active) ||
        !walletRate(page.transferRate) || typeof page.transferEnabled !== 'boolean' ||
        page.items.some((p: BotPermission): boolean => !p.status || !admin && p.userId !== this.userId)) invalidWalletData();
    return {...page, total: page.total, active: page.active, transferRate: page.transferRate, transferEnabled: page.transferEnabled};
  }

  async audit(permissionId: string, cursor: string, signal: AbortSignal): Promise<WalletPageData<PermissionEvent>> {
    const path = '/admin/economy/audit?scope=permissions&permissionId=' + permissionId + (cursor ? '&cursor=' + cursor : '');
    const page = await this.read(path, signal);
    const event = (v: unknown): v is PermissionEvent => record(v) && id(v.id) && id(v.actorId) &&
      v.permissionId === permissionId && instant(v.createdAt) && typeof v.reason === 'string' &&
      permission(v.previous) && permissionReceipt(v.result) && v.result.permission.id === permissionId;
    if (!walletPage(page, event, cursor)) invalidWalletData();
    return page;
  }

  private belongsTo(entry: WalletEntry, botId: string): boolean {
    if (!entry.transfer) return true;
    const owner = entry.amountMinor.startsWith('-') ? entry.transfer.sender : entry.transfer.recipient;
    return botId ? owner.kind === 'bot' && owner.id === botId : owner.kind === 'user' && owner.id === this.userId;
  }

  async history(
    botId: string, kind: string, direction: string, cursor: string, signal: AbortSignal,
  ): Promise<WalletPageData<WalletEntry>> {
    const params = new URLSearchParams();
    if (botId) params.set('botId', botId);
    if (kind) params.set('kind', kind);
    if (direction) params.set('direction', direction);
    if (cursor) params.set('cursor', cursor);
    const page = await this.read('/wallet/history' + (params.size ? '?' + params : ''), signal);
    if (!walletPage(page, walletEntry, cursor) ||
        !page.items.every((entry: WalletEntry): boolean => this.belongsTo(entry, botId))) invalidWalletData();
    return page;
  }

  async receipt(operationId: string, botId: string, signal: AbortSignal): Promise<WalletEntry> {
    if (!id(operationId)) invalidWalletData();
    const value = await this.read('/operations/' + operationId + (botId ? '?botId=' + botId : ''), signal);
    if (!walletEntry(value) || value.operationId !== operationId || !this.belongsTo(value, botId)) invalidWalletData();
    return value;
  }
}
