import {descriptionError, exceedsLength, linkError, linkLengthError} from './content-validation';
import {minorUnits} from './wallet-values';
import type {ListingApplication, TradingStatus} from './contracts';
import type {
  BotVerification, ListingDraftErrors, ListingDraftInput, ListingDraftResult, ManagementVerification,
  OwnerBot, OwnerState,
} from './owner-contracts';

/** Integer amounts and revisions cross the API boundary as decimal strings. */
export interface ListingTerms {
  ticker: string;
  basePriceMinor: string;
  baseCapitalizationMinor: string;
  issuedQuantity: string;
  reserveQuantity?: string;
}

export interface ListingMarket extends ListingTerms {
  id: string;
  status: 'awaiting_open';
  reserveQuantity: string;
}

export interface ListingEvent {
  actorId?: string;
  roles?: string[];
  requestId?: string;
  previousStatus?: string;
  previousVerification?: ManagementVerification;
  parameters?: {market?: ListingMarket; botId?: string; telegramBotId?: string; username?: string};
  id: string;
  kind: string;
  revision: string;
  status: string;
  verification: ManagementVerification;
  reason?: string;
  createdAt: string;
}

export interface ListingRecord {
  id: string;
  ownerId: string;
  botId?: string;
  telegramBotId?: string;
  revision: string;
  status: 'draft' | 'revision' | 'pending' | 'rejected' | 'approved';
  draft: ListingDraftInput;
  verification: {
    status: ManagementVerification;
    requestedAt?: string;
    decidedAt?: string;
    reason?: string;
  };
  moderation: {reason?: string};
  updatedAt: string;
  market?: ListingMarket;
  trading?: {
    status: TradingStatus;
    reserveQuantity: string;
    openingPriceMinor?: string;
  };
  events?: ListingEvent[];
}

export interface ListingPage {
  items: ListingRecord[];
  nextCursor?: string;
}

export type ListingReceipt =
  | {requestId: string; status: 'confirmed'; code: 'ok'; application: ListingRecord}
  | {requestId: string; status: 'rejected'; code: string};

/** Fields used by the shared demo and server owner screens. */
export interface OwnerApplication extends Omit<ListingApplication, 'revision' | 'verification' | 'ticker'> {
  botId?: string;
  revision?: string | number;
  verification?: Omit<BotVerification, 'requestId'> & {requestId?: string};
  terms?: ListingTerms;
  marketId?: string;
  trading?: ListingRecord['trading'];
}

export interface OwnerCard extends Pick<OwnerBot, 'name' | 'username' | 'applicationId' | 'balanceMinor' | 'publicationCount' | 'updatedAt'> {
  botId?: string;
  symbol?: string;
}

export interface ListingDashboard {
  status: OwnerState['status'];
  bots: readonly OwnerCard[];
  applications: readonly OwnerApplication[];
}

type OwnerResult = {ok: true; application: OwnerApplication} | {ok: false; reason: string};
type SaveResult = {ok: true; application: OwnerApplication} | Exclude<ListingDraftResult, {ok: true}>;

/** No wallet, trading or demo directory access is required by these screens. */
export interface OwnerListingSource {
  server?: boolean;
  validate(input: ListingDraftInput): ListingDraftErrors;
  reloadOwner(): void;
  saveListingDraft(id: string | null, draft: ListingDraftInput, key: string, revision?: string | number): Promise<SaveResult>;
  requestBotVerification(id: string, contact: string, key: string, revision?: string | number): Promise<{ok: boolean}>;
  checkBotVerification(id: string, key?: string): Promise<{ok: boolean}>;
  submitListing(id: string, revision: string | number, key: string): Promise<OwnerResult>;
  checkListingStatus(id: string): Promise<OwnerResult>;
}

