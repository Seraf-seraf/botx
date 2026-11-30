import {expect, it} from 'vitest';
import {createAppDataSource} from './createAppDataSource';
import {readAccount, writeAccount} from './storage';

it('persists a returned publication correction without changing the December draft', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=publication-returned&session=returned#/');
  const source = createAppDataSource();
  const before = source.getSnapshot().news.ownerPublications;
  const returned = before.find((item) => item.publicationId === 'owner-quest-maintenance')!;
  const december = before.find((item) => item.publicationId === 'owner-quest-december');
  expect(returned.status).toBe('revision');
  expect(returned.decision?.moderator).toBe('Мария Иванова');
  const draft = {...returned.draft, body: '30 ноября с 03:00 до 03:20 (UTC+6) поиск и запуск квестов недоступны.'};
  const saved = await source.savePublicationDraft(returned.botId, returned.publicationId, draft, 'correction');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error(saved.reason);
  const submitted = await source.submitPublication(returned.publicationId, saved.publication.revision, 'submit-correction');
  expect(submitted.ok).toBe(true);
  const restored = createAppDataSource().getSnapshot().news.ownerPublications;
  expect(restored.find((item) => item.publicationId === returned.publicationId)).toMatchObject({status: 'review', decision: returned.decision});
  expect(await source.submitPublication(returned.publicationId, saved.publication.revision, 'submit-correction')).toEqual(submitted);
  expect(await source.submitPublication(returned.publicationId, saved.publication.revision, 'another-submit')).toEqual({ok: false, reason: 'conflict'});
  expect(restored.find((item) => item.publicationId === 'owner-quest-december')).toEqual(december);
});

it('keeps the published text and history while a new revision is reviewed', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=publication-published&session=revision#/');
  const source = createAppDataSource();
  const initial = source.getSnapshot().news;
  const published = initial.publications.find((item) => item.publicationId === 'quest-team')!;
  const owner = initial.ownerPublications.find((item) => item.publicationId === published.publicationId)!;
  const history = initial.revisions.filter((item) => item.publicationId === published.publicationId);
  const saved = await source.savePublicationDraft(owner.botId, owner.publicationId, {...owner.draft, body: 'Новый текст'}, 'revision-save');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error(saved.reason);
  expect(await source.submitPublication(owner.publicationId, saved.publication.revision - 1, 'stale-revision')).toEqual({ok: false, reason: 'conflict'});
  const submitted = await source.submitPublication(owner.publicationId, saved.publication.revision, 'revision-submit');
  expect(submitted.ok).toBe(true);
  const restored = createAppDataSource().getSnapshot().news;
  expect(restored.publications.find((item) => item.publicationId === published.publicationId)).toEqual(published);
  expect(restored.revisions.filter((item) => item.publicationId === published.publicationId)).toEqual(history);
  expect(restored.ownerPublications.find((item) => item.publicationId === published.publicationId)).toMatchObject({status: 'published', publishedRevisionId: published.revisionId, draftRevision: {status: 'review', draft: {body: 'Новый текст'}}});
});

it('preserves a rejected decision and rejects edits while a revision is under review', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=publication-rejected&session=rejected#/');
  const rejected = createAppDataSource().getSnapshot().news.ownerPublications.find((item) => item.publicationId === 'owner-quest-maintenance');
  expect(rejected).toMatchObject({status: 'rejected', decision: {reason: 'Публикация содержит ссылки, не относящиеся к QuestBot.', moderator: 'Мария Иванова'}});
  window.history.replaceState(null, '', '/?scenario=publication-revision-review&session=pending#/');
  const source = createAppDataSource();
  const pending = source.getSnapshot().news.ownerPublications.find((item) => item.publicationId === 'quest-team')!;
  expect(await source.savePublicationDraft(pending.botId, pending.publicationId, pending.draft, 'pending-save')).toEqual({ok: false, reason: 'conflict'});
  expect(createAppDataSource().getSnapshot().news.ownerPublications.find((item) => item.publicationId === 'quest-team')).toEqual(pending);
});

it('exposes the existing public publication to its owner with clean ordinary storage', () => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/#/');
  const news = createAppDataSource().getSnapshot().news;
  const published = news.publications.find((item) => item.publicationId === 'quest-team')!;
  expect(news.ownerPublications.find((item) => item.publicationId === published.publicationId)).toMatchObject({botId: 'telegram-1001', status: 'published', publishedRevisionId: published.revisionId});
});

