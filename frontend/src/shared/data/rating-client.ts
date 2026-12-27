import type {AdminVote, VoteModerationResult, VotePage} from './admin-contracts';
import type {OwnVote} from './contracts';
import {ApiError} from './economy-client';
import type {EconomyClient, Session} from './economy-client';
import {count, instant, record, validMarketId as id} from './pricing-client';

const storageKey = 'botx.pending.rating';
const maxVotes = 20;
const minVoteValue = 1;
const maxVoteValue = 5;
export type ModerationKind = 'exclude_vote' | 'revoke_restriction' | 'exclude_deleted';
export type RatingAction =
  | {kind: 'set_vote'; marketId: string; expectedRevision: string; value: number; previousValue: number | undefined}
  | {kind: ModerationKind; vote: AdminVote; reason: string};

export interface RatingResult {
  requestId: string;
  kind: RatingAction['kind'];
  status: 'confirmed' | 'rejected';
  createdAt: string;
  code?: string;
  vote?: OwnVote;
  moderation?: VoteModerationResult;
}

// Only the live submission knows the vote that the player replaced.
export interface RatingReceipt extends RatingResult {
  previousValue: number | undefined;
}

interface Pending {
  reference: string;
  requestId: string;
  action?: RatingAction;
}

function invalid(): never {
  throw new Error('Invalid rating response');
}

function voteValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minVoteValue && value <= maxVoteValue;
}

function own(value: unknown): value is OwnVote {
  return record(value) && id(value.marketId) && count(value.revision) && typeof value.blocked === 'boolean' &&
    (value.id === undefined || id(value.id)) && (value.updatedAt === undefined || instant(value.updatedAt)) &&
    (value.deleted === undefined || typeof value.deleted === 'boolean' && (!value.deleted || value.blocked)) &&
    (value.blocked ? value.value === undefined && typeof value.reason === 'string' :
      value.value === undefined || voteValue(value.value));
}

function adminVote(value: unknown): value is AdminVote {
  return record(value) && id(value.id) && id(value.revision) && id(value.userId) && id(value.userRevision) &&
    id(value.telegramId) && id(value.marketId) && typeof value.ticker === 'string' && count(value.n) &&
    voteValue(value.value) && instant(value.updatedAt) && (value.username === undefined || typeof value.username === 'string') &&
    (value.reason === undefined || typeof value.reason === 'string') &&
    (value.status === 'active' || value.status === 'excluded' || value.status === 'deleted' ||
      value.status === 'blocked' && id(value.restrictionId));
}

function result(value: unknown, pending: Pending): value is RatingResult {
  if (!record(value) || value.requestId !== pending.requestId || !instant(value.createdAt)) return false;
  const {kind, vote, moderation} = value;
  const {action} = pending;
  if (action && action.kind !== kind) return false;
  if (kind !== 'set_vote' && kind !== 'exclude_vote' && kind !== 'exclude_deleted' && kind !== 'revoke_restriction') return false;
  if (value.status === 'rejected') return typeof value.code === 'string';
  if (value.status !== 'confirmed') return false;
  if (kind === 'set_vote') return own(vote) && voteValue(vote.value) &&
    (!action || action.kind === 'set_vote' && vote.marketId === action.marketId && vote.value === action.value);
  if (!record(moderation) || !id(moderation.userId) || !count(moderation.excluded)) return false;
  if (action && (action.kind === 'set_vote' || action.vote.userId !== moderation.userId)) return false;
  return kind === 'exclude_deleted' || (id(moderation.voteId) && id(moderation.marketId) && count(moderation.n) &&
    (!action || action.vote.id === moderation.voteId && action.vote.marketId === moderation.marketId));
}

export class RatingClient {
  private userId = '';
  private pending: Pending | undefined;

  constructor(private readonly api: EconomyClient) {}

  open(user: Session['user']): void {
    this.close();
    this.userId = user.id;
    try {
      const reference = sessionStorage.getItem(storageKey);
      if (!reference) return;
      const marker: unknown = JSON.parse(reference);
      if (record(marker) && marker.userId === user.id && typeof marker.requestId === 'string' &&
        /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(marker.requestId)) {
        this.pending = {reference, requestId: marker.requestId};
      } else sessionStorage.removeItem(storageKey);
    } catch {
      // Reading the markets remains available when session storage is disabled.
    }
  }

