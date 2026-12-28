export type NewsCategory = 'update' | 'patchnote' | 'announcement' | 'incident' | 'integration' | 'maintenance';
export interface NewsBot { readonly id: string; readonly name: string; readonly username: string }
export interface NewsPublication {
  readonly publicationId: string; readonly botId?: string; readonly revisionId: string;
  readonly category: NewsCategory; readonly authorId: string; readonly authorName: string;
  readonly publishedAt: number; readonly updatedAt: number; readonly source: 'bot' | 'system';
  readonly title: string; readonly summary: string; readonly version?: string; readonly botSummary?: string; readonly portfolioSummary?: string; readonly status: 'published' | 'draft';
}
export interface NewsState {
  readonly status: 'loading' | 'ready' | 'error'; readonly bots: readonly NewsBot[];
  readonly ownerPublications: readonly OwnerPublication[]; readonly publications: readonly NewsPublication[]; readonly revisions: readonly PublicationRevision[]; readonly subscribedBotIds: readonly string[];
}
export type NewsLoadResult = {readonly ok: true} | {readonly ok: false; readonly reason: 'error'};
export type NewsSubscriptionResult = {readonly ok: true; readonly botId: string; readonly subscribed: boolean} |
  {readonly ok: false; readonly reason: 'invalid' | 'storage'};
export type NewsTab = 'all' | 'following' | 'portfolio';
export type NewsCategoryFilter = 'all' | 'patchnotes' | 'events';

export interface PublicationRevision {
  readonly publicationId: string; readonly revisionId: string; readonly version: number;
  readonly authorName: string; readonly createdAt: number; readonly changeSummary: string;
  readonly paragraphs: readonly string[]; readonly heading?: string; readonly bullets?: readonly string[];
  readonly notice?: string;
}
export type PublicationReadResult =
  | {readonly status: 'ready'; readonly publication: NewsPublication; readonly revision: PublicationRevision; readonly history: readonly PublicationRevision[]}
  | {readonly status: 'loading'} | {readonly status: 'unavailable'} | {readonly status: 'error'};

export interface PublicationDraft { readonly category: NewsCategory; readonly title: string; readonly body: string; readonly version?: string; readonly details?: string; readonly link?: string }
export interface OwnerPublication {
  readonly publicationId: string; readonly botId: string; readonly authorId: string; readonly draft: PublicationDraft;
  readonly publishedRevisionId?: string;
  readonly draftRevision?: {readonly draft: PublicationDraft; readonly status: 'draft' | 'review'} | undefined;
  readonly decision?: {readonly reason: string; readonly moderator: string; readonly decidedAt: number};
  readonly revision: number; readonly status: 'draft' | 'review' | 'revision' | 'rejected' | 'published'; readonly updatedAt: number;
}
export type PublicationWriteResult = {readonly ok: true; readonly publication: OwnerPublication} |
  {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};

export interface NewsPage<T> {
  items: T[];
  nextCursor?: string;
}

export interface Subscription {
  botId: string;
  name: string;
  username: string;
  symbol?: string;
}

export interface NewsChannel extends Subscription {
  marketId?: string;
  subscribed: boolean;
}

interface Byline {
  publicationId: string;
  source: 'bot' | 'system';
  botId?: string;
  botName?: string;
  username?: string;
  authorName: string;
  revision: string;
}

export interface NewsArticle extends Byline {
  content: PublicationDraft;
  publishedAt: string;
  symbol?: string;
}

export interface PublicationEvent {
  id: string;
  actorId: string;
  actorName: string;
  kind: 'publication_create' | 'publication_save' | 'publication_submit' |
    'publication_approve' | 'publication_return' | 'publication_reject';
  contentRevision: string;
  content: PublicationDraft;
  reason?: string;
  createdAt: string;
}

export interface PublicationRecord extends Byline {
  authorId: string;
  latestRevision: string;
  activeRevision?: string;
  status: 'draft' | 'in_review' | 'published' | 'changes_requested' | 'rejected';
  draft: PublicationDraft;
  updatedAt: string;
  publishedAt?: string;
  history?: NewsPage<PublicationEvent>;
}

export interface NewsReceipt {
  requestId: string;
  kind: string;
  status: 'confirmed' | 'rejected';
  code: string;
  createdAt: string;
  botId?: string;
  revision?: string;
  review?: import('./owner-contracts').ProfileReview;
  publication?: PublicationRecord;
  subscribed?: boolean;
}
