import {expect, it} from 'vitest';
import {createAppDataSource} from './createAppDataSource';

it('saves, restores and submits a draft without publishing it', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=publication-new&session=publication-test#/');
  const source = createAppDataSource();
  const save = Reflect.get(source, 'savePublicationDraft');
  expect(save).toBeTypeOf('function');
  const draft = {category: 'patchnote', title: 'Новые маршруты декабря', body: 'Мой текст', version: '2.5'} as const;
  const saved = await save('telegram-1001', null, draft, 'save-1');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error(saved.reason);
  const restored = createAppDataSource();
  expect(Reflect.get(restored.getSnapshot().news, 'ownerPublications')).toContainEqual(saved.publication);
  const submit = Reflect.get(restored, 'submitPublication');
  const result = await submit(saved.publication.publicationId, saved.publication.revision, 'submit-1');
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.publication.status).toBe('review');
  expect(await submit(saved.publication.publicationId, saved.publication.revision, 'submit-1')).toEqual(result);
  expect(restored.getSnapshot().news.publications.some((item) => item.publicationId === saved.publication.publicationId)).toBe(false);
});


it('keeps saved content after failure, rejects changed request IDs and stale revisions', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=publication-save-error&session=errors#/');
  const source = createAppDataSource();
  const draft = {category: 'update', title: 'Заголовок', body: 'Текст'} as const;
  const previous = source.getSnapshot().news.ownerPublications[0];
  expect(await source.savePublicationDraft('telegram-1001', previous!.publicationId, draft, 'retry')).toEqual({ok: false, reason: 'storage'});
  expect(createAppDataSource().getSnapshot().news.ownerPublications[0]).toEqual(previous);
  const saved = await source.savePublicationDraft('telegram-1001', previous!.publicationId, draft, 'retry');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error(saved.reason);
  expect(await source.savePublicationDraft('telegram-1001', previous!.publicationId, {...draft, body: 'Другое'}, 'retry')).toEqual({ok: false, reason: 'invalid'});
  expect(await source.submitPublication(saved.publication.publicationId, saved.publication.revision - 1, 'stale')).toEqual({ok: false, reason: 'conflict'});
  expect(createAppDataSource().getSnapshot().news.ownerPublications.find((item) => item.publicationId === previous!.publicationId)?.draft).toEqual(draft);
});

it('denies submission without rights while retaining the draft', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=publication-no-rights&session=denied#/');
  const source = createAppDataSource();
  const draft = source.getSnapshot().news.ownerPublications[0]!;
  expect(await source.submitPublication(draft.publicationId, draft.revision, 'denied')).toEqual({ok: false, reason: 'denied'});
  expect(source.getSnapshot().news.ownerPublications[0]).toEqual(draft);
});
