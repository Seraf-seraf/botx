import {ApiError} from './economy-client';
import type {EconomyClient, Session} from './economy-client';
import type {NewsArticle, NewsPage, NewsReceipt, PublicationDraft, PublicationRecord, Subscription} from './news-contracts';
import type {BotProfile, OwnedBot, RegisteredBot} from './owner-contracts';
import {count, instant, record, validMarketId as validId} from './pricing-client';

const storageKey = 'botx.pending.news';
const options = {keepSessionOnForbidden: true};

interface Pending {
  requestId: string;
  kind: string;
  send?: () => Promise<NewsReceipt>;
}

export function validateBot(bot: OwnedBot): void {
  if ('botId' in bot) {
    if (!validId(bot.botId) || !validId(bot.revision) || !bot.profile ||
      bot.issue && (!validId(bot.issue.marketId) || !count(bot.issue.basePriceMinor) || !count(bot.issue.issuedQuantity))) {
      throw Error('bot');
    }
  } else if (!validId(bot.application?.id)) throw Error('application');
}

export function validatePost(post: PublicationRecord | NewsArticle): void {
  if (!validId(post.publicationId) || !validId(post.revision) ||
    post.source !== 'system' && (post.source !== 'bot' || !validId(post.botId))) throw Error('publication');
  if ('draft' in post) {
    if (!post.draft || !validId(post.latestRevision) || !instant(post.updatedAt)) throw Error('revision');
  } else if (!post.content || !instant(post.publishedAt)) throw Error('article');
}

function query(cursor: string, search = ''): string {
  const params = new URLSearchParams(search);
  if (cursor) params.set('cursor', cursor);
  return params.size ? '?' + params.toString() : '';
}

export function newsMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403 || error.status === 404) return 'Материал недоступен. Проверьте права доступа.';
    if (error.status === 409) return 'Данные изменились. Откройте актуальную версию.';
    if (error.code === 'invalid_profile') return 'Проверьте описание, категорию и ссылку.';
    if (error.code === 'invalid_content') return 'Проверьте заголовок, текст, версию и ссылку.';
    if (error.code === 'invalid_reason') return 'Укажите причину решения.';
    if (error.status < 500) return 'Действие недоступно. Проверьте данные.';
  }
  return 'Не удалось получить данные. Проверьте соединение и повторите попытку.';
}

export class NewsClient {
  private userId = '';
  private pending: Pending | undefined;
  private running = false;

  constructor(private readonly api: EconomyClient) {}

  open(user: Session['user']): void {
    this.close();
    this.userId = user.id;
    try {
      const marker: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
      if (record(marker) && marker.userId === user.id && typeof marker.kind === 'string' &&
        typeof marker.requestId === 'string' && /^[a-f0-9-]{36}$/.test(marker.requestId)) {
        this.pending = {requestId: marker.requestId, kind: marker.kind};
      } else sessionStorage.removeItem(storageKey);
    } catch {
      // Reads are still available when session storage is disabled.
    }
  }

  close(): void {
    this.pending = undefined;
    this.userId = '';
    this.running = false;
  }

  get unresolved(): boolean {
    return !!this.pending;
  }

  get<T>(path: string, signal: AbortSignal): Promise<T> {
    return this.api.request(path, 'GET', undefined, {...options, signal});
  }

  async page<T>(path: string, cursor: string, signal: AbortSignal, search = ''): Promise<NewsPage<T>> {
    const page = await this.get<NewsPage<T>>(path + query(cursor, search), signal);
    if (!Array.isArray(page.items) || page.nextCursor !== undefined &&
      (typeof page.nextCursor !== 'string' || page.nextCursor === cursor)) throw Error('page');
    return page;
  }

  async bots(cursor: string, signal: AbortSignal): Promise<NewsPage<OwnedBot>> {
    const page = await this.page<OwnedBot>('/owner/bots', cursor, signal);
    page.items.forEach(validateBot);
    return page;
  }

  async bot(id: string, signal: AbortSignal): Promise<RegisteredBot> {
    const bot = await this.get<RegisteredBot>('/owner/bots/' + id, signal);
    validateBot(bot);
    if (bot.botId !== id) throw Error('bot');
    return bot;
  }

  async posts(id: string, cursor: string, signal: AbortSignal): Promise<NewsPage<PublicationRecord>> {
    const page = await this.page<PublicationRecord>('/owner/bots/' + id + '/publications', cursor, signal);
    for (const post of page.items) {
      validatePost(post);
      if (post.botId !== id) throw Error('bot');
    }
    return page;
  }

  async post(botId: string, id: string, cursor: string, signal: AbortSignal): Promise<PublicationRecord> {
    const post = await this.get<PublicationRecord>('/owner/publications/' + id + query(cursor), signal);
    validatePost(post);
    if (post.publicationId !== id || post.botId !== botId) throw new ApiError(404, 'not_found');
    return post;
  }

