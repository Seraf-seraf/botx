import {expect, it, vi} from 'vitest';
import {createAppDataSource} from './createAppDataSource';

it('publishes the selected pending revision, keeps the earlier publication and survives reload', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=approve#/');
  const source = createAppDataSource();
  const before = source.getSnapshot().news;
  const item = before.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  const team = before.publications.find((entry) => entry.publicationId === 'quest-team');
  const history = before.revisions.filter((entry) => entry.publicationId === 'quest-team');
  expect(item).toBeDefined();
  const result = await source.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, 'approve', 'Согласовано', item.revision, 'approve-1');
  expect(result.ok).toBe(true);
  const news = createAppDataSource().getSnapshot().news;
  expect(news.publications.find((entry) => entry.publicationId === item.publicationId)).toMatchObject({title: 'Новые маршруты декабря', version: '2.5'});
  expect(news.publications.find((entry) => entry.publicationId === 'quest-team')).toEqual(team);
  expect(news.revisions.filter((entry) => entry.publicationId === 'quest-team')).toEqual(history);
  expect(await source.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, 'approve', 'Согласовано', item.revision, 'approve-1')).toEqual(result);
});

it.each([['return', 'revision'], ['reject', 'rejected']] as const)('%s retains public history and shows the reason to the author', async (decision, status) => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', `/?scenario=admin-publication-moderation&session=${decision}#/`);
  const source = createAppDataSource();
  const before = source.getSnapshot().news;
  const item = before.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  const result = await source.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, decision, 'Исправить текст', item.revision, decision);
  expect(result).toMatchObject({ok: true, status});
  const restored = createAppDataSource().getSnapshot();
  expect(restored.news.ownerPublications.find((entry) => entry.publicationId === item.publicationId)).toMatchObject({status, decision: {reason: 'Исправить текст'}});
  expect(restored.news.publications).toEqual(before.publications);
  expect(restored.news.revisions).toEqual(before.revisions);
  expect(restored.admin.auditEvents.filter((entry) => entry.requestId === decision)).toHaveLength(1);
});

it('rejects empty reasons, stale or wrong revisions and conflicting request reuse', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=errors#/');
  const source = createAppDataSource();
  const item = source.getSnapshot().news.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  const id = `${item.publicationId}:${item.revision}`;
  expect(await source.moderatePublication(item.publicationId, id, 'approve', ' ', item.revision, 'empty')).toEqual({ok: false, reason: 'invalid'});
  expect(await source.moderatePublication(item.publicationId, 'wrong', 'approve', 'ok', item.revision, 'wrong')).toEqual({ok: false, reason: 'conflict'});
  expect(await source.moderatePublication(item.publicationId, id, 'approve', 'ok', item.revision + 1, 'stale')).toEqual({ok: false, reason: 'conflict'});
  expect((await source.moderatePublication(item.publicationId, id, 'return', 'ok', item.revision, 'same')).ok).toBe(true);
  expect(await source.moderatePublication(item.publicationId, id, 'reject', 'ok', item.revision, 'same')).toEqual({ok: false, reason: 'conflict'});
});

it.each([['return', 'revision'], ['reject', 'rejected']] as const)('%s of an edited publication leaves its public version intact', async (decision, status) => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', `/?scenario=publication-revision-review&session=edit-${decision}#/`);
  const source = createAppDataSource();
  const before = source.getSnapshot().news;
  const item = before.ownerPublications.find((entry) => entry.publicationId === 'quest-team')!;
  const result = await source.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, decision, 'Уточнить', item.revision, `edit-${decision}`);
  expect(result).toMatchObject({ok: true, status});
  const news = createAppDataSource().getSnapshot().news;
  expect(news.ownerPublications.find((entry) => entry.publicationId === item.publicationId)).toMatchObject({status, publishedRevisionId: item.publishedRevisionId, decision: {reason: 'Уточнить'}});
  expect(news.publications).toEqual(before.publications);
  expect(news.revisions).toEqual(before.revisions);
});

it('denies moderation without the structural permission and does not change publication or audit', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=denied#/');
  const source = createAppDataSource();
  await source.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Черновик', body: 'Текст'}, 'seed');
  const key = 'botx.scenario.denied';
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  account.revision += 1;
  account.extras.admin.context.permissions = [];
  window.sessionStorage.setItem(key, JSON.stringify(account));
  const denied = createAppDataSource();
  const before = denied.getSnapshot();
  const item = before.news.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  expect(await denied.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, 'approve', 'Причина', item.revision, 'denied')).toEqual({ok: false, reason: 'denied'});
  expect(denied.getSnapshot().news).toEqual(before.news);
  expect(denied.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
});

it('leaves status and audit unchanged if the atomic write fails', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=storage#/');
  const source = createAppDataSource();
  const before = source.getSnapshot();
  const item = before.news.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage full'); });
  expect(await source.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, 'approve', 'Причина', item.revision, 'storage-error')).toEqual({ok: false, reason: 'storage'});
  setItem.mockRestore();
  expect(source.getSnapshot().news).toEqual(before.news);
  expect(source.getSnapshot().admin.auditEvents).toEqual(before.admin.auditEvents);
  expect(createAppDataSource().getSnapshot().news).toEqual(before.news);
});

it('allows only one decision when two source instances use the same revision', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=race#/');
  const first = createAppDataSource();
  const second = createAppDataSource();
  const item = first.getSnapshot().news.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  const id = `${item.publicationId}:${item.revision}`;
  const [one, two] = await Promise.all([
    first.moderatePublication(item.publicationId, id, 'approve', 'Одобрено', item.revision, 'one'),
    second.moderatePublication(item.publicationId, id, 'reject', 'Отклонено', item.revision, 'two'),
  ]);
  expect(one.ok).toBe(true);
  expect(two).toEqual({ok: false, reason: 'conflict'});
  expect(createAppDataSource().getSnapshot().admin.auditEvents.filter((event) => event.requestId === 'one' || event.requestId === 'two')).toHaveLength(1);
});
