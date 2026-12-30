import {ApiError} from './economy-client';
import type {EconomyClient, Session} from './economy-client';
import {maxReasonCodePoints} from './content-validation';
import {ownerApplication, positiveId, validateOwnerDraft} from './listing-contracts';
import type {AdminDecision, ListingFilter, ListingPage, ListingReceipt, ListingRecord, OwnerApplication, OwnerListingSource} from './listing-contracts';
import type {ListingDraftInput} from './owner-contracts';
import {tradingStatus} from './pricing-client';
import {count} from './wire-values';

type Scope = 'owner' | 'admin';
type CommandKind = 'create' | 'update' | 'verification' | 'submit' | 'check' | 'decision';
interface Pending {
  requestId: string;
  kind: CommandKind;
  target?: string;
}

const ownerPath = '/owner/listings';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function restore(key: string, scope: Scope): Pending | undefined {
  try {
    const serialized = sessionStorage.getItem(key);
    if (!serialized) return;
    const value: Pending = JSON.parse(serialized);
    if (typeof value.requestId !== 'string' || !uuid.test(value.requestId)) return;
    value.requestId = value.requestId.toLowerCase();
    if (value.kind === 'create') return scope === 'owner' && value.target === undefined ? value : undefined;
    const kinds = scope === 'owner' ? ['update', 'verification', 'submit'] : ['check', 'decision'];
    if (kinds.includes(value.kind) && typeof value.target === 'string' && positiveId(value.target)) return value;
  } catch {
    // A storage failure or malformed key must not interrupt login.
  }
}

export function listingMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'Нет прав на это действие.';
    if (error.status === 404) return 'Заявка не найдена.';
    switch (error.code) {
      case 'payload_too_large': return 'Заявка слишком большая. Сократи текст и отправь ещё раз.';
      case 'stale': return 'Заявка изменилась. Обнови данные.';
      case 'duplicate': return 'Бот или тикер уже используется в другой заявке или листинге.';
      case 'invalid_verification': return 'Проверьте Telegram ID и фактический username бота.';
      case 'identity_mismatch': return 'Этот Telegram ID не совпадает с ранее подтверждённым.';
      case 'invalid_reason': return 'Укажите причину длиной до ' + maxReasonCodePoints + ' символов.';
      case 'invalid_market':
      case 'invalid_ticker':
      case 'overflow': return 'Проверьте тикер, базовую цену и количество акций.';
      case 'invalid_transition': return 'Статус изменился. Обнови данные.';
      case 'invalid_contact': return 'Проверь контакт в Telegram.';
      case 'not_verified': return 'Сначала подтверди управление ботом.';
      case 'idempotency_conflict': return 'Этот запрос уже использован для другого действия.';
    }
    if (error.status < 500) return 'Проверь данные заявки и длину полей.';
  }
  return 'Не удалось получить данные. Проверь соединение и попробуй снова.';
}

/** Authenticated listing transport with one unresolved write per account and scope.
 * The request body is held only by the in-memory replay closure.
 */
export class ListingCommands {
  private account: Session['user'] | undefined;
  private current: Pending | undefined;
  private replay: (() => Promise<ListingReceipt>) | undefined;
  private inFlight: Promise<ListingReceipt> | undefined;

  protected constructor(private readonly api: EconomyClient, readonly scope: Scope) {}

  open(user: Session['user']): void {
    this.close();
    if (this.scope === 'admin' && !user.roles.includes('admin')) return;
    this.account = user;
    this.current = restore(this.storageKey(), this.scope);
  }

  close(): void {
    this.account = undefined;
    this.current = undefined;
    this.replay = undefined;
    this.inFlight = undefined;
  }

  get pending(): Readonly<Pending> | undefined {
    return this.current;
  }

  /** Observe a write or lookup already in progress without starting a retry. */
  get activeRequest(): Promise<ListingReceipt> | undefined {
    return this.inFlight;
  }

  private storageKey(): string {
    if (!this.account) throw new ApiError(this.scope === 'admin' ? 403 : 401, 'forbidden');
    return 'botx.listing.' + this.scope + '.' + this.account.id;
  }

  private async request<T>(path: string, method: string = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
    const account = this.account;
    if (!account) throw new ApiError(this.scope === 'admin' ? 403 : 401, 'forbidden');
    const data = await this.api.request<T>(path, method, body, {keepSessionOnForbidden: true, ...(signal && {signal})});
    if (this.account !== account) throw new ApiError(401, 'expired');
    signal?.throwIfAborted();
    return data;
  }

