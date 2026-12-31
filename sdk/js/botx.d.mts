/** Decimal string, bigint, or a safe JS integer. Results use decimal strings. */
export type Int64 = string | bigint | number;
export type Target =
  | {telegramId: Int64; botId?: never}
  | {botId: Int64; telegramId?: never};
export type WalletRef = {kind: 'user' | 'bot'; id: string};
export type Options = {signal?: AbortSignal};
export type Rates = {transfer?: string; reward?: string; payment?: string};
export type Page<T> = {items: T[]; nextCursor?: string};

export interface Wallet {
  botId: string;
  username: string;
  availableMinor: string;
  lockedMinor: string;
  revision: string;
}

export interface Market {
  marketId: string;
  botId: string;
  username: string;
  ticker: string;
  status: 'awaiting_open' | 'open';
  tradingStatus?: string;
  issuedQuantity: string;
  priceMinor?: string;
  capitalizationMinor?: string;
  turnoverMinor?: string;
  weekPricesMinor?: string[];
  dataStatus?: string;
  asOf?: string;
  buyEnabled?: boolean;
  sellEnabled?: boolean;
  availableToBuy?: string;
}

export interface Terms {
  sender: WalletRef;
  recipient: WalletRef;
  amountMinor: string;
  feeMinor: string;
  totalMinor: string;
  rate: string;
  message: string;
  paymentId?: string;
}

export interface Operation {
  operationId: string;
  originalOperationId?: string;
  refundOperationId?: string;
  kind: string;
  amountMinor: string;
  feeMinor: string;
  afterMinor: string;
  createdAt: string;
  transfer?: Terms;
  dividend?: {
    marketId: string;
    ticker: string;
    day: string;
    baseMinor: string;
    bonusMinor: string;
  };
}

export interface InvoiceCommand {
  requestId: string;
  payer: Target;
  amountMinor: Int64;
  purpose: string;
  expiresAt: string;
}

export type Invoice = {
  id: string;
  providerBotId: string;
  providerUsername: string;
  payer: WalletRef;
  amountMinor: string;
  purpose: string;
  expiresAt: string;
  createdAt: string;
  revision: string;
  totalMinor: string;
  feeMinor: string;
} & (
  | {status: 'open' | 'canceled' | 'expired'; eventId?: string}
  | {status: 'paid'; operationId: string; eventId: string; rate: string}
  | {
    status: 'refunded';
    operationId: string;
    eventId: string;
    rate: string;
    refundOperationId: string;
  }
);

export interface RefundCommand {
  requestId: string;
  operationId: Int64;
}

export type PublicationCategory =
  | 'update' | 'patchnote' | 'announcement' | 'incident' | 'maintenance' | 'integration';

export interface PublicationContent {
  category: PublicationCategory;
  title: string;
  body: string;
  version?: string;
  details?: string;
  link?: string;
}

export interface BotPublication {
  publicationId: string;
  revision: string;
  latestRevision: string;
  activeRevision?: string;
  status: 'draft' | 'in_review' | 'changes_requested' | 'published' | 'rejected';
  draft: PublicationContent;
  updatedAt: string;
  publishedAt?: string;
  reason?: string;
}

export interface PublicationResult {
  requestId: string;
  kind: 'publication_create' | 'publication_save' | 'publication_submit';
  status: 'confirmed';
  code: 'ok';
  createdAt: string;
  publication: BotPublication;
}

interface PaymentCommand {
  requestId: string;
  amountMinor: Int64;
  expectedRate: string;
}

export interface RewardCommand extends PaymentCommand {
  recipientTelegramId: Int64;
  reason: string;
}

/** One unique ID per order across buy, sell and reward. Amount is in BC. */
export interface Order {
  orderId: string;
  telegramId: Int64;
  amount: string;
}

export interface TransferOrder extends Order {
  message?: string;
}

export interface RewardOrder extends Order {
  reason?: string;
}

interface Transfer extends PaymentCommand {
  recipient: Target;
  message?: string;
}

export type TransferCommand = Transfer & {userTelegramId?: never};
export type DebitCommand = Transfer & {userTelegramId: Int64};

interface Confirmation {
  requestId: string;
  status: 'confirmed';
  createdAt: string;
}

