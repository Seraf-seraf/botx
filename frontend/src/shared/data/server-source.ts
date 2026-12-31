import {DividendsClient} from './dividends-client';
import {EditorialClient} from './editorial-client';
import {IntegrationsClient} from './integrations-client';
import {NewsClient} from './news-client';
import type {PersonalReceipt} from './contracts';
import {PaymentsClient} from './payments-client';
import type {PendingDebit} from './wallet-commands';
import {TransfersClient} from './transfers-client';
import type {PaymentAction, PaymentOutcome, TransferAction, TransferOutcome} from './wallet-contracts';
import {TradingClient} from './trading-client';
import type {TradingCommand, TradingOutcome} from './trading-client';
import {PricingClient} from './pricing-client';
import {RatingClient} from './rating-client';
import {ListingClient} from './listing-client';
import {ApiError, EconomyClient} from './economy-client';
import type {Wallet, Receipt, Session} from './economy-client';

interface State {
  user?: Session['user'];
  wallet?: Wallet | undefined;
  busy: boolean;
  pending: boolean;
  error?: string;
  expired?: boolean;
  recovered?: Receipt | undefined;
  tradeRecovery?: boolean;
  tradeBusy?: boolean;
  transferBusy?: boolean;
  transferCorrection?: {debit: PendingDebit; reason: unknown} | undefined;
  paymentBusy?: boolean;
  paymentRecovery?: boolean | 'restore';
  transferRecovery?: boolean | 'restore';
  latestReceipt?: PersonalReceipt;
}

