import {rewardDayKey} from './wallet-operations';
import type {EconomyClient} from './economy-client';
import {WalletCommands} from './wallet-commands';
import type {PendingDebit} from './wallet-commands';
import type {Invoice, PaymentAction, PaymentOutcome, RewardPage, WalletEntry, WalletQuote} from './wallet-contracts';
import {
  botBalance, invalidWalletData, walletEntry, walletHeader, walletPage, walletQuote, walletRate, walletReceipt, walletRef,
} from './wallet-response';
import {sameWallet, trimWalletText, walletFee} from './wallet-values';
import {count, instant, positiveInt64 as id, record} from './wire-values';

function paymentTerms(value: Invoice, quote: WalletQuote): boolean {
  return quote.paymentId === value.id && sameWallet(quote.sender, value.payer) &&
    quote.recipient.kind === 'bot' && quote.recipient.id === value.providerBotId &&
    quote.amountMinor === value.amountMinor && quote.message === value.purpose;
}

function invoice(v: unknown): v is Invoice {
  if (!record(v) || !walletRef(v.payer) || !id(v.providerBotId) || typeof v.providerUsername !== 'string' ||
      typeof v.purpose !== 'string' || !id(v.amountMinor) || !instant(v.createdAt) || !instant(v.expiresAt) ||
      !count(v.feeMinor) || !count(v.totalMinor) || v.eventId !== undefined && !id(v.eventId) ||
      v.balanceAfterMinor !== undefined && !count(v.balanceAfterMinor)) return false;
  if (v.status !== 'refunded' && v.refundOperationId !== undefined) return false;
  if (v.status === '') return v.id === '0' && v.revision === '0';
  if (!id(v.id) || !id(v.revision)) return false;
  if (v.status === 'paid' || v.status === 'refunded') {
    return id(v.operationId) && v.quote === undefined && (v.status === 'paid' ||
      v.payer.kind === 'user' && id(v.refundOperationId) && v.refundOperationId !== v.operationId);
  }
  return (v.status === 'open' || v.status === 'canceled' || v.status === 'expired') && v.operationId === undefined &&
    (v.quote === undefined || v.status === 'open' && walletQuote(v.quote));
}

function outcome(v: unknown): v is PaymentOutcome {
  if (walletReceipt(v)) {
    const {sender, recipient, paymentId} = v.quote;
    return v.kind === 'payment' ? id(paymentId) && recipient.kind === 'bot' :
      v.kind === 'reward' && sender.kind === 'bot' && recipient.kind === 'user' && paymentId === undefined;
  }
  return record(v) && walletHeader(v) && invoice(v.payment) &&
    (v.kind === 'payment_create' && (v.status === 'confirmed' ? v.payment.status === 'open' : !v.payment.status) ||
     v.kind === 'payment_cancel' && (v.status === 'rejected' || v.payment.status === 'canceled'));
}

export class PaymentsClient extends WalletCommands<PaymentOutcome> {
  constructor(api: EconomyClient) {
    super(api, 'botx.pending.payments', ['payment', 'payment_create', 'payment_cancel', 'reward'], outcome);
  }

  async invoice(paymentId: string, signal: AbortSignal): Promise<Invoice> {
    if (!id(paymentId)) invalidWalletData();
    const value = await this.read('/payments/' + paymentId, signal);
    if (!invoice(value) || value.id !== paymentId || !id(value.eventId)) invalidWalletData();
    if ((value.status === 'paid' || value.status === 'refunded') && (!walletRate(value.rate) ||
        BigInt(value.amountMinor) + BigInt(value.feeMinor) !== BigInt(value.totalMinor))) invalidWalletData();
    if (value.quote && (!paymentTerms(value, value.quote) || value.quote.initiatorId !== this.userId ||
        value.payer.kind === 'user' && value.payer.id !== this.userId)) invalidWalletData();
    return value;
  }

