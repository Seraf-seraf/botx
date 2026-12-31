import type {WalletPageData, WalletRecipient, WalletRef} from './contracts';
import {ApiError} from './economy-client';
import type {EconomyClient} from './economy-client';
import {WalletCommands} from './wallet-commands';
import type {PendingDebit, WalletReference} from './wallet-commands';
import type {
  BotBalance, BotPermission, BotPermissions, PermissionEvent, PermissionReceipt,
  TransferAction, TransferOutcome, WalletEntry, WalletQuote,
} from './wallet-contracts';
import {
  botBalance, invalidWalletData, maxWalletPageItems, walletEntry, walletHeader,
  walletPage, walletQuote, walletRate, walletReceipt, walletRef,
} from './wallet-response';
import {sameWallet, trimWalletText} from './wallet-values';
import {count, instant, positiveInt64 as id, record} from './wire-values';

const permissionsPath = '/me/transfer-permissions';
const adminPath = '/admin/transfer-permissions';

function permission(v: unknown): v is BotPermission {
  return record(v) && id(v.userId) && id(v.botId) && typeof v.username === 'string' && instant(v.updatedAt) &&
    count(v.budgetMinor) && count(v.perTransferMinor) && count(v.spentMinor) && count(v.remainingMinor) &&
    BigInt(v.budgetMinor) === BigInt(v.spentMinor) + BigInt(v.remainingMinor) &&
    (v.status === '' ? v.id === '0' && v.revision === '0' :
      (v.status === 'active' || v.status === 'paused' || v.status === 'revoked') && id(v.id) && id(v.revision));
}

function permissionReceipt(v: unknown): v is PermissionReceipt {
  if (!record(v) || !walletHeader(v) || !permission(v.permission)) return false;
  if (v.kind === 'permission_pause') return v.status === 'rejected' || v.permission.status === 'paused';
  if (v.kind === 'permission_resume') return v.status === 'rejected' || v.permission.status === 'active';
  return (v.kind === 'permission_grant' || v.kind === 'permission_update' || v.kind === 'permission_revoke' ||
    v.kind === 'permission_admin_revoke') && (v.status === 'rejected' || !!v.permission.status);
}

function permissionBelongsTo(result: TransferOutcome, userId: string, botId: string): boolean {
  return 'permission' in result && result.permission.userId === userId && result.permission.botId === botId;
}

export class TransfersClient extends WalletCommands<TransferOutcome> {
  constructor(api: EconomyClient) {
    super(api, 'botx.pending.transfers',
      ['transfer', 'permission_grant', 'permission_update', 'permission_pause', 'permission_resume',
        'permission_revoke', 'permission_admin_revoke'],
      (v: unknown): v is TransferOutcome => permissionReceipt(v) || walletReceipt(v) && v.kind === 'transfer',
      permissionBelongsTo);
  }

  pendingTransfer(botId: string = ''): PendingDebit | undefined {
    const debit = this.references.find(({kind}: WalletReference): boolean => kind === 'transfer')?.debit;
    const wallet: WalletRef = botId ? {kind: 'bot', id: botId} : {kind: 'user', id: this.userId};
    return debit && sameWallet(debit.sender, wallet) ? debit : undefined;
  }

  async recipients(query: string, cursor: string, signal: AbortSignal): Promise<WalletPageData<WalletRecipient>> {
    const params = new URLSearchParams({q: query});
    if (cursor) params.set('cursor', cursor);
    const page = await this.read('/recipients?' + params, signal);
    const valid = (item: unknown): item is WalletRecipient =>
      record(item) && walletRef(item) && typeof item.username === 'string';
    if (!record(page) || !Array.isArray(page.items) || page.items.length > maxWalletPageItems ||
        !page.items.every(valid)) invalidWalletData();
    if (page.nextCursor === undefined) return {items: page.items};
    const last = page.items.at(-1);
    if (!last || page.nextCursor !== last.id + ':' + last.kind || page.nextCursor === cursor) invalidWalletData();
    return {items: page.items, nextCursor: page.nextCursor};
  }

  async bot(botId: string, signal: AbortSignal): Promise<BotBalance> {
    if (!id(botId)) invalidWalletData();
    const value = await this.read('/owner/bots/' + botId + '/wallet', signal);
    if (!botBalance(value) || value.botId !== botId) invalidWalletData();
    return value;
  }

  async quote(
    recipient: WalletRef, amountMinor: string, rawMessage: string, botId: string, signal: AbortSignal,
  ): Promise<WalletQuote> {
    const message = trimWalletText(rawMessage);
    const sender: WalletRef = botId ? {kind: 'bot', id: botId} : {kind: 'user', id: this.userId};
    const body = {recipient, amountMinor, message, ...(botId ? {sourceBotId: botId} : {})};
    let value: unknown;
    try {
      value = await this.api.request('/transfers/quote', 'POST', body, {signal, keepSessionOnForbidden: true});
    } catch (error: unknown) {
      if (!(error instanceof ApiError) || error.status !== 422) throw error;
      value = error.details;
    }
    if (!walletQuote(value) || !sameWallet(value.recipient, recipient) || !sameWallet(value.sender, sender) ||
        value.amountMinor !== amountMinor || value.message !== message) invalidWalletData();
    return value;
  }

