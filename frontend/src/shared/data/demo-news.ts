import type {AppSnapshot} from './contracts';
import type {NewsCategoryFilter, NewsPublication, NewsState, NewsTab, PublicationReadResult} from './news-contracts';

export function selectNews(snapshot: AppSnapshot, tab: NewsTab, botIds: readonly string[] = [], category: NewsCategoryFilter = 'all'): readonly NewsPublication[] {
  return snapshot.news.publications.filter((item) => item.status === 'published' &&
    (!botIds.length || item.botId !== undefined && botIds.includes(item.botId)) &&
    (tab === 'all' || item.botId !== undefined && (tab === 'following' ? snapshot.news.subscribedBotIds.includes(item.botId) : snapshot.quotes.some((quote) => quote.symbol === item.botId && snapshot.holdings[quote.symbol]?.quantity))) &&
    (category === 'all' || category === 'patchnotes' && item.category === 'patchnote' ||
      category === 'events' && (item.category === 'announcement' || item.category === 'incident')));
}

export function newsSubscriptions(value: unknown, fallback: readonly string[], bots: NewsState['bots']): readonly string[] {
  if (!value || typeof value !== 'object' || !('subscribedBotIds' in value) || !Array.isArray(value.subscribedBotIds) ||
    !value.subscribedBotIds.every((id: unknown) => typeof id === 'string' && bots.some((bot) => bot.id === id))) return fallback;
  return [...new Set(value.subscribedBotIds)] as string[];
}

export function readPublication(news: NewsState, publicationId: string, revisionId: string): PublicationReadResult {
  if (news.status !== 'ready') return {status: news.status};
  const publication = news.publications.find((item) => item.publicationId === publicationId && item.status === 'published');
  const history = news.revisions.filter((item) => item.publicationId === publicationId).sort((a, b) => b.version - a.version);
  const revision = history.find((item) => item.revisionId === revisionId);
  return publication && revision ? {status: 'ready', publication, revision, history} : {status: 'unavailable'};
}

export function validPublicationDraft(value: unknown): value is import('./news-contracts').PublicationDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Record<string, unknown>;
  return ['update', 'patchnote', 'announcement', 'incident', 'maintenance', 'integration'].includes(String(draft.category)) &&
    typeof draft.title === 'string' && typeof draft.body === 'string' && (draft.version === undefined || typeof draft.version === 'string');
}

export function ownerPublications(value: unknown, fallback: readonly import('./news-contracts').OwnerPublication[]): readonly import('./news-contracts').OwnerPublication[] {
  if (!value || typeof value !== 'object' || !('publications' in value) || !Array.isArray(value.publications)) return fallback;
  const saved = value.publications.filter((item: unknown): item is import('./news-contracts').OwnerPublication => {
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    return typeof record.publicationId === 'string' && typeof record.botId === 'string' && typeof record.authorId === 'string' &&
      validPublicationDraft(record.draft) && Number.isSafeInteger(record.revision) && typeof record.updatedAt === 'number' &&
      ['draft', 'review', 'revision', 'rejected', 'published'].includes(String(record.status));
  });
  return [...saved, ...fallback.filter((item) => item.publishedRevisionId && !saved.some((entry) => entry.publicationId === item.publicationId))];
}
