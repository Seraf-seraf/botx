import {expect, it, vi} from 'vitest';
import {createAppDataSource} from './createAppDataSource';

function setup(session: string) {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', `/?scenario=admin-listing-return&session=${session}#/`);
  return createAppDataSource();
}

it('returns a pending application once, preserves its data and allows owner resubmission', async () => {
  const source = setup('success');
  const before = source.getSnapshot().listings.find((item) => item.id === 'study-bot')!;
  expect(before).toMatchObject({status: 'pending', applicationNumber: 'BX-L-204'});
  const result = await source.returnListing(before.id, 'Уточните описание', before.revision ?? 0, 'return-1');
  expect(result).toMatchObject({ok: true, application: {...before, status: 'revision', reason: 'Уточните описание', revision: (before.revision ?? 0) + 1}});
  expect(await source.returnListing(before.id, 'Уточните описание', before.revision ?? 0, 'return-1')).toEqual(result);
  const restored = createAppDataSource();
  expect(restored.getSnapshot().owner.applications.find((item) => item.id === before.id)).toEqual(result.ok && result.application);
  expect(restored.getSnapshot().admin.auditEvents.filter((event) => event.requestId === 'return-1')).toHaveLength(1);
  const updated = await restored.saveListingDraft(before.id, {...before.draft!, description: 'Обновлённое описание'}, 'edit-1');
  expect(updated.ok).toBe(true);
  if (updated.ok) expect(await restored.submitListing(before.id, updated.application.revision!, 'submit-1')).toMatchObject({ok: true, application: {id: before.id, status: 'pending'}});
});

it('distinguishes invalid, conflict and denied without changes', async () => {
  const source = setup('errors');
  const before = source.getSnapshot();
  const item = before.listings.find((entry) => entry.id === 'study-bot')!;
  expect(await source.returnListing(item.id, ' ', item.revision ?? 0, 'empty')).toEqual({ok: false, reason: 'invalid'});
  expect(await source.returnListing(item.id, 'Причина', (item.revision ?? 0) + 1, 'stale')).toEqual({ok: false, reason: 'conflict'});
  expect(source.getSnapshot().listings).toEqual(before.listings);
  expect(source.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
  await source.returnListing(item.id, 'Причина', item.revision ?? 0, 'same');
  expect(await source.returnListing(item.id, 'Другая', item.revision ?? 0, 'same')).toEqual({ok: false, reason: 'conflict'});
  const key = 'botx.scenario.errors';
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  account.revision += 1;
  account.extras.admin.context.permissions = [];
  window.sessionStorage.setItem(key, JSON.stringify(account));
  expect(await source.returnListing(item.id, 'Причина', item.revision ?? 0, 'denied')).toEqual({ok: false, reason: 'denied'});
});

it('leaves both application and audit unchanged on failed write', async () => {
  const source = setup('storage');
  const before = source.getSnapshot();
  const item = before.listings.find((entry) => entry.id === 'study-bot')!;
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('full'); });
  expect(await source.returnListing(item.id, 'Причина', item.revision ?? 0, 'failure')).toEqual({ok: false, reason: 'storage'});
  spy.mockRestore();
  expect(source.getSnapshot().listings).toEqual(before.listings);
  expect(source.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
});

it('permits only one concurrent decision and preserves the original receipt after resubmission', async () => {
  const first = setup('race');
  const second = createAppDataSource();
  const item = first.getSnapshot().listings.find((entry) => entry.id === 'study-bot')!;
  const revision = item.revision ?? 0;
  const [one, two] = await Promise.all([
    first.returnListing(item.id, 'Исправить', revision, 'race-one'),
    second.returnListing(item.id, 'Уточнить', revision, 'race-two'),
  ]);
  expect(one.ok).toBe(true);
  expect(two).toEqual({ok: false, reason: 'conflict'});
  const source = createAppDataSource();
  const edited = await source.saveListingDraft(item.id, {...item.draft!, description: 'Новый текст'}, 'race-edit');
  expect(edited.ok).toBe(true);
  if (edited.ok) expect((await source.submitListing(item.id, edited.application.revision!, 'race-submit')).ok).toBe(true);
  expect(await source.returnListing(item.id, 'Исправить', revision, 'race-one')).toEqual(one);
  expect(source.getSnapshot().owner.applications.find((entry) => entry.id === item.id)?.status).toBe('pending');
  expect(source.getSnapshot().admin.auditEvents.filter((event) => event.requestId.startsWith('race-'))).toHaveLength(1);
});