  async rewards(botId: string, cursor: string, signal: AbortSignal): Promise<RewardPage> {
    if (!id(botId) || cursor && !id(cursor)) invalidWalletData();
    const value = await this.read('/owner/bots/' + botId + '/rewards' + (cursor ? '?cursor=' + cursor : ''), signal);
    if (!record(value) || !botBalance(value) || value.botId !== botId || !walletPage(value, walletEntry, cursor) ||
        typeof value.enabled !== 'boolean' || !walletRate(value.rewardRate) ||
        typeof value.todayMinor !== 'string' || !/^\d+$/.test(value.todayMinor) ||
        !value.items.every((item: WalletEntry): boolean => item.kind === 'reward' && item.amountMinor.startsWith('-') &&
          item.transfer?.sender.kind === 'bot' && item.transfer.sender.id === botId &&
          item.transfer.recipient.kind === 'user')) invalidWalletData();
    return {...value, dayKey: rewardDayKey(Date.now()), todayMinor: value.todayMinor, rewardRate: value.rewardRate, enabled: value.enabled};
  }

  pendingReward(botId: string): PendingDebit | undefined {
    const pending = this.references[0];
    if (pending?.kind !== 'reward' || pending.debit?.sender.id !== botId) return undefined;
    return pending.debit;
  }

  submit(action: PaymentAction): Promise<PaymentOutcome> {
    const {kind} = action;
    if (kind === 'payment_create') {
      const {botId, payer, amountMinor, expiresAt} = action;
      const purpose = trimWalletText(action.purpose);
      return this.execute(kind, 'POST', '/owner/bots/' + botId + '/payment-requests', {payer, amountMinor, purpose, expiresAt},
        (r: PaymentOutcome): boolean => 'payment' in r && r.payment.providerBotId === botId &&
          sameWallet(r.payment.payer, payer) && r.payment.amountMinor === amountMinor && r.payment.purpose === purpose &&
          Date.parse(r.payment.expiresAt) === Date.parse(expiresAt));
    }
    if (kind === 'reward') {
      const {botId, recipientId, amountMinor, expectedRate} = action;
      const reason = trimWalletText(action.reason);
      return this.execute(kind, 'POST', '/owner/bots/' + botId + '/rewards',
        {recipientId, amountMinor, reason, expectedRate, confirmed: true},
        (r: PaymentOutcome): boolean => 'quote' in r && r.quote.sender.id === botId && r.quote.recipient.id === recipientId &&
          r.quote.amountMinor === amountMinor && r.quote.message === reason &&
          (r.status === 'rejected' || r.quote.rate === expectedRate && r.quote.feeMinor === walletFee(amountMinor, expectedRate)),
        {sender: {kind: 'bot', id: botId}, recipient: {kind: 'user', id: recipientId}, amountMinor,
          totalMinor: String(BigInt(amountMinor) + BigInt(walletFee(amountMinor, expectedRate))), message: reason});
    }
    const {invoice: value} = action;
    const expectedRevision = value.revision;
    const path = '/payments/' + value.id;
    if (value.status !== 'open') invalidWalletData();
    if (kind === 'payment_cancel') {
      return this.execute(kind, 'POST', path + '/cancel', {expectedRevision},
        (r: PaymentOutcome): boolean => 'payment' in r && r.payment.id === value.id);
    }
    const {quote, id, providerUsername, purpose} = value;
    if (!quote?.confirmation || quote.code) invalidWalletData();
    const confirmation = quote.confirmation;
    return this.execute(kind, 'POST', path + '/pay', {expectedRevision, confirmed: true, confirmation},
      (r: PaymentOutcome): boolean => 'quote' in r && paymentTerms(value, r.quote) &&
        (r.status === 'rejected' || r.quote.confirmation === confirmation),
      {sender: value.payer, recipient: quote.recipient, amountMinor: value.amountMinor, totalMinor: quote.totalMinor,
        invoice: {id, providerUsername, purpose, expiresAt: value.expiresAt}});
  }
}