  private validate(record: ListingRecord, id?: string): void {
    if ((this.scope === 'owner' && record.ownerId !== this.account?.id) || !positiveId(record.ownerId)
      || (id && record.id !== id) || typeof record.id !== 'string' || !positiveId(record.id)
      || typeof record.revision !== 'string' || !positiveId(record.revision)
      || !record.draft || !record.verification || !record.moderation
      || !['draft', 'pending', 'revision', 'approved', 'rejected'].includes(record.status)) {
      throw Error('Unexpected listing');
    }
    if (record.status === 'approved') {
      const market = record.market;
      if (!market || !positiveId(market.id) || market.status !== 'awaiting_open' || market.reserveQuantity !== market.issuedQuantity
        || ![market.basePriceMinor, market.issuedQuantity, market.baseCapitalizationMinor].every(
          (value) => typeof value === 'string' && positiveId(value),
        )) throw Error('Unexpected market');
      const live = record.trading;
      if (live && (!tradingStatus(live.status) || !count(live.reserveQuantity) ||
        BigInt(live.reserveQuantity) > BigInt(market.issuedQuantity) ||
        (live.status !== 'awaiting_open' && !positiveId(live.openingPriceMinor ?? '')))) throw Error('Unexpected trading state');
    }
  }

  async list(cursor?: string, signal?: AbortSignal, filter: ListingFilter = 'all'): Promise<ListingPage> {
    const query = new URLSearchParams();
    if (this.scope === 'admin') query.set('filter', filter);
    if (cursor) query.set('cursor', cursor);
    const path = '/' + this.scope + '/listings' + (query.size ? '?' + query.toString() : '');
    const page = await this.request<ListingPage>(path, 'GET', undefined, signal);
    for (const record of page.items) this.validate(record);
    return page;
  }

  async detail(id: string, signal?: AbortSignal): Promise<ListingRecord> {
    if (!positiveId(id)) throw new ApiError(404, 'not_found');
    const record = await this.request<ListingRecord>('/' + this.scope + '/listings/' + id, 'GET', undefined, signal);
    this.validate(record, id);
    return record;
  }

  private removeStored(key: string, pending: Pending): void {
    if (restore(key, this.scope)?.requestId === pending.requestId) sessionStorage.removeItem(key);
  }

  private clear(pending: Pending): void {
    if (this.current !== pending) throw new ApiError(401, 'expired');
    this.removeStored(this.storageKey(), pending);
    this.current = undefined;
    this.replay = undefined;
  }

  private settle(pending: Pending, receipt: ListingReceipt): ListingReceipt {
    if (receipt.requestId.toLowerCase() !== pending.requestId || !receipt.code) throw Error('Unknown receipt');
    if (receipt.status === 'confirmed') this.validate(receipt.application, pending.target);
    else if (receipt.status !== 'rejected') throw Error('Unknown receipt');
    this.clear(pending);
    return receipt;
  }

  private async reconcile(pending: Pending): Promise<ListingReceipt> {
    try {
      const receipt = await this.request<ListingReceipt>('/listing/requests/' + pending.requestId);
      return this.settle(pending, receipt);
    } catch (error) {
      if (this.current !== pending || !(error instanceof ApiError && error.status === 404) || !this.replay) throw error;
      try {
        return this.settle(pending, await this.replay());
      } catch (failure) {
        // These checks precede any write and depend only on the identical request.
        // A later authorization failure says nothing about the initial write.
        if (this.current === pending && failure instanceof ApiError && (
          (failure.status === 400 && failure.code === 'invalid_request')
          || (failure.status === 413 && failure.code === 'payload_too_large')
          || (failure.status === 415 && failure.code === 'unsupported_media_type')
        )) this.clear(pending);
        throw failure;
      }
    }
  }

  private async run(pending: Pending, initial: boolean): Promise<ListingReceipt> {
    try {
      if (initial && this.replay) {
        const key = this.storageKey();
        try {
          return this.settle(pending, await this.replay());
        } catch (error) {
          if (this.current !== pending) {
            // A direct 401 closes ServerSource before the error reaches this client.
            if (error instanceof ApiError && error.status === 401 && error.code === 'unauthorized') {
              this.removeStored(key, pending);
            }
            throw error;
          }
          if (error instanceof ApiError && error.status < 500) {
            this.clear(pending);
            throw error;
          }
        }
      }
      return await this.reconcile(pending);
    } finally {
      if (!this.current || this.current === pending) this.inFlight = undefined;
    }
  }

