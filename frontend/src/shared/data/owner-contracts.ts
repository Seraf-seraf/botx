import type {ListingApplication, Symbol} from './contracts';

export type ManagementVerification = 'unverified' | 'pending' | 'verified' | 'failed';
export interface BotMetadataInput { readonly username: string; readonly name: string; readonly description: string; readonly category: string; readonly links: string }
export interface BotMetadataReview { readonly status: 'pending'; readonly input: BotMetadataInput; readonly revision: number; readonly expectedRevision: number; readonly requestId: string; readonly submittedAt: number }
export type BotMetadataResult = {readonly ok: true; readonly metadata: BotMetadataReview} | {readonly ok: false; readonly reason: 'invalid' | 'storage'};
export interface OwnerBot {
  readonly botId: string; readonly ownerId: string; readonly username: string; readonly name: string;
  readonly publishedMetadata?: BotMetadataInput; readonly metadataReview?: BotMetadataReview; readonly metadataRevision?: number;
  readonly ticker?: string; readonly listingParameters?: {readonly initialPriceMinor: number; readonly issuedQuantity: number};
  readonly listingHistory?: readonly {readonly at: number; readonly event: string; readonly quantity: number; readonly administrator: string}[];
  readonly applicationId: string; readonly symbol?: Symbol; readonly balanceMinor?: number; readonly publicationCount?: number; readonly updatedAt?: number;
}
export interface OwnerRegistry {
  readonly ownerId: string; readonly bots: readonly OwnerBot[]; readonly applications: readonly ListingApplication[];
  readonly draftRequests?: readonly {readonly requestId: string; readonly applicationId: string | null; readonly input: ListingDraftInput; readonly application: ListingApplication}[];
}
export interface OwnerState extends OwnerRegistry { readonly status: 'ready' | 'loading' | 'error' | 'denied'; readonly initialDraft?: ListingDraftInput | undefined }
export type OwnerLoadResult = {readonly ok: true} | {readonly ok: false; readonly reason: 'error' | 'denied'};

export interface ListingDraftInput {
  readonly username: string; readonly name: string; readonly description: string; readonly category: string; readonly links: string; readonly contact?: string; readonly verificationComment?: string;
}
export type ListingDraftField = keyof ListingDraftInput;
export type ListingDraftErrors = Partial<Record<ListingDraftField, string>>;
export type ListingDraftResult = {readonly ok: true; readonly application: ListingApplication} |
  {readonly ok: false; readonly reason: 'invalid'; readonly errors: ListingDraftErrors} |
  {readonly ok: false; readonly reason: 'duplicate'; readonly bot: OwnerBot; readonly telegramId: string} |
  {readonly ok: false; readonly reason: 'storage'};

export interface BotVerification {
  readonly requestId: string; readonly requestedAt: number; readonly status: 'pending' | 'verified' | 'failed';
  readonly contact: string; readonly reason?: string; readonly checkedAt?: number; readonly moderator?: string;
}
export type VerificationResult = {readonly ok: true; readonly verification: BotVerification} |
  {readonly ok: false; readonly reason: 'invalid' | 'storage' | 'unknown'};

export type BotProfile = Pick<BotMetadataInput, 'description' | 'category' | 'links'>;
export interface ProfileReview {
  profile: BotProfile;
  status: 'in_review' | 'changes_requested' | 'approved' | 'rejected';
  reason?: string;
  updatedAt: string;
}

export interface BotApplication {
  id: string;
  status: 'draft' | 'pending' | 'revision' | 'approved' | 'rejected';
  verification: ManagementVerification;
}

export interface RegisteredBot {
  botId: string;
  telegramBotId: string;
  name: string;
  username: string;
  revision: string;
  profile: BotProfile;
  review?: ProfileReview;
  application?: BotApplication;
  issue?: {
    marketId: string;
    symbol: string;
    status: import('./contracts').TradingStatus;
    basePriceMinor: string;
    issuedQuantity: string;
    createdAt: string;
  };
}

export type OwnedBot = RegisteredBot | {name: string; username: string; application: BotApplication};