it.each(['approve', 'reject'] as const)('%s checks permission and original revision after resubmission', async (decision) => {
  const stale = setup(`stale-${decision}`);
  const owner = createAppDataSource();
  const item = stale.getSnapshot().listings.find((entry) => entry.id === 'study-bot')!;
  const revision = item.revision ?? 0;
  expect((await owner.returnListing(item.id, 'Изменить', revision, 'returned')).ok).toBe(true);
  const edit = await owner.saveListingDraft(item.id, {...item.draft!, description: 'Исправлено'}, 'edit');
  expect(edit.ok).toBe(true);
  if (edit.ok) expect((await owner.submitListing(item.id, edit.application.revision!, 'resubmit')).ok).toBe(true);
  const command = () => decision === 'approve' ? stale.approveListing(item.id, {price: 100, quantity: 1}, 'stale-decision', revision) : stale.rejectListing(item.id, 'Отказ', 'stale-decision', revision);
  expect(await command()).toEqual({ok: false, reason: 'conflict'});
  const before = owner.getSnapshot();
  expect(before.owner.applications.find((entry) => entry.id === item.id)?.status).toBe('pending');
  expect(before.admin.auditEvents.some((event) => event.requestId === 'stale-decision')).toBe(false);
  const key = `botx.scenario.stale-${decision}`;
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  account.revision += 1;
  account.extras.admin.context.permissions = [];
  window.sessionStorage.setItem(key, JSON.stringify(account));
  expect(await command()).toEqual({ok: false, reason: 'denied'});
});


it.each(['approve', 'reject'] as const)('%s records one atomic audit and retains it on retry', async (decision) => {
  const source = setup(`audit-${decision}`);
  const item = source.getSnapshot().listings.find((entry) => entry.id === 'study-bot')!;
  const revision = item.revision ?? 0;
  const execute = () => decision === 'approve' ? source.approveListing(item.id, {price: 100, quantity: 1}, 'audit-command', revision) : source.rejectListing(item.id, 'Причина', 'audit-command', revision);
  const result = await execute();
  expect(result.ok).toBe(true);
  expect(await execute()).toEqual(result);
  const restored = createAppDataSource().getSnapshot();
  expect(restored.listings.find((entry) => entry.id === item.id)).toMatchObject({status: decision === 'approve' ? 'listed' : 'rejected', revision: revision + 1});
  expect(restored.admin.auditEvents.filter((event) => event.requestId === 'audit-command')).toMatchObject([{action: `listing-${decision}`, before: {revision}, after: {revision: revision + 1}}]);
});

it.each(['approve', 'reject'] as const)('%s preserves the application and audit if storage fails', async (decision) => {
  const source = setup(`failed-${decision}`);
  const before = source.getSnapshot();
  const item = before.listings.find((entry) => entry.id === 'study-bot')!;
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('full'); });
  const result = decision === 'approve' ? await source.approveListing(item.id, {price: 100, quantity: 1}, 'failed', item.revision ?? 0) : await source.rejectListing(item.id, 'Причина', 'failed', item.revision ?? 0);
  spy.mockRestore();
  expect(result).toEqual({ok: false, reason: 'storage'});
  expect(source.getSnapshot().listings).toEqual(before.listings);
  expect(source.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
});