  close(): void {
    this.pending = undefined;
    this.userId = '';
  }

  get unresolved(): boolean {
    return !!this.pending;
  }

  async own(marketId: string, signal: AbortSignal): Promise<OwnVote> {
    if (!id(marketId)) invalid();
    const value = await this.api.request('/markets/' + marketId + '/vote', 'GET', undefined, {signal, keepSessionOnForbidden: true});
    if (!own(value) || value.marketId !== marketId) invalid();
    return value;
  }

  async votes(filters: URLSearchParams, signal: AbortSignal): Promise<VotePage> {
    const path = '/admin/votes' + (filters.size ? '?' + filters : '');
    const value = await this.api.request(path, 'GET', undefined, {signal, keepSessionOnForbidden: true});
    if (!record(value) || !Array.isArray(value.items) || value.items.length > maxVotes || !value.items.every(adminVote)) invalid();
    const {items, nextCursor} = value;
    if (items.some((item: AdminVote): boolean => (filters.has('voteId') && filters.get('voteId') !== item.id) ||
      (filters.has('marketId') && filters.get('marketId') !== item.marketId) ||
      (filters.has('userId') && filters.get('userId') !== item.userId) ||
      (filters.has('status') && filters.get('status') !== item.status))) invalid();
    if (nextCursor === undefined) return {items};
    if (!id(nextCursor) || nextCursor !== items.at(-1)?.id || nextCursor === filters.get('cursor')) invalid();
    return {items, nextCursor};
  }

  private clear(pending: Pending): void {
    if (sessionStorage.getItem(storageKey) === pending.reference) sessionStorage.removeItem(storageKey);
    if (this.pending === pending) this.pending = undefined;
  }

  private settle(value: unknown, pending: Pending): RatingReceipt {
    if (this.pending !== pending || !result(value, pending)) invalid();
    const previousValue = value.status === 'confirmed' && pending.action?.kind === 'set_vote' ?
      pending.action.previousValue : undefined;
    this.clear(pending);
    return {...value, previousValue};
  }

  private async send(pending: Pending): Promise<RatingReceipt> {
    const {action, requestId} = pending;
    if (!action || pending !== this.pending) invalid();
    const options = {keepSessionOnForbidden: true};
    if (action.kind === 'set_vote') {
      const body = {requestId, expectedRevision: action.expectedRevision, value: action.value};
      return this.settle(await this.api.request('/markets/' + action.marketId + '/vote', 'PUT', body, options), pending);
    }
    const {kind, vote, reason} = action;
    const path = kind === 'exclude_vote' ? '/admin/votes/' + vote.id + '/exclude' :
      kind === 'revoke_restriction' ? '/admin/vote-restrictions/' + vote.restrictionId + '/revoke' :
      '/admin/users/' + vote.userId + '/exclude-deleted-votes';
    const expectedRevision = kind === 'exclude_deleted' ? vote.userRevision : vote.revision;
    return this.settle(await this.api.request(path, 'POST', {requestId, expectedRevision, reason, confirmed: true}, options), pending);
  }

  async submit(action: RatingAction, requestId: string): Promise<RatingReceipt> {
    if (this.unresolved || !this.userId) invalid();
    const reference = JSON.stringify({userId: this.userId, requestId});
    sessionStorage.setItem(storageKey, reference);
    const pending = {reference, requestId, action: structuredClone(action)};
    this.pending = pending;
    try {
      return await this.send(pending);
    } catch (error: unknown) {
      // A direct 401 closes the client before this catch. A 401 on a later
      // lookup or replay cannot disprove the initial write.
      if (error instanceof ApiError && error.status < 500 &&
        (this.pending === pending || error.status === 401 && error.code === 'unauthorized')) {
        this.clear(pending);
        throw error;
      }
      if (pending !== this.pending) throw error;
      return this.recover();
    }
  }

  async recover(): Promise<RatingReceipt> {
    const pending = this.pending;
    if (!pending) invalid();
    try {
      const path = '/rating/requests/' + pending.requestId;
      return this.settle(await this.api.request(path, 'GET', undefined, {keepSessionOnForbidden: true}), pending);
    } catch (error: unknown) {
      // Only the live session has the exact parameters. A stored reference permits a lookup only.
      if (error instanceof ApiError && error.status === 404 && pending.action) return this.send(pending);
      throw error;
    }
  }
}