export function ownerApplication(record: ListingRecord): OwnerApplication {
  const {id, draft, verification, moderation, events = []} = record;
  const latest = [...events].reverse();
  const submitted = latest.find((event) => event.kind === 'submitted');
  const decision = latest.find((event) => ['approved', 'rejected', 'returned'].includes(event.kind));
  return {
    id, draft, ownerId: record.ownerId, revision: record.revision, status: record.status,
    ...(record.botId && {botId: record.botId}),
    name: draft.name,
    username: draft.username && !draft.username.startsWith('@') ? '@' + draft.username : draft.username,
    applicationNumber: '№' + id,
    managementVerification: verification.status,
    ...(verification.status !== 'unverified' && verification.requestedAt ? {verification: {
      status: verification.status,
      contact: draft.contact ?? '',
      requestedAt: Date.parse(verification.requestedAt),
      ...(verification.decidedAt && {checkedAt: Date.parse(verification.decidedAt)}),
      ...(verification.reason && {reason: verification.reason}),
    }} : {}),
    ...(submitted && {submittedAt: Date.parse(submitted.createdAt)}),
    ...(decision && {decisionAt: Date.parse(decision.createdAt)}),
    ...(moderation.reason && {reason: moderation.reason}),
    ...(record.market && {terms: record.market, marketId: record.market.id, trading: record.trading}),
  };
}

export function ownerDashboard(items: ListingRecord[]): ListingDashboard {
  const applications = items.map(ownerApplication);
  const bots = items.map((record, index) => ({
    applicationId: record.id,
    name: record.draft.name,
    username: applications[index]!.username,
    updatedAt: Date.parse(record.updatedAt),
    ...(record.botId && {botId: record.botId}),
    ...(record.market && {symbol: record.market.ticker}),
  }));
  return {status: 'ready', applications, bots};
}

const maxNameCodePoints = 256;
const maxContactCodePoints = 256;
const maxCommentCodePoints = 1024;
const maxUsernameCharacters = 64;
const usernamePattern = /^[a-zA-Z0-9_]+$/;

export function verificationErrors(contact: string, comment: string): ListingDraftErrors {
  const errors: ListingDraftErrors = {};
  if (exceedsLength(contact, maxContactCodePoints)) errors.contact = `Сократите контакт до ${maxContactCodePoints} символов`;
  if (exceedsLength(comment, maxCommentCodePoints)) {
    errors.verificationComment = `Сократите комментарий до ${maxCommentCodePoints} символов`;
  }
  return errors;
}

// Incomplete drafts can be saved. Only strip @ when the server will also normalize the username.
export function draftLengthErrors(input: ListingDraftInput): ListingDraftErrors {
  const errors = verificationErrors(input.contact ?? '', input.verificationComment ?? '');
  const raw = input.username.trim();
  const username = raw.replace(/^@/, '');
  if (exceedsLength(usernamePattern.test(username) ? username : raw, maxUsernameCharacters)) {
    errors.username = `В username не больше ${maxUsernameCharacters} символов`;
  }
  if (exceedsLength(input.name, maxNameCodePoints)) errors.name = `Сократите название до ${maxNameCodePoints} символов`;
  const description = descriptionError(input.description);
  if (description) errors.description = description;
  const link = linkLengthError(input.links);
  if (link) errors.links = link;
  return errors;
}

export function validateOwnerDraft(input: ListingDraftInput): ListingDraftErrors {
  const errors = draftLengthErrors(input);
  const usernameError = botUsernameError(input.username);
  if (usernameError) errors.username = usernameError;
  if (!input.name.trim()) errors.name = 'Укажи название';
  if (!input.description.trim()) errors.description = 'Расскажи, что умеет бот.';
  if (!input.category.trim()) errors.category = 'Выбери категорию';
  const invalidLink = linkError(input.links);
  if (invalidLink) errors.links = invalidLink;
  return errors;
}