  submit(action: TransferAction): Promise<TransferOutcome> {
    const {kind} = action;
    if (kind === 'transfer') {
      const {recipient, sender, amountMinor, message, confirmation} = action.quote;
      if (!confirmation || action.quote.code) invalidWalletData();
      const body = {recipient, amountMinor, message, confirmation, confirmed: true,
        ...(sender.kind === 'bot' ? {sourceBotId: sender.id} : {})};
      return this.execute(kind, 'POST', '/transfers', body, (r: TransferOutcome): boolean =>
        'quote' in r && sameWallet(r.quote.recipient, recipient) && sameWallet(r.quote.sender, sender) &&
        r.quote.amountMinor === amountMinor && r.quote.message === message &&
        (r.status === 'rejected' || r.quote.confirmation === confirmation),
      {sender, recipient, amountMinor, message, totalMinor: action.quote.totalMinor});
    }
    const {expectedRevision} = action;
    if (kind === 'permission_admin_revoke') {
      return this.execute(kind, 'POST', adminPath + '/' + action.id + '/revoke', {expectedRevision, reason: action.reason},
        (r: TransferOutcome): boolean => 'permission' in r && r.permission.id === action.id);
    }
    const path = permissionsPath + '/' + action.botId;
    const matches = (r: TransferOutcome): boolean => permissionBelongsTo(r, this.userId, action.botId);
    if (kind === 'permission_revoke') return this.execute(kind, 'DELETE', path, {expectedRevision}, matches);
    if ('perTransferMinor' in action) {
      return this.execute(kind, 'PUT', path, {
        action: kind === 'permission_grant' ? 'grant' : 'update',
        expectedRevision, perTransferMinor: action.perTransferMinor, budgetMinor: action.budgetMinor,
      }, matches);
    }
    return this.execute(kind, 'PUT', path, {
      action: kind === 'permission_pause' ? 'pause' : 'resume', expectedRevision,
    }, matches, {botId: action.botId});
  }

  async permissions(admin: boolean, cursor: string, signal: AbortSignal): Promise<BotPermissions> {
    const path = admin ? adminPath : permissionsPath;
    const page = await this.read(path + (cursor ? '?cursor=' + cursor : ''), signal);
    if (!record(page) || !walletPage(page, permission, cursor) || !count(page.total) || !count(page.active) ||
        !walletRate(page.transferRate) || typeof page.transferEnabled !== 'boolean' ||
        page.items.some((p: BotPermission): boolean => !p.status || !admin && p.userId !== this.userId)) invalidWalletData();
    return {...page, total: page.total, active: page.active, transferRate: page.transferRate, transferEnabled: page.transferEnabled};
  }

  async audit(permissionId: string, cursor: string, signal: AbortSignal): Promise<WalletPageData<PermissionEvent>> {
    const path = '/admin/economy/audit?scope=permissions&permissionId=' + permissionId + (cursor ? '&cursor=' + cursor : '');
    const page = await this.read(path, signal);
    const event = (v: unknown): v is PermissionEvent => record(v) && id(v.id) && id(v.actorId) &&
      v.permissionId === permissionId && instant(v.createdAt) && typeof v.reason === 'string' &&
      permission(v.previous) && permissionReceipt(v.result) && v.result.permission.id === permissionId;
    if (!walletPage(page, event, cursor)) invalidWalletData();
    return page;
  }

  private belongsTo(entry: WalletEntry, botId: string): boolean {
    if (entry.dividend) return entry.amountMinor.startsWith('-') === Boolean(botId);
    if (!entry.transfer) return true;
    const owner = entry.amountMinor.startsWith('-') ? entry.transfer.sender : entry.transfer.recipient;
    return botId ? owner.kind === 'bot' && owner.id === botId : owner.kind === 'user' && owner.id === this.userId;
  }

  async history(
    botId: string, kind: string, direction: string, cursor: string, signal: AbortSignal,
  ): Promise<WalletPageData<WalletEntry>> {
    const params = new URLSearchParams();
    if (botId) params.set('botId', botId);
    if (kind) params.set('kind', kind);
    if (direction) params.set('direction', direction);
    if (cursor) params.set('cursor', cursor);
    const page = await this.read('/wallet/history' + (params.size ? '?' + params : ''), signal);
    if (!walletPage(page, walletEntry, cursor) ||
        !page.items.every((entry: WalletEntry): boolean => this.belongsTo(entry, botId))) invalidWalletData();
    return page;
  }

  async receipt(operationId: string, botId: string, signal: AbortSignal): Promise<WalletEntry> {
    if (!id(operationId)) invalidWalletData();
    const value = await this.read('/operations/' + operationId + (botId ? '?botId=' + botId : ''), signal);
    if (!walletEntry(value) || value.operationId !== operationId || !this.belongsTo(value, botId)) invalidWalletData();
    return value;
  }
}