  async articles(path: string, search: string, cursor: string, signal: AbortSignal): Promise<NewsPage<NewsArticle>> {
    const page = await this.page<NewsArticle>(path, cursor, signal, search);
    page.items.forEach(validatePost);
    return page;
  }

  async article(id: string, signal: AbortSignal): Promise<NewsArticle> {
    const post = await this.get<NewsArticle>('/news/' + id, signal);
    validatePost(post);
    if (post.publicationId !== id) throw Error('article');
    return post;
  }

  async subscribed(botId: string, signal: AbortSignal): Promise<boolean> {
    let cursor = '';
    do {
      const page = await this.page<Subscription>('/me/subscriptions', cursor, signal);
      if (page.items.some((item: Subscription): boolean => item.botId === botId)) return true;
      cursor = page.nextCursor ?? '';
    } while (cursor);
    return false;
  }

  subscribe(botId: string, subscribe: boolean): Promise<NewsReceipt> {
    return this.command('subscription_set', '/me/subscriptions/' + botId, subscribe ? 'PUT' : 'DELETE', {});
  }

  submitProfile(bot: RegisteredBot, profile: BotProfile): Promise<NewsReceipt> {
    return this.command('profile_submit', '/owner/bots/' + bot.botId + '/profile', 'PATCH',
      {expectedRevision: bot.revision, profile});
  }

  save(botId: string, content: PublicationDraft, post?: PublicationRecord): Promise<NewsReceipt> {
    if (post) return this.command('publication_save', '/owner/publications/' + post.publicationId, 'PATCH',
      {expectedRevision: post.revision, content});
    return this.command('publication_create', '/owner/bots/' + botId + '/publications', 'POST', {content});
  }

  submit(post: PublicationRecord): Promise<NewsReceipt> {
    return this.command('publication_submit', '/owner/publications/' + post.publicationId + '/submit', 'POST',
      {expectedRevision: post.revision});
  }

  private clear(pending: Pending): void {
    if (pending !== this.pending) return;
    this.pending = undefined;
    sessionStorage.removeItem(storageKey);
  }

  private settle(pending: Pending, receipt: NewsReceipt): NewsReceipt {
    if (pending !== this.pending || receipt.requestId !== pending.requestId || receipt.kind !== pending.kind ||
      !instant(receipt.createdAt) || !['confirmed', 'rejected'].includes(receipt.status)) throw Error('receipt');
    if (receipt.status === 'confirmed') {
      if (pending.kind === 'subscription_set') {
        if (!validId(receipt.botId) || typeof receipt.subscribed !== 'boolean') throw Error('subscription');
      } else if (pending.kind.startsWith('profile_')) {
        if (!validId(receipt.botId) || !receipt.review) throw Error('profile');
      } else {
        if (!receipt.publication) throw Error('publication');
        validatePost(receipt.publication);
      }
    }
    this.clear(pending);
    if (receipt.status === 'rejected') throw new ApiError(receipt.code === 'stale' ? 409 : 422, receipt.code);
    return receipt;
  }

  private async send(pending: Pending): Promise<NewsReceipt> {
    if (!pending.send || pending !== this.pending) throw Error('unknown');
    try {
      return this.settle(pending, await pending.send());
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) this.clear(pending);
      throw error;
    }
  }

  private async lookup(pending: Pending): Promise<NewsReceipt> {
    try {
      const receipt = await this.api.request<NewsReceipt>('/news/requests/' + pending.requestId, 'GET', undefined, options);
      return this.settle(pending, receipt);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && pending.send) return this.send(pending);
      throw error;
    }
  }

  async recover(): Promise<NewsReceipt> {
    if (this.running || !this.pending) throw Error('pending');
    this.running = true;
    try {
      return await this.lookup(this.pending);
    } finally {
      this.running = false;
    }
  }

  async command(kind: string, path: string, method: string, data: object): Promise<NewsReceipt> {
    if (this.pending || this.running || !this.userId) throw Error('pending');
    const requestId = crypto.randomUUID();
    const body = structuredClone({...data, requestId});
    // Only the account-scoped receipt reference survives a reload. Never replay a reconstructed draft.
    sessionStorage.setItem(storageKey, JSON.stringify({userId: this.userId, requestId, kind}));
    const pending: Pending = {requestId, kind, send: (): Promise<NewsReceipt> => this.api.request(path, method, body, options)};
    this.pending = pending;
    this.running = true;
    try {
      return await this.send(pending);
    } catch (error) {
      if (pending !== this.pending) throw error;
      return await this.lookup(pending);
    } finally {
      this.running = false;
    }
  }
}

export interface NewsAction {
  client: NewsClient;
  busy: boolean;
  run: (request: () => Promise<NewsReceipt>, accepted: (result: NewsReceipt) => void) => void;
}