it('keeps an earlier saved draft when the owner submits a revision in ordinary storage', async () => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/#/');
  const old = createAppDataSource();
  const savedDraft = await old.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Старый черновик', body: 'Сохранённый текст'}, 'old-draft');
  expect(savedDraft.ok).toBe(true);
  if (!savedDraft.ok) throw new Error(savedDraft.reason);
  const account = readAccount(window.localStorage)!;
  const prior = account.extras!.publications as {publications: readonly import('./news-contracts').OwnerPublication[]; records: readonly unknown[]};
  writeAccount(window.localStorage, {...account, extras: {...account.extras, publications: {...prior, publications: prior.publications.filter((entry) => entry.publicationId !== 'quest-team')}}});
  const source = createAppDataSource();
  const news = source.getSnapshot().news;
  const original = news.publications.find((item) => item.publicationId === 'quest-team')!;
  const history = news.revisions.filter((item) => item.publicationId === 'quest-team');
  const item = news.ownerPublications.find((entry) => entry.publicationId === 'quest-team');
  expect(item).toBeDefined();
  if (!item) throw new Error('Published owner record missing');
  const saved = await source.savePublicationDraft(item.botId, item.publicationId, {...item.draft, body: 'Изменённая версия'}, 'ordinary-revision');
  expect(saved.ok).toBe(true);
  if (!saved.ok) throw new Error(saved.reason);
  expect((await source.submitPublication(item.publicationId, saved.publication.revision, 'ordinary-submit')).ok).toBe(true);
  const restored = createAppDataSource().getSnapshot().news;
  expect(restored.ownerPublications.find((entry) => entry.publicationId === savedDraft.publication.publicationId)).toEqual(savedDraft.publication);
  expect(restored.ownerPublications.find((entry) => entry.publicationId === item.publicationId)).toMatchObject({status: 'published', draftRevision: {status: 'review'}});
  expect(restored.publications.find((entry) => entry.publicationId === item.publicationId)).toEqual(original);
  expect(restored.revisions.filter((entry) => entry.publicationId === item.publicationId)).toEqual(history);
});

it('does not overwrite an unrecognised saved publication record', async () => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/#/');
  const source = createAppDataSource();
  const saved = await source.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Существующий', body: 'Текст'}, 'original');
  expect(saved.ok).toBe(true);
  const account = readAccount(window.localStorage)!;
  const existing = account.extras!.publications as {publications: readonly unknown[]; records: readonly unknown[]};
  writeAccount(window.localStorage, {...account, revision: account.revision + 1, extras: {...account.extras, publications: {...existing, publications: [...existing.publications, {publicationId: 'future-record', futureSchema: true}]}}});
  const before = window.localStorage.getItem('botx.demo.v2');
  const current = createAppDataSource();
  const team = current.getSnapshot().news.ownerPublications.find((item) => item.publicationId === 'quest-team')!;
  expect(await current.savePublicationDraft(team.botId, team.publicationId, team.draft, 'future-save')).toEqual({ok: false, reason: 'storage'});
  expect(window.localStorage.getItem('botx.demo.v2')).toBe(before);
});

it.each([
  ['container string', 'future-format'],
  ['container array', []],
  ['container null', null],
  ['records object', {publications: [], records: {future: true}}],
  ['records null', {publications: [], records: null}],
  ['records entry', {publications: [], records: [{future: true}]}],
  ['records result', {publications: [], records: [{requestId: 'old', kind: 'save', payload: '{}', result: {ok: true, publication: null}}]}],
])('retains the complete account for an unknown %s', async (_label, publications) => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/#/');
  const initial = createAppDataSource();
  const saved = await initial.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Старый', body: 'Текст'}, 'seed');
  expect(saved.ok).toBe(true);
  const account = readAccount(window.localStorage)!;
  writeAccount(window.localStorage, {...account, revision: account.revision + 1, extras: {...account.extras, publications, unrelated: {keep: true}}});
  const before = window.localStorage.getItem('botx.demo.v2');
  const source = createAppDataSource();
  expect(await source.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Новый', body: 'Ввод'}, 'new')).toEqual({ok: false, reason: 'storage'});
  expect(window.localStorage.getItem('botx.demo.v2')).toBe(before);
});

it('keeps extension fields and accepts a known older registry without records', async () => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/#/');
  const source = createAppDataSource();
  const seed = await source.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Старый', body: 'Текст'}, 'seed-legacy');
  expect(seed.ok).toBe(true);
  const account = readAccount(window.localStorage)!;
  const registry = account.extras!.publications as {publications: readonly unknown[]};
  writeAccount(window.localStorage, {...account, revision: account.revision + 1, extras: {...account.extras, publications: {publications: registry.publications, extension: {preserve: true}}, unrelated: {preserve: 1}}});
  const reloaded = createAppDataSource();
  const result = await reloaded.savePublicationDraft('telegram-1001', null, {category: 'update', title: 'Новый', body: 'Текст'}, 'legacy-save');
  expect(result.ok).toBe(true);
  expect(readAccount(window.localStorage)?.extras).toMatchObject({unrelated: {preserve: 1}, publications: {extension: {preserve: true}, publications: expect.arrayContaining([expect.objectContaining({publicationId: seed.ok && seed.publication.publicationId})])}});
});