function isTemporarySessionStartFailure(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof TypeError || error instanceof SyntaxError) return true;
  return error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export class ServerSource {
  private state: State = {busy: false, pending: false};
  private readonly listeners = new Set<() => void>();
  private started: Promise<void> | undefined;
  private generation = 0;
  private pendingKey = '';
  private replay: (() => Promise<Receipt>) | undefined;
  readonly api = new EconomyClient(() => this.close(), (user) => this.onSessionUser(user));
  readonly integrations = new IntegrationsClient(this.api, (): void => this.refreshAfterTransaction());
  readonly listing = new ListingClient(this.api);
  readonly news = new NewsClient(this.api);
  readonly editorial = new EditorialClient(this.news);
  readonly pricing = new PricingClient(this.api);
  readonly rating = new RatingClient(this.api);
  readonly dividends = new DividendsClient(this.api);
  readonly payments = new PaymentsClient(this.api);
  readonly transfers = new TransfersClient(this.api);
  readonly trading = new TradingClient(this.api);
  constructor(private readonly initData: string) {}
  snapshot = (): State => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private update(values: Partial<State>): void {
    if (this.state.expired) return;
    this.state = {...this.state, ...values};
    for (const fn of this.listeners) fn();
  }
  private onSessionUser(user: Session['user']): void {
    const current = this.state.user;
    if (!current) return;
    if (current.id !== user.id) {
      this.close();
      return;
    }
    const previousRoles = [...current.roles].sort();
    const nextRoles = [...user.roles].sort();
    const rolesChanged = previousRoles.length !== nextRoles.length ||
      previousRoles.some((role, index) => role !== nextRoles[index]);
    if (rolesChanged) {
      this.integrations.updateUser(user);
      this.listing.admin.open(user);
    }
    if (rolesChanged || current.username !== user.username) this.update({user});
  }
  private close(): void {
    this.generation++;
    this.integrations.close();
    this.listing.close();
    this.news.close();
    this.trading.close();
    this.transfers.close();
    this.payments.close();
    this.rating.close();
    this.api.clear();
    this.state = {expired: true, busy: false, pending: false};
    this.replay = undefined;
    for (const fn of this.listeners) fn();
  }
  async logout(): Promise<void> {
    try {
      await this.api.request('/auth/session', 'DELETE');
    } finally {
      this.close();
    }
  }
  start(): Promise<void> {
    return (this.started ??= this.open());
  }
  retryStart(): Promise<void> {
    if (this.state.expired || this.state.user || !this.state.error) return this.started ?? Promise.resolve();
    this.update({error: ''});
    this.started = undefined;
    return this.start();
  }
  private storageKey(): string {
    return 'botx.pending.' + this.state.user?.id;
  }
  private async open(): Promise<void> {
    if (!this.initData) {
      this.close();
      return;
    }
    let user: Session['user'];
    try {
      user = await this.api.login(this.initData);
    } catch (error: unknown) {
      if (isTemporarySessionStartFailure(error)) {
        this.update({error: 'Не удалось войти. Проверьте соединение и повторите попытку.'});
      } else {
        this.close();
      }
      return;
    }
    try {
      this.integrations.open(user);
      this.listing.open(user);
      this.news.open(user);
      this.trading.open(user);
      this.transfers.open(user);
      this.payments.open(user);
      this.rating.open(user);
      this.update({user, tradeRecovery: this.trading.unresolved, transferRecovery: this.transfers.unresolved && 'restore',
        paymentRecovery: this.payments.unresolved && 'restore'});
      this.pendingKey = sessionStorage.getItem(this.storageKey()) ?? '';
      if (this.pendingKey) {
        this.update({pending: true});
        await this.recover();
        return;
      }
      await this.refresh();
      if (this.state.wallet && !this.state.wallet.granted) await this.grant();
    } catch {
      if (!this.state.user) this.close();
      else this.update({error: 'Не удалось получить результат. Проверьте соединение.'});
    }
  }
  async refresh(): Promise<void> {
    const generation = ++this.generation;
    try {
      const wallet = await this.api.request<Wallet>('/wallet');
      if (generation === this.generation) this.update({wallet, error: ''});
    } catch {
      if (generation === this.generation) this.update({error: 'Баланс не обновлён.'});
    }
  }
  get balancePending(): boolean {
    return Boolean(this.transfers.pendingTransfer()) || this.payments.references[0]?.debit?.sender.kind === 'user' ||
      Boolean(this.trading.pendingQuote) || this.integrations.references.some(({kind}) => kind === 'intent_confirm');
  }
  private refreshAfterTransaction(): void {
    // A receipt confirms the operation, but the cached wallet predates it.
    this.update({wallet: undefined, error: ''});
    void this.refresh();
  }
  async transfer(command?: TransferAction | {retryId: string}, recoveryId?: string): Promise<TransferOutcome> {
    if (!this.state.user || this.state.transferBusy) throw Error('pending');
    const retry = command && 'retryId' in command
      ? this.transfers.references.find(({requestId}) => requestId === command.retryId) : undefined;
    this.update({transferBusy: true, transferCorrection: undefined});
    try {
      const result = !command ? await this.transfers.recover(recoveryId) :
        'retryId' in command ? await this.transfers.retry(command.retryId) : await this.transfers.submit(command);
      if (result.kind === 'transfer' && result.status === 'confirmed') this.refreshAfterTransaction();
      return result;
    } catch (error: unknown) {
      const transferCorrection = retry?.debit && !this.transfers.unresolved ? {debit: retry.debit, reason: error} : undefined;
      this.update({transferRecovery: this.transfers.unresolved, transferCorrection});
      throw error;
    } finally {
      this.update({transferBusy: false});
    }
  }

  showTransferRecovery(transferRecovery: boolean): void {
    this.update({transferRecovery, transferCorrection: undefined});
  }

  async payment(command?: PaymentAction | {retryId: string}): Promise<PaymentOutcome> {
    if (!this.state.user || this.state.paymentBusy) throw Error('pending');
    this.update({paymentBusy: true});
    try {
      const result = !command ? await this.payments.recover() :
        'retryId' in command ? await this.payments.retry(command.retryId) : await this.payments.submit(command);
      if ('quote' in result && result.status === 'confirmed') this.refreshAfterTransaction();
      return result;
    } catch (error: unknown) {
      this.update({paymentRecovery: this.payments.unresolved});
      throw error;
    } finally {
      this.update({paymentBusy: false});
    }
  }

  showPaymentRecovery(paymentRecovery: boolean): void {
    this.update({paymentRecovery});
  }

  async trade(command?: TradingCommand): Promise<TradingOutcome> {
    if (!this.state.user || this.state.tradeBusy) throw Error('pending');
    this.update({tradeBusy: true});
    try {
      const result = command ? await this.trading.submit(command) : await this.trading.recover();
      if (result.kind === 'trade' && result.receipt) {
        this.update({latestReceipt: result.receipt});
        this.refreshAfterTransaction();
      }
      return result;
    } catch (error: unknown) {
      this.update({tradeRecovery: this.trading.unresolved});
      throw error;
    } finally {
      this.update({tradeBusy: false});
    }
  }

  showTradeRecovery(tradeRecovery: boolean): void {
    this.update({tradeRecovery});
  }

  async grant(): Promise<void> {
    if (this.state.pending) {
      await this.recover();
      return;
    }
    if (this.state.busy || this.state.wallet?.granted) return;
    await this.command('/wallet/initial-grant', {});
  }
  private async settle(r: Receipt): Promise<Receipt> {
    if (r.requestId !== this.pendingKey || !['confirmed', 'rejected'].includes(r.status)) throw Error('unknown');
    sessionStorage.removeItem(this.storageKey());
    this.pendingKey = '';
    this.replay = undefined;
    this.update({pending: false, error: ''});
    await this.refresh();
    return r;
  }
  get pendingRequestId(): string | undefined {
    return this.state.pending ? this.pendingKey : undefined;
  }
  private async reconcile(): Promise<Receipt> {
    try {
      return await this.api.request<Receipt>('/requests/' + encodeURIComponent(this.pendingKey));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && this.replay) return this.replay();
      throw e;
    }
  }
  async recover(): Promise<void> {
    if (!this.pendingKey || this.state.busy) return;
    this.update({busy: true});
    try {
      const recovered = await this.settle(await this.reconcile());
      this.update({recovered});
    } catch {
      await this.refresh();
      this.update({error: 'Результат пока неизвестен. Проверьте операцию ещё раз.'});
    } finally {
      this.update({busy: false});
    }
  }
  async command(path: string, body: object, method = 'POST'): Promise<Receipt> {
    if (this.state.busy || this.pendingKey || !this.state.user) throw Error('pending');
    const requestId = crypto.randomUUID();
    const storageKey = this.storageKey();
    sessionStorage.setItem(storageKey, requestId);
    this.pendingKey = requestId;
    this.update({busy: true, pending: true, error: '', recovered: undefined});
    const send = (): Promise<Receipt> => this.api.request(path, method, {...body, requestId});
    this.replay = send;
    try {
      let result: Receipt;
      try {
        result = await send();
      } catch (e) {
        // A session change can discard a response even after the command committed.
        if (e instanceof ApiError && e.code === 'expired') throw e;
        if (e instanceof ApiError && e.status < 500) {
          if (sessionStorage.getItem(storageKey) === requestId) sessionStorage.removeItem(storageKey);
          this.pendingKey = '';
          this.replay = undefined;
          this.update({pending: false, error: 'Запрос отклонён. Проверьте данные и права.'});
          throw e;
        }
        result = await this.reconcile();
      }
      return await this.settle(result);
    } finally {
      this.update({busy: false});
    }
  }
}