  protected command(pending: Pending, path: string, data: object): Promise<ListingReceipt> {
    if (this.current) throw Error('Unresolved listing command');
    if (!uuid.test(pending.requestId) || (pending.target !== undefined && (
      !positiveId(pending.target) || !('expectedRevision' in data)
      || typeof data.expectedRevision !== 'string' || !positiveId(data.expectedRevision)
    ))) {
      throw new ApiError(400, 'invalid');
    }
    pending.requestId = pending.requestId.toLowerCase();
    const body = structuredClone({...data, requestId: pending.requestId});
    sessionStorage.setItem(this.storageKey(), JSON.stringify(pending));
    this.current = pending;
    this.replay = () => this.request(path, pending.kind === 'update' ? 'PATCH' : 'POST', body);
    this.inFlight = this.run(pending, true);
    return this.inFlight;
  }

  recover(): Promise<ListingReceipt> {
    if (!this.current) return Promise.reject(Error('No pending command'));
    return this.inFlight ??= this.run(this.current, false);
  }
}

export class AdminListingClient extends ListingCommands {
  constructor(api: EconomyClient) {
    super(api, 'admin');
  }

  decide(id: string, expectedRevision: string, decision: AdminDecision, requestId: string): Promise<ListingReceipt> {
    const check = decision.decision === 'verified' || decision.decision === 'failed';
    const path = '/admin/listings/' + id + (check ? '/verification' : '/decision');
    return this.command({kind: check ? 'check' : 'decision', target: id, requestId}, path, {...decision, expectedRevision});
  }
}

export class ListingClient extends ListingCommands {
  readonly admin: AdminListingClient;

  constructor(api: EconomyClient) {
    super(api, 'owner');
    this.admin = new AdminListingClient(api);
  }

  override open(user: Session['user']): void {
    super.open(user);
    this.admin.open(user);
  }

  override close(): void {
    super.close();
    this.admin.close();
  }

  save(id: string | null, draft: ListingDraftInput, requestId: string, revision?: string): Promise<ListingReceipt> {
    if (id === null) return this.command({kind: 'create', requestId}, ownerPath, {draft});
    return this.command({kind: 'update', target: id, requestId}, ownerPath + '/' + id, {draft, expectedRevision: revision});
  }

  verify(id: string, contact: string, expectedRevision: string, requestId: string): Promise<ListingReceipt> {
    return this.command({kind: 'verification', target: id, requestId}, ownerPath + '/' + id + '/verification', {contact, expectedRevision});
  }

  submit(id: string, expectedRevision: string, requestId: string): Promise<ListingReceipt> {
    return this.command({kind: 'submit', target: id, requestId}, ownerPath + '/' + id + '/submit', {expectedRevision});
  }
}

/** Adapt server responses for the existing screens, dropping late route updates. */
export function serverOwnerSource(
  client: ListingClient, signal: AbortSignal, update: (next: OwnerApplication) => void,
  unknown: () => void, reloadOwner: () => void,
): OwnerListingSource {
  const refresh = async (id: string): Promise<{ok: true; application: OwnerApplication}> => {
    const application = ownerApplication(await client.detail(id, signal));
    update(application);
    return {ok: true, application};
  };
  const write = async (send: () => Promise<ListingReceipt>): Promise<{ok: true; application: OwnerApplication}> => {
    signal.throwIfAborted();
    try {
      const result = await send();
      signal.throwIfAborted();
      if (result.status === 'rejected') throw new ApiError(422, result.code);
      const application = ownerApplication(result.application);
      update(application);
      return {ok: true, application};
    } catch (error) {
      if (!signal.aborted && client.pending) unknown();
      throw error;
    }
  };
  return {
    server: true,
    validate: validateOwnerDraft,
    reloadOwner,
    saveListingDraft: (id, draft, key, revision) => write(() => client.save(id, draft, key, String(revision))),
    requestBotVerification: (id, contact, key, revision) => write(() => client.verify(id, contact, String(revision), key)),
    checkBotVerification: refresh,
    checkListingStatus: refresh,
    submitListing: (id, revision, key) => write(() => client.submit(id, String(revision), key)),
  };
}
