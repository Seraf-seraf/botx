import type {WalletResultHeader} from './contracts';
import {ApiError} from './economy-client';
import type {EconomyClient, Session} from './economy-client';
import type {Invoice, WalletTerms} from './wallet-contracts';
import {invalidWalletData} from './wallet-response';
import {positiveInt64, record} from './wire-values';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function restrictsAccess(kind: string): boolean {
  return kind === 'permission_pause' || kind === 'permission_revoke' || kind === 'permission_admin_revoke';
}

export type PendingDebit = Pick<WalletTerms, 'sender' | 'recipient' | 'amountMinor'> & {
  totalMinor?: string;
  message?: string;
  invoice?: Pick<Invoice, 'id' | 'providerUsername' | 'purpose' | 'expiresAt'>;
};

export interface WalletReference {
  kind: string;
  requestId: string;
  debit: PendingDebit | undefined;
  retryable: boolean;
}

interface Pending<R> {
  storageKey: string;
  reference: string;
  requestId: string;
  kind: string;
  debit?: PendingDebit;
  retryable?: boolean;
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
    private readonly permissionBelongsTo?: (result: R, userId: string, botId: string) => boolean,
  ) {}

  get unresolved(): boolean {
    return this.pending.length > 0;
  }

  get restored(): boolean {
    return this.unresolved && !this.pending[0]?.send;
  }

  get references(): WalletReference[] {
    return this.pending.map(({kind, requestId, debit, retryable = false}: Pending<R>): WalletReference =>
      ({kind, requestId, debit, retryable}));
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
      this.removeMarker(storageKey, reference);
      return;
    }
    if (!record(marker) || marker.userId !== this.userId || typeof marker.requestId !== 'string' ||
        !uuid.test(marker.requestId) || typeof marker.kind !== 'string' || !this.kinds.includes(marker.kind) ||
        storageKey !== this.storageKey && (!restrictsAccess(marker.kind) ||
          storageKey !== this.storageKey + '.revoke.' + marker.requestId)) {
      this.removeMarker(storageKey, reference);
      return;
    }
    const {kind, requestId, botId} = marker;
    const command: Pending<R> = {storageKey, reference, kind, requestId};
    if (kind === 'permission_pause' || kind === 'permission_resume') {
      const belongsTo = this.permissionBelongsTo;
      if (!positiveInt64(botId) || !belongsTo) {
        this.removeMarker(storageKey, reference);
        return;
      }
      command.matches = (value: R): boolean => belongsTo(value, this.userId, botId);
    }
    this.pending.unshift(command);
  }

  close(): void {
    this.userId = '';
    this.pending = [];
  }

  private removeMarker(storageKey: string, reference: string): void {
    if (sessionStorage.getItem(storageKey) === reference) sessionStorage.removeItem(storageKey);
  }

  private clear(command: Pending<R>): void {
    this.removeMarker(command.storageKey, command.reference);
    this.pending = this.pending.filter((item: Pending<R>): boolean => item !== command);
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
    const command = requestId ? this.pending.find((item: Pending<R>): boolean => item.requestId === requestId) : this.pending[0];
    if (!command) invalidWalletData();
    const path = ['transfer', 'reward', 'payment'].includes(command.kind) ? '/requests/' : '/payments/requests/';
    command.retryable = false;
    try {
      return this.finish(await this.read(path + command.requestId), command);
    } catch (error: unknown) {
      // A lookup can race a delayed command. Keep its key even on a genuine miss.
      command.retryable = Boolean(command.send && error instanceof ApiError &&
        error.status === 404 && error.code === 'not_found');
      throw error;
    }
  }

  async retry(requestId: string): Promise<R> {
    const command = this.pending.find((item: Pending<R>): boolean => item.requestId === requestId);
    if (!command?.retryable || !command.send) invalidWalletData();
    command.retryable = false;
    if (command.debit?.invoice && Date.parse(command.debit.invoice.expiresAt) <= Date.now()) invalidWalletData();
    try {
      return this.finish(await command.send(), command);
    } catch (failure: unknown) {
      // Only a deterministic rejection of the identical body rules out execution.
      if (failure instanceof ApiError && (
        failure.status === 400 && failure.code === 'invalid_request' ||
        failure.status === 413 && failure.code === 'payload_too_large' ||
        failure.status === 415 && failure.code === 'unsupported_media_type'
      )) this.clear(command);
      throw failure;
    }
  }

  protected read(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.api.request(path, 'GET', undefined, {keepSessionOnForbidden: true, ...(signal ? {signal} : {})});
  }
}
