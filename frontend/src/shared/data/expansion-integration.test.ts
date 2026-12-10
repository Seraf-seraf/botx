import {afterEach, expect, it} from 'vitest';
import {createAppDataSource} from './createAppDataSource';
import {FILLED_LISTING_DRAFT} from './demo-fixtures';

function setup(scenario: string, session = scenario) {
  window.history.replaceState(null, '', `/?scenario=${scenario}&session=${session}#/`);
  return createAppDataSource();
}

afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('создаёт и повторно отправляет одну заявку StudyBot после возврата', async () => {
  const source = setup('expansion-owner-cycle');
  const saved = await source.saveListingDraft(null, FILLED_LISTING_DRAFT, 'draft');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error('draft failed');
  const id = saved.application.id;
  expect((await source.requestBotVerification(id, '@alexey_m', 'verification')).ok).toBe(true);
  expect((await source.checkBotVerification(id, 'verification')).ok).toBe(true);
  const verified = source.getSnapshot().owner.applications.find((item) => item.id === id)!;
  expect((await source.submitListing(id, verified.revision ?? 0, 'submit')).ok).toBe(true);
  const pending = source.getSnapshot().listings.find((item) => item.id === id)!;
  expect((await source.returnListing(id, 'Уточнить описание', pending.revision ?? 0, 'return')).ok).toBe(true);
  const corrected = {...FILLED_LISTING_DRAFT, description: 'Исправленное описание StudyBot'};
  const updated = await source.saveListingDraft(id, corrected, 'edit');
  expect(updated.ok).toBe(true);
  if (!updated.ok) throw new Error('edit failed');
  expect((await source.submitListing(id, updated.application.revision ?? 0, 'resubmit')).ok).toBe(true);
  const applications = setup('expansion-owner-cycle').getSnapshot().owner.applications.filter((item) => item.id === id);
  expect(applications).toMatchObject([{id, status: 'pending', draft: corrected}]);
});

it('публикует 2.5, сохраняя материал 2.4 и его историю', async () => {
  const source = setup('expansion-publication-cycle');
  const before = source.getSnapshot().news;
  const team = before.publications.find((item) => item.publicationId === 'quest-team');
  const history = before.revisions.filter((item) => item.publicationId === 'quest-team');
  const saved = await source.savePublicationDraft('telegram-1001', null, {category: 'patchnote', title: 'Новые маршруты декабря', body: 'Три зимних маршрута откроются 1 декабря.', version: '2.5'}, 'draft');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error('draft failed');
  const item = saved.publication;
  const submitted = await source.submitPublication(item.publicationId, item.revision, 'submit');
  expect(submitted.ok).toBe(true);
  if (!submitted.ok) throw new Error('submit failed');
  const revision = submitted.publication.revision;
  expect((await source.moderatePublication(item.publicationId, `${item.publicationId}:${revision}`, 'approve', 'Согласовано', revision, 'approve')).ok).toBe(true);
  const news = setup('expansion-publication-cycle').getSnapshot().news;
  expect(news.publications.find((entry) => entry.publicationId === item.publicationId)).toMatchObject({version: '2.5'});
  expect(news.publications.find((entry) => entry.publicationId === 'quest-team')).toEqual(team);
  expect(news.revisions.filter((entry) => entry.publicationId === 'quest-team')).toEqual(history);
});