export interface Receipt extends Confirmation {
  kind: 'reward' | 'transfer' | 'payment';
  operationId: string;
  quote: Terms;
}

export interface RefundReceipt extends Confirmation {
  kind: 'refund';
  originalOperationId: string;
  operationId: string;
  amountMinor: string;
  rate: string;
  feeMinor: string;
  totalMinor: string;
}

export type OpenInvoice = Invoice & {status: 'open'};
export type RequestResult = Receipt | RefundReceipt |
    (Confirmation & {kind: 'payment_create'; payment: OpenInvoice});

export interface OperationFilter {
  kind?: 'grant' | 'issuance' | 'adjust' | 'buy' | 'sell' |
      'transfer' | 'payment' | 'reward' | 'refund' | 'dividend';
  direction?: 'incoming' | 'outgoing';
  cursor?: string;
}

export interface BotxClient {
  /** Cancel pending requests and stop accepting new ones. */
  close(): Promise<void>;
  getRates(options?: Options): Promise<Rates>;
  getWallet(options?: Options): Promise<Wallet>;
  listMarkets(filter?: {search?: string; cursor?: string}, options?: Options):
      Promise<Page<Market>>;
  getMarket(id: Int64, options?: Options): Promise<Market>;
  listOperations(filter?: OperationFilter, options?: Options): Promise<Page<Operation>>;
  getOperation(id: Int64, options?: Options): Promise<Operation>;
  getRequest(requestId: string, options?: Options): Promise<RequestResult>;
  createInvoice(input: InvoiceCommand, options?: Options): Promise<OpenInvoice>;
  getInvoice(invoice: Invoice | Int64, options?: Options): Promise<Invoice>;
  /** Refund the original payment and its full fee to the payer. */
  refund(input: RefundCommand, options?: Options): Promise<RefundReceipt>;
  createPublication(input: {requestId: string; content: PublicationContent},
      options?: Options): Promise<PublicationResult>;
  listPublications(filter?: {cursor?: string}, options?: Options): Promise<Page<BotPublication>>;
  getPublication(publicationId: Int64, options?: Options): Promise<BotPublication>;
  updatePublication(input: {
    publicationId: Int64; requestId: string; expectedRevision: Int64; content: PublicationContent;
  }, options?: Options): Promise<PublicationResult>;
  submitPublication(input: {
    publicationId: Int64; requestId: string; expectedRevision: Int64;
  }, options?: Options): Promise<PublicationResult>;
  getPublicationRequest(requestId: string, options?: Options): Promise<PublicationResult>;
  /** Debit the player under an active grant and pay this bot. */
  buy(input: TransferOrder, options?: Options): Promise<Receipt>;
  /** Pay the player from this bot's wallet. */
  sell(input: TransferOrder, options?: Options): Promise<Receipt>;
  reward(input: RewardOrder, options?: Options): Promise<Receipt>;
  reward(input: RewardCommand, options?: Options): Promise<Receipt>;
  transfer(input: TransferCommand, options?: Options): Promise<Receipt>;
  debit(input: DebitCommand, options?: Options): Promise<Receipt>;
}

export class BotxError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly requestId?: string;
  readonly outcomeUnknown: boolean;
  /** BOTX returned a recorded refusal for this command. */
  readonly rejected: boolean;
  constructor(code: string, options?: {
    httpStatus?: number; requestId?: string; outcomeUnknown?: boolean; rejected?: boolean;
  });
}

export function createBotx(config: {
  apiKey: string;
  origin?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Maximum concurrent HTTP requests per client, including body reads. Defaults to 64. */
  maxConnections?: number;
}): BotxClient;

export function bc(value: string): string;

/** Build the Telegram link to an invoice. Pass a bot username without @. */
export function invoiceLink(invoiceId: Int64, botUsername?: string): string;

export interface PaymentNotice {
  eventId: string;
  paymentId: string;
  operationId: string;
  amountMinor: string;
  status: 'paid';
}

export function verifyPaymentWebhook(input: {
  secret: string;
  headers: Headers | Record<string, string>;
  body: Uint8Array | ArrayBuffer;
  subtle?: typeof globalThis.crypto.subtle;
}): Promise<PaymentNotice>;
