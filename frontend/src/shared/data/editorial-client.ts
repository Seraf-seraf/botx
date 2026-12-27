import type {EditorialDecision} from './admin-contracts';
import type {NewsPage, NewsReceipt, PublicationDraft, PublicationRecord} from './news-contracts';
import type {RegisteredBot} from './owner-contracts';
import {validateBot, validatePost} from './news-client';
import type {NewsClient} from './news-client';

export class EditorialClient {
  constructor(private readonly news: NewsClient) {}

  async profiles(cursor: string, signal: AbortSignal): Promise<NewsPage<RegisteredBot>> {
    const page = await this.news.page<RegisteredBot>('/admin/bot-profiles', cursor, signal);
    for (const bot of page.items) {
      validateBot(bot);
      if (bot.review?.status !== 'in_review') throw Error('profile');
    }
    return page;
  }

  async publications(cursor: string, signal: AbortSignal): Promise<NewsPage<PublicationRecord>> {
    const page = await this.news.page<PublicationRecord>('/admin/publications', cursor, signal);
    for (const post of page.items) {
      validatePost(post);
      if (post.source !== 'bot' || post.status !== 'in_review') throw Error('queue');
    }
    return page;
  }

  async publication(id: string, cursor: string, signal: AbortSignal): Promise<PublicationRecord> {
    const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
    const post = await this.news.get<PublicationRecord>('/admin/publications/' + id + query, signal);
    validatePost(post);
    if (post.publicationId !== id || post.source !== 'bot' || post.status === 'draft') throw Error('publication');
    return post;
  }

  decideProfile(bot: RegisteredBot, decision: EditorialDecision): Promise<NewsReceipt> {
    return this.news.command('profile_decision', '/admin/bot-profiles/' + bot.botId + '/decision', 'POST',
      {...decision, expectedRevision: bot.revision});
  }

  decidePublication(post: PublicationRecord, decision: EditorialDecision): Promise<NewsReceipt> {
    return this.news.command('publication_' + decision.decision, '/admin/publications/' + post.publicationId + '/decision',
      'POST', {...decision, expectedRevision: post.revision, reviewedRevision: post.latestRevision});
  }

  publish(content: PublicationDraft, reason: string): Promise<NewsReceipt> {
    return this.news.command('system_publish', '/admin/system-news', 'POST', {content, reason});
  }
}