it.each(['approve', 'reject'] as const)('%s denies legacy account without structural admin context without writing', async (decision) => {
  const session = `legacy-${decision}`;
  const seed = setup(session);
  const item = seed.getSnapshot().listings.find((entry) => entry.id === 'study-bot')!;
  expect((await seed.returnListing(item.id, 'Начальное решение', item.revision ?? 0, 'seed')).ok).toBe(true);
  const key = `botx.scenario.${session}`;
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  delete account.extras.admin;
  account.extras.owner.applications.find((entry: {id: string}) => entry.id === item.id).status = 'pending';
  account.revision += 1;
  window.sessionStorage.setItem(key, JSON.stringify(account));
  const original = window.sessionStorage.getItem(key);
  const source = createAppDataSource();
  const application = source.getSnapshot().listings.find((entry) => entry.id === item.id)!;
  const call = (withRevision: boolean) => decision === 'approve' ? source.approveListing(item.id, {price: 100, quantity: 1}, `legacy-${withRevision}`, ...(withRevision ? [application.revision ?? 0] : [])) : source.rejectListing(item.id, 'Причина', `legacy-${withRevision}`, ...(withRevision ? [application.revision ?? 0] : []));
  expect(await source.returnListing(item.id, 'Причина', application.revision ?? 0, 'return-denied')).toEqual({ok: false, reason: 'denied'});
  expect(await call(false)).toEqual({ok: false, reason: 'denied'});
  expect(await call(true)).toEqual({ok: false, reason: 'denied'});
  expect(window.sessionStorage.getItem(key)).toEqual(original);
  expect(source.getSnapshot().listings.find((entry) => entry.id === item.id)?.status).toBe('pending');
});

it('validates the ticker and retains the listing parameters and first quote across reload', async () => {
  const source = setup('listing-ticker');
  const item = source.getSnapshot().listings.find(({id}) => id === 'study-bot')!;
  const revision = item.revision ?? 0;
  const before = source.getSnapshot();
  expect(await source.approveListing(item.id, {ticker: 'QST', price: 10_000, quantity: 10_000}, 'duplicate-ticker', revision)).toEqual({ok: false, reason: 'invalid'});
  expect(source.getSnapshot().listings).toEqual(before.listings);
  const result = await source.approveListing(item.id, {ticker: 'STUDY', price: 10_000, quantity: 10_000}, 'valid-ticker', revision);
  expect(result).toMatchObject({ok: true, application: {ticker: 'STUDY', initialPriceMinor: 10_000, issuedQuantity: 10_000}});
  const reloaded = createAppDataSource().getSnapshot();
  expect(reloaded.quotes.find(({symbol}) => symbol === 'STUDY')).toMatchObject({price: 10_000});
  expect(reloaded.owner.bots.find(({applicationId}) => applicationId === item.id)?.listingParameters).toEqual({initialPriceMinor: 10_000, issuedQuantity: 10_000});
  expect(reloaded.admin.auditEvents.filter(({requestId}) => requestId === 'valid-ticker')).toHaveLength(1);
});

it('projects the actual issuance and initial price of a newly listed market', async () => {
  const source = setup('listing-issuance');
  const item = source.getSnapshot().listings.find(({id}) => id === 'study-bot')!;
  expect(await source.approveListing(item.id, {ticker: 'STUDY', price: 12_300, quantity: 240}, 'small-issue', item.revision ?? 0)).toMatchObject({ok: true});
  const quote = source.getSnapshot().quotes.find(({symbol}) => symbol === 'STUDY');
  expect(quote).toMatchObject({price: 12_300, metrics: {basePriceMinor: 12_300, issuedShares: 240, heldShares: 0}});
});