export type ListingFilter = 'verification' | 'moderation' | 'all';
export type AdminDecision =
  | {decision: 'verified'; telegramBotId: string; username: string; reason: string}
  | {decision: 'failed' | 'return' | 'reject'; reason: string}
  | {decision: 'approve'; ticker: string; basePriceMinor: string; issuedQuantity: string};

export interface AdminListingActions {
  record: ListingRecord;
  send: (decision: AdminDecision, requestId: string) => Promise<void>;
  reload: () => void;
}

const maxInt64 = 9223372036854775807n;
const maxIntegerDigits = String(maxInt64).length;
const maxTickerCharacters = 16;

export function botUsernameError(value: string): string | undefined {
  const username = value.trim().replace(/^@/, '');
  if (!username) return 'Укажи username бота';
  if (/\s/.test(username)) return 'Укажи username без пробелов';
  if (!usernamePattern.test(username)) return 'Только латинские буквы, цифры и _';
  if (username.length > maxUsernameCharacters) return `В username не больше ${maxUsernameCharacters} символов`;
  return undefined;
}

function validTicker(symbol: string): boolean {
  return symbol.length <= maxTickerCharacters && /^[A-Za-z][A-Za-z0-9]*$/.test(symbol);
}

export function positiveId(value: string): boolean {
  return typeof value === 'string' && value.length <= maxIntegerDigits && /^[1-9][0-9]*$/.test(value)
    && BigInt(value) <= maxInt64;
}

interface ListingTermsResult {
  terms?: ListingTerms;
  errors: Partial<Record<'ticker' | 'price' | 'quantity' | 'capital', string>>;
}

export function validateListingTerms(symbol: string, price: string, count: string): ListingTermsResult {
  const ticker = symbol.trim();
  const basePriceMinor = minorUnits(price);
  const issuedQuantity = count.trim();
  const errors: ListingTermsResult['errors'] = {};
  if (symbol && !validTicker(ticker)) {
    errors.ticker = `Начните тикер с латинской буквы. Всего до ${maxTickerCharacters} латинских букв и цифр.`;
  }
  if (price && !basePriceMinor) errors.price = 'Укажите цену больше нуля с точностью до сотых.';
  if (count && !positiveId(issuedQuantity)) errors.quantity = 'Укажите целое число акций больше нуля.';
  if (!basePriceMinor || !issuedQuantity || errors.quantity) return {errors};
  const capital = BigInt(basePriceMinor) * BigInt(issuedQuantity);
  if (capital > maxInt64) errors.capital = 'Слишком большая капитализация. Уменьшите цену или количество акций.';
  if (!ticker || errors.ticker || errors.capital) return {errors};
  return {errors, terms: {
    ticker: ticker.toUpperCase(),
    basePriceMinor,
    issuedQuantity,
    baseCapitalizationMinor: String(capital),
  }};
}

export const verificationLabels: Record<ManagementVerification, string> = {
  pending: 'Проверка управления', verified: 'Управление подтверждено',
  failed: 'Управление не подтверждено', unverified: 'Проверка не начата',
};

export const statusLabels: Record<string, string> = {
  draft: 'Черновик', revision: 'На доработке', pending: 'На модерации',
  approved: 'Одобрена', rejected: 'Отклонена',
};

export const eventLabels: Record<string, string> = {
  draft_created: 'Создан черновик', draft_updated: 'Обновлён черновик',
  verification_requested: 'Запрошена проверка управления', verified: 'Управление подтверждено',
  failed: 'Управление не подтверждено', submitted: 'Заявка отправлена', returned: 'Заявка возвращена',
  approved: 'Заявка одобрена', rejected: 'Заявка отклонена', shares_issued: 'Акции выпущены в резерв',
};

export function adminApplication(record: ListingRecord): OwnerApplication {
  const latest = [...(record.events ?? [])].reverse().find((event) => ['approved', 'returned', 'rejected'].includes(event.kind));
  return {
    ...ownerApplication(record),
    ...(latest?.actorId && {moderator: '№' + latest.actorId}),
  };
}
