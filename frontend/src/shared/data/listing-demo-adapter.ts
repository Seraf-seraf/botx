import type {AppDataSource, ListingApplication, ListingInput} from './contracts';
import {validateListingDraft} from './demo-owner';
import type {OwnerApplication, OwnerListingSource, ListingTerms} from './listing-contracts';

/** Only the local fixtures use numeric revisions, prices and quantities. */
export function demoOwnerApplication(item: ListingApplication | undefined): OwnerApplication | undefined {
  if (!item) return;
  const price = item.initialPriceMinor ?? item.input?.price;
  const quantity = item.issuedQuantity ?? item.input?.quantity;
  const terms = price !== undefined && quantity !== undefined ? {
    ticker: item.ticker ?? item.symbol ?? '—',
    basePriceMinor: String(price),
    issuedQuantity: String(quantity),
    baseCapitalizationMinor: String(BigInt(price) * BigInt(quantity)),
  } : undefined;
  return {...item, ownerName: item.ownerName ?? 'Алексей Морозов', revision: String(item.revision ?? 0), ...(terms && {terms})};
}

export function demoOwnerSource(source: AppDataSource): OwnerListingSource {
  return {
    validate: validateListingDraft,
    reloadOwner: () => void source.reloadOwner(),
    saveListingDraft: (id, draft, key) => source.saveListingDraft(id, draft, key),
    requestBotVerification: (id, contact, key) => source.requestBotVerification(id, contact, key),
    checkBotVerification: (id, key) => source.checkBotVerification(id, key ?? ''),
    submitListing: (id, revision, key) => source.submitListing(id, Number(revision), key),
    checkListingStatus: (id) => source.checkListingStatus(id),
  };
}

export const demoListingDefaults = {ticker: 'STUDY', price: '100', quantity: '10000'};

export function demoApproval(id: string, terms: ListingTerms): ListingInput | undefined {
  if (id !== 'study-bot' || terms.ticker !== 'STUDY' || BigInt(terms.baseCapitalizationMinor) > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return {ticker: 'STUDY', price: Number(terms.basePriceMinor), quantity: Number(terms.issuedQuantity)};
}
