import {ApiError} from './economy-client';
import {maxReasonCodePoints} from './content-validation';
import type {EconomyClient, Session} from './economy-client';
import type {NewsArticle, NewsChannel, NewsPage, NewsReceipt, PublicationDraft, PublicationRecord} from './news-contracts';
import type {BotProfile, OwnedBot, RegisteredBot} from './owner-contracts';
import {count, instant, positiveInt64 as validId, record} from './wire-values';

const storageKey = 'botx.pending.news';
const options = {keepSessionOnForbidden: true};

interface NewsReference {
  requestId: string;
  kind: string;
}

interface Pending extends NewsReference {
  key: string;
  reference: string;
  path?: string;
  busy?: boolean;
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

function validateChannel(channel: NewsChannel): void {
  if (!validId(channel.botId) || typeof channel.name !== 'string' || typeof channel.username !== 'string' ||
      typeof channel.subscribed !== 'boolean' || (channel.marketId !== undefined && !validId(channel.marketId))) {
    throw Error('news channel');
  }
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
    if (error.code === 'invalid_reason') return `Укажите причину решения от 1 до ${maxReasonCodePoints} символов.`;
    if (error.status < 500) return 'Действие недоступно. Проверьте данные.';
  }
  return 'Не удалось получить данные. Проверьте соединение и повторите попытку.';
}

export class NewsClient {
  private userId = '';
  private pending: Pending[] = [];

  constructor(private readonly api: EconomyClient) {}

  open(user: Session['user']): void {
    this.close();
    this.userId = user.id;
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key === storageKey || key.startsWith(storageKey + '.')) this.restore(key);
      }
    } catch {
      // Reads are still available when session storage is disabled.
    }
  }

  private restore(key: string): void {
    const reference = sessionStorage.getItem(key);
    if (!reference) return;
    let marker: unknown;
    try {
      marker = JSON.parse(reference);
    } catch {
      sessionStorage.removeItem(key);
      return;
    }
    if (record(marker) && marker.userId === this.userId && typeof marker.kind === 'string' &&
      typeof marker.requestId === 'string' && /^[a-f0-9-]{36}$/.test(marker.requestId) &&
      (key === storageKey || key === storageKey + '.' + marker.requestId)) {
      this.pending.push({key, reference, requestId: marker.requestId, kind: marker.kind});
    } else sessionStorage.removeItem(key);
  }

  close(): void {
    this.pending = [];
    this.userId = '';
  }

  get unresolved(): boolean {
    return this.pending.length > 0;
  }

  get references(): NewsReference[] {
    return this.pending.map(({requestId, kind}: Pending): NewsReference => ({requestId, kind}));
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

  async channels(term: string, cursor: string, signal: AbortSignal): Promise<NewsPage<NewsChannel>> {
    const search = term ? new URLSearchParams({search: term}).toString() : '';
    const page = await this.page<NewsChannel>('/news/bots', cursor, signal, search);
    page.items.forEach(validateChannel);
    return page;
  }

  async channel(botId: string, signal: AbortSignal): Promise<NewsChannel> {
    if (!validId(botId)) throw Error('bot id');
    const channel = await this.get<NewsChannel>('/news/bots/' + botId, signal);
    validateChannel(channel);
    if (channel.botId !== botId) throw Error('news channel');
    return channel;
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
    if (sessionStorage.getItem(pending.key) === pending.reference) sessionStorage.removeItem(pending.key);
    this.pending = this.pending.filter((item: Pending): boolean => item !== pending);
  }

  private settle(pending: Pending, receipt: NewsReceipt): NewsReceipt {
    if (!this.pending.includes(pending) || receipt.requestId !== pending.requestId || receipt.kind !== pending.kind ||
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

  private async lookup(pending: Pending): Promise<NewsReceipt> {
    try {
      const receipt = await this.api.request<NewsReceipt>('/news/requests/' + pending.requestId, 'GET', undefined, options);
      return this.settle(pending, receipt);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404 || !this.pending.includes(pending) || !pending.send) throw error;
      // Only a live command retains the exact body. A later loss of rights cannot disprove the first write.
      try {
        return this.settle(pending, await pending.send());
      } catch (failure) {
        if (failure instanceof ApiError && [400, 413, 415].includes(failure.status)) this.clear(pending);
        throw failure;
      }
    }
  }

  async recover(requestId?: string): Promise<NewsReceipt> {
    const pending = requestId ? this.pending.find((item: Pending): boolean => item.requestId === requestId) : this.pending[0];
    if (!pending || pending.busy) throw Error('pending');
    pending.busy = true;
    try {
      return await this.lookup(pending);
    } finally {
      pending.busy = false;
    }
  }

  async command(kind: string, path: string, method: string, data: object): Promise<NewsReceipt> {
    if (!this.userId || this.pending.some((item: Pending): boolean => item.kind === kind && item.path === path)) {
      throw Error('pending');
    }
    const requestId = crypto.randomUUID();
    const body = structuredClone({...data, requestId});
    // Independent actions must not replace an earlier, still inconclusive receipt.
    const key = this.unresolved ? storageKey + '.' + requestId : storageKey;
    const reference = JSON.stringify({userId: this.userId, requestId, kind});
    sessionStorage.setItem(key, reference);
    const send = (): Promise<NewsReceipt> => this.api.request(path, method, body, options);
    const pending = {key, reference, requestId, kind, path, send, busy: true};
    this.pending.unshift(pending);
    try {
      return this.settle(pending, await send());
    } catch (error) {
      // A direct 401 closes the session before the refusal reaches this client.
      if (error instanceof ApiError && error.status < 500 && (this.pending.includes(pending) ||
        error.status === 401 && error.code === 'unauthorized')) {
        this.clear(pending);
        throw error;
      }
      if (!this.pending.includes(pending)) throw error;
      return await this.lookup(pending);
    } finally {
      pending.busy = false;
    }
  }
}

export interface NewsAction {
  client: NewsClient;
  busy: boolean;
  run: (request: () => Promise<NewsReceipt>, accepted: (result: NewsReceipt) => void) => void;
}
