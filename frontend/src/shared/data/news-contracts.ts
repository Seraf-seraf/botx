import type {Symbol} from './contracts';

export type NewsCategory = 'patchnote' | 'announcement' | 'incident' | 'integration' | 'maintenance';
export interface NewsBot { readonly id: Symbol; readonly name: string; readonly username: string }
export interface NewsPublication {
  readonly publicationId: string; readonly botId?: Symbol; readonly revisionId: string;
  readonly category: NewsCategory; readonly authorId: string; readonly authorName: string;
  readonly publishedAt: number; readonly updatedAt: number; readonly source: 'bot' | 'system';
  readonly title: string; readonly summary: string; readonly version?: string; readonly botSummary?: string; readonly portfolioSummary?: string; readonly status: 'published' | 'draft';
}
export interface NewsState {
  readonly status: 'loading' | 'ready' | 'error'; readonly bots: readonly NewsBot[];
  readonly ownerPublications: readonly OwnerPublication[]; readonly publications: readonly NewsPublication[]; readonly revisions: readonly PublicationRevision[]; readonly subscribedBotIds: readonly Symbol[];
}
export type NewsLoadResult = {readonly ok: true} | {readonly ok: false; readonly reason: 'error'};
export type NewsSubscriptionResult = {readonly ok: true; readonly botId: Symbol; readonly subscribed: boolean} |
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

export interface PublicationDraft { readonly category: NewsCategory | 'update'; readonly title: string; readonly body: string; readonly version?: string }
export interface OwnerPublication {
  readonly publicationId: string; readonly botId: string; readonly authorId: string; readonly draft: PublicationDraft;
  readonly publishedRevisionId?: string;
  readonly draftRevision?: {readonly draft: PublicationDraft; readonly status: 'draft' | 'review'} | undefined;
  readonly decision?: {readonly reason: string; readonly moderator: string; readonly decidedAt: number};
  readonly revision: number; readonly status: 'draft' | 'review' | 'revision' | 'rejected' | 'published'; readonly updatedAt: number;
}
export type PublicationWriteResult = {readonly ok: true; readonly publication: OwnerPublication} |
  {readonly ok: false; readonly reason: 'invalid' | 'denied' | 'conflict' | 'storage'};
