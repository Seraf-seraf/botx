import type {ListingApplication} from './contracts';
import {botUsernameError} from './listing-contracts';
import type {OwnerBot, OwnerRegistry} from './owner-contracts';

function validListingValues(item: ListingApplication): boolean {
  const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  const input = item.input;
  if (item.id === 'study-bot' && (item.ticker !== undefined && item.ticker !== 'STUDY' || input?.ticker !== undefined && input.ticker !== 'STUDY')) return false;
  if (input !== undefined && (!input || !positive(input.price) || !positive(input.quantity) || !Number.isSafeInteger(input.price * input.quantity) || input.ticker !== undefined && !['QST', 'DICE', 'MUSE', 'NEKO', 'STUDY'].includes(input.ticker))) return false;
  if (item.initialPriceMinor !== undefined && (!positive(item.initialPriceMinor) || input !== undefined && item.initialPriceMinor !== input.price)) return false;
  if (item.issuedQuantity !== undefined && (!positive(item.issuedQuantity) || input !== undefined && item.issuedQuantity !== input.quantity)) return false;
  if (item.ticker !== undefined && (typeof item.ticker !== 'string' || !item.ticker || input?.ticker !== undefined && item.ticker !== input.ticker)) return false;
  return true;
}

export function validOwnerRegistry(value: unknown): value is OwnerRegistry {
  if (value && typeof value === 'object') {
    const owner = value as Partial<OwnerRegistry>;
    if (typeof owner.ownerId === 'string' && Array.isArray(owner.bots) && Array.isArray(owner.applications) &&
      owner.bots.every((bot) => bot && typeof bot.botId === 'string' && typeof bot.ownerId === 'string' && typeof bot.name === 'string' && typeof bot.username === 'string' && typeof bot.applicationId === 'string') &&
      owner.applications.every((item) => item && validListingValues(item) && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.username === 'string' && ['draft', 'pending', 'revision', 'approved', 'listed', 'rejected', 'suspended', 'delisted'].includes(item.status) && (item.managementVerification === undefined || ['unverified', 'pending', 'verified', 'failed'].includes(item.managementVerification))) &&
      new Set(owner.applications.map((item) => item.id)).size === owner.applications.length && new Set(owner.bots.map((bot) => bot.botId)).size === owner.bots.length && owner.bots.every((bot) => {
        const application = owner.applications!.find((item) => item.id === bot.applicationId);
        if (!application) return false;
        const parameters = bot.listingParameters;
        if (parameters === undefined) return true;
        if (!parameters || !Number.isSafeInteger(parameters.initialPriceMinor) || parameters.initialPriceMinor < 1 || !Number.isSafeInteger(parameters.issuedQuantity) || parameters.issuedQuantity < 1 || !Number.isSafeInteger(parameters.initialPriceMinor * parameters.issuedQuantity)) return false;
        return !application.input || parameters.initialPriceMinor === application.input.price && parameters.issuedQuantity === application.input.quantity;
      })) return true;
  }
  return false;
}

export function ownerRegistry(value: unknown, legacy: unknown, defaults: OwnerRegistry): OwnerRegistry {
  if (validOwnerRegistry(value)) return value;
  const item = legacy && typeof legacy === 'object' ? legacy as Partial<ListingApplication> : undefined;
  if (item?.id !== 'study-bot' || !item.requestId || !(item.status === 'approved' && item.input && Number.isSafeInteger(item.input.price) && item.input.price > 0 && Number.isSafeInteger(item.input.quantity) && item.input.quantity > 0 || item.status === 'rejected' && item.reason?.trim())) return defaults;
  const listing = {...defaults.applications.find((application) => application.id === item.id), ...item, status: item.status === 'approved' ? 'listed' : item.status} as ListingApplication;
  return {...defaults, applications: defaults.applications.map((application) => application.id === item.id ? listing : application)};
}

export function validateListingDraft(input: import('./owner-contracts').ListingDraftInput): import('./owner-contracts').ListingDraftErrors {
  const errors: import('./owner-contracts').ListingDraftErrors = {};
  const usernameError = botUsernameError(input.username);
  if (usernameError) errors.username = usernameError;
  if (!input.name.trim()) errors.name = 'Укажи название';
  if (!input.description.trim()) errors.description = 'Расскажи, что умеет бот.';
  if (!input.category.trim()) errors.category = 'Выбери категорию';
  if (input.links.trim() && !/^(https?:\/\/|t\.me\/)[^\s.]+(?:\.[^\s]+)?/i.test(input.links.trim())) errors.links = 'Добавь полную ссылку или оставь поле пустым';
  return errors;
}

// Local directory resolves aliases to stable Telegram identities.
export function resolveListingBot(username: string): {telegramId: string; botId: string} | undefined {
  const key = username.trim().replace(/^@/, '').toLowerCase();
  if (key === 'quest_bot' || key === 'quest_new_bot') return {telegramId: '6812345678', botId: 'telegram-1001'};
  if (key === 'study_helper_bot' || key === 'study_bot') return {telegramId: 'telegram-1002', botId: 'telegram-1002'};
  return undefined;
}

// Derive read-only listing details for records created before the profile existed.
export function ownerBotProfile(bot: OwnerBot, application: ListingApplication | undefined): OwnerBot {
  if (!application || !['listed', 'suspended', 'delisted'].includes(application.status)) return bot;
  const draft = application.draft;
  const publishedMetadata = bot.publishedMetadata ?? (draft ? {username: draft.username, name: draft.name, description: draft.description, category: draft.category, links: draft.links} : {username: bot.username, name: bot.name, description: '', category: '', links: ''});
  const listingParameters = bot.listingParameters ?? (application.input ? {initialPriceMinor: application.input.price, issuedQuantity: application.input.quantity} : application.initialPriceMinor !== undefined && application.issuedQuantity !== undefined ? {initialPriceMinor: application.initialPriceMinor, issuedQuantity: application.issuedQuantity} : undefined);
  const listedAt = application.listedAt;
  const listingHistory = bot.listingHistory ?? (listingParameters && listedAt !== undefined ? [{at: listedAt, event: 'Первичное размещение', quantity: listingParameters.issuedQuantity, administrator: application.moderator ?? '—'}] : undefined);
  return {...bot, ...(publishedMetadata ? {publishedMetadata} : {}), ...(listingParameters ? {listingParameters} : {}), ...(listingHistory ? {listingHistory} : {}), ...(bot.ticker || !application.ticker && !bot.symbol ? {} : {ticker: bot.ticker ?? application.ticker ?? bot.symbol})};
}