it('сохраняет единый баланс перевода и награды при восстановлении сессии', async () => {
  const source = setup('expansion-wallet-cycle');
  expect(source.getSnapshot().balance).toBe(328000);
  const input = {recipientId: 'maria', amountMinor: 25000, message: 'за квест'};
  const preview = await source.previewTransfer(input);
  expect(preview.ok).toBe(true);
  if (!preview.ok) throw new Error('preview failed');
  const transfer = {...input, requestId: 'transfer', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  expect(await source.sendTransfer(transfer)).toMatchObject({status: 'confirmed', receipt: {debitMinor: 25125, balanceAfterMinor: 302875}});
  const reward = {botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Командный квест', requestId: 'reward'};
  expect(await source.grantReward(reward)).toMatchObject({status: 'confirmed', receipt: {recipientBalanceAfterMinor: 307875}});
  const restored = setup('expansion-wallet-cycle');
  expect(restored.getSnapshot().balance).toBe(307875);
  expect((await restored.sendTransfer(transfer)).status).toBe('confirmed');
  expect((await restored.grantReward(reward)).status).toBe('confirmed');
  expect(restored.getSnapshot().balance).toBe(307875);
  expect(setup('expansion-wallet-cycle', 'fresh').getSnapshot().balance).toBe(328000);
  expect(window.localStorage.getItem('botx.demo.v2')).toBeNull();
});

it('сохраняет подписку и историю 2.4 в той же сессии', async () => {
  const source = setup('expansion-publication-cycle');
  expect((await source.setNewsSubscription('QST', false, 'unsubscribe')).ok).toBe(true);
  expect((await source.setNewsSubscription('QST', true, 'subscribe')).ok).toBe(true);
  const news = setup('expansion-publication-cycle').getSnapshot().news;
  expect(news.subscribedBotIds).toContain('QST');
  expect(news.publications.find((item) => item.publicationId === 'quest-team')).toMatchObject({version: '2.4', revisionId: 'quest-team-2'});
  expect(news.revisions.filter((item) => item.publicationId === 'quest-team').map((item) => item.revisionId)).toEqual(['quest-team-2', 'quest-team-1']);
});

it('останавливает сделки QST и возобновляет их без изменения прежней истории', async () => {
  const source = setup('expansion-wallet-cycle');
  const before = source.getSnapshot();
  const quote = before.quotes.find((item) => item.symbol === 'QST')!;
  expect((await source.setMarketStatus('QST', 'paused', 'Проверка', 0, 'pause')).ok).toBe(true);
  const order = {id: 'order', symbol: 'QST' as const, quantity: 1, unitPrice: quote.price, feeBps: before.fees.buyBps};
  expect((await source.buy(order)).ok).toBe(false);
  expect(source.getSnapshot().holdings).toEqual(before.holdings);
  expect(source.getSnapshot().operations).toEqual(before.operations);
  expect((await source.setMarketStatus('QST', 'active', 'Готово', 1, 'resume')).ok).toBe(true);
  expect((await source.buy({...order, quoteRevision: source.getSnapshot().quotes.find(({symbol}) => symbol === 'QST')!.execution!.buyRevision})).ok).toBe(true);
});

it('применяет новый лимит к следующей награде и сохраняет прежнюю квитанцию', async () => {
  const source = setup('expansion-wallet-cycle');
  const command = {botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Квест', requestId: 'reward-before-limit'};
  const receipt = await source.grantReward(command);
  expect(receipt.status).toBe('confirmed');
  expect((await source.setRewardDailyLimit('telegram-1001', 40000, 'Изменение лимита', 0, 'limit')).ok).toBe(true);
  expect(await source.grantReward({...command, requestId: 'reward-after-limit'})).toMatchObject({status: 'rejected', reason: 'limit'});
  expect(await setup('expansion-wallet-cycle').getReward(command.requestId)).toEqual(receipt);
});

it('сверяет неизвестный перевод после восстановления без повторного списания', async () => {
  const source = setup('transfer-unknown');
  const input = {recipientId: 'maria', amountMinor: 25000, message: ''};
  const preview = await source.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'unknown', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  expect(await source.sendTransfer(command)).toMatchObject({status: 'unknown'});
  const restored = setup('transfer-unknown');
  expect(await restored.sendTransfer({...command, requestId: 'replacement'})).toMatchObject({status: 'blocked'});
  expect(await restored.checkTransfer(command.requestId)).toMatchObject({status: 'confirmed'});
  expect((await restored.sendTransfer(command)).status).toBe('confirmed');
  expect(restored.getSnapshot().balance).toBe(302875);
  expect(restored.getSnapshot().operations.filter((item) => item.id === command.requestId)).toHaveLength(1);
});

it('разделяет исходные сессии эмиссии и корректировки и сохраняет историческую запись', async () => {
  const mint = setup('admin-mint');
  const historical = structuredClone(mint.getSnapshot().admin.auditEvents.find((event) => event.id === 'BX-E-500'));
  expect((await mint.mintBc({amountMinor: 1000000, reason: 'Пополнение', expectedRevision: 0, requestId: 'mint'})).status).toBe('confirmed');
  expect(setup('admin-mint').getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 26000000, totalSupplyMinor: 201000000}});
  const adjustment = setup('admin-adjustment');
  expect((await adjustment.adjustUserBalance({recipientId: 'U-104', amountMinor: 10000, reason: 'Корректировка', expectedRevision: 0, requestId: 'adjust'})).status).toBe('confirmed');
  const restored = setup('admin-adjustment');
  expect(restored.getEconomyView()).toMatchObject({ok: true, view: {systemWalletMinor: 24990000, totalSupplyMinor: 200000000}});
  expect(restored.getSnapshot().admin.auditEvents.find((event) => event.id === 'BX-E-500')).toEqual(historical);
});

it('отзывает разрешение на новые переводы и сохраняет ранее выданную квитанцию', async () => {
  const source = setup('admin-permissions');
  const input = {recipientId: 'maria', amountMinor: 1000, message: ''};
  const preview = await source.previewTransfer(input);
  if (!preview.ok) throw new Error('preview failed');
  const command = {...input, requestId: 'before-revoke', expectedFeeBps: preview.quote.feeBps, expectedQuoteRevision: preview.quote.quoteRevision};
  const receipt = await source.sendTransfer(command);
  expect(receipt.status).toBe('confirmed');
  const permission = source.getSnapshot().transfer!.permissions[0]!;
  expect((await source.revokeTransferPermission(permission.id, 'Доступ больше не требуется', permission.revision, 'revoke')).ok).toBe(true);
  expect(await source.sendTransfer({...command, requestId: 'after-revoke'})).toMatchObject({status: 'rejected', reason: 'denied'});
  expect(await setup('admin-permissions').getTransfer(command.requestId)).toEqual(receipt);
});