it.each([
  ['price', (item: {input: {price: number; quantity: number; ticker: string}; issuedQuantity: number}) => { item.input.price = -1; }],
  ['quantity', (item: {input: {price: number; quantity: number; ticker: string}; issuedQuantity: number}) => { item.input.quantity = 0; }],
  ['ticker', (item: {input: {price: number; quantity: number; ticker: string}; issuedQuantity: number}) => { item.input.ticker = 'QST'; }],
  ['matching but wrong ticker', (item: {input: {price: number; quantity: number; ticker: string}; issuedQuantity: number; ticker?: string}) => { item.input.ticker = 'QST'; item.ticker = 'QST'; }],
  ['issued quantity', (item: {input: {price: number; quantity: number; ticker: string}; issuedQuantity: number}) => { item.issuedQuantity += 1; }],
])('rejects corrupt persisted listing %s without rewriting it', async (_label, corrupt) => {
  const session = `corrupt-${_label}`;
  const source = setup(session);
  const item = source.getSnapshot().listings.find(({id}) => id === 'study-bot')!;
  expect((await source.approveListing(item.id, {ticker: 'STUDY', price: 12_300, quantity: 240}, 'seed-listing', item.revision ?? 0)).ok).toBe(true);
  const key = `botx.scenario.${session}`;
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  corrupt(account.extras.owner.applications.find((entry: {id: string}) => entry.id === item.id));
  const raw = JSON.stringify(account);
  window.sessionStorage.setItem(key, raw);
  const restored = createAppDataSource();
  expect(restored.getSnapshot().owner.status).toBe('error');
  expect(window.sessionStorage.getItem(key)).toBe(raw);
});


it('restricts market metrics and quote sources after economy permission is removed', async () => {
  const session = 'metrics-denied';
  const source = setup(session);
  const item = source.getSnapshot().listings.find(({id}) => id === 'study-bot')!;
  expect((await source.approveListing(item.id, {price: 100, quantity: 1}, 'seed-denied', item.revision ?? 0)).ok).toBe(true);
  const key = `botx.scenario.${session}`;
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  account.extras.admin.context.permissions = [];
  window.sessionStorage.setItem(key, JSON.stringify(account));
  const restored = createAppDataSource();
  expect(restored.getAdminMarketMetrics('QST')).toEqual({ok: false, reason: 'denied'});
  expect(restored.getExternalQuoteSnapshot()).toEqual({ok: false, reason: 'denied'});
});

it('conserves a newly listed issuance through a purchase and reload', async () => {
  const source = setup('listing-trade-conservation');
  const item = source.getSnapshot().listings.find(({id}) => id === 'study-bot')!;
  expect((await source.approveListing(item.id, {ticker: 'STUDY', price: 12_300, quantity: 240}, 'list-before-trade', item.revision ?? 0)).ok).toBe(true);
  const quote = source.getSnapshot().quotes.find(({symbol}) => symbol === 'STUDY')!;
  expect(quote.execution?.reserveShares).toBe(240);
  const result = await source.buy({id: 'study-purchase', symbol: 'STUDY', quantity: 3, unitPrice: quote.execution!.buyPriceMinor, feeBps: source.getSnapshot().fees.buyBps, quoteRevision: quote.execution!.buyRevision});
  expect(result).toMatchObject({ok: true});
  const restored = createAppDataSource().getSnapshot();
  expect(restored.holdings.STUDY?.quantity).toBe(3);
  expect(restored.quotes.find(({symbol}) => symbol === 'STUDY')).toMatchObject({metrics: {basePriceMinor: 12_300, issuedShares: 240, heldShares: 3}, execution: {reserveShares: 237}});
});

it('rejects inconsistent saved owner listing parameters instead of displaying a different issuance', async () => {
  const session = 'listing-owner-mismatch';
  const source = setup(session);
  const item = source.getSnapshot().listings.find(({id}) => id === 'study-bot')!;
  expect((await source.approveListing(item.id, {ticker: 'STUDY', price: 12_300, quantity: 240}, 'owner-mismatch', item.revision ?? 0)).ok).toBe(true);
  const key = `botx.scenario.${session}`;
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  const bot = account.extras.owner.bots.find((entry: {applicationId: string}) => entry.applicationId === item.id);
  bot.listingParameters = {initialPriceMinor: 12_300, issuedQuantity: 500};
  const raw = JSON.stringify(account);
  window.sessionStorage.setItem(key, raw);
  const restored = createAppDataSource();
  expect(restored.getSnapshot().owner.status).toBe('error');
  expect(restored.getAdminMarketMetrics('QST')).toEqual({ok: false, reason: 'error'});
  expect(window.sessionStorage.getItem(key)).toBe(raw);
});
