import {describe, expect, it} from 'vitest';
import {DemoDataSource} from './demo-source';
import {createDemoFixtures} from './demo-fixtures';
import {validateListingDraft} from './demo-owner';
import type {AccountStorage} from './storage';

const input = {username: '@study_helper_bot', name: 'StudyBot', description: 'Помогает учиться', category: 'Образование', links: 't.me/study_helper_bot'};

function setup() {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const source = () => new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-draft-empty'});
  return {source, values};
}

describe('listing draft', () => {
  it('persists one draft across retry and reload', async () => {
    const {source} = setup();
    const first = source();
    expect(typeof first.saveListingDraft).toBe('function');
    const saved = await first.saveListingDraft(null, input, 'request-1');
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(await first.saveListingDraft(null, input, 'request-1')).toEqual(saved);
    const restored = source();
    expect(restored.getSnapshot().owner.applications.find((item) => item.id === saved.application.id)).toMatchObject({id: saved.application.id, draft: input, status: 'draft'});
  });
});

it('validates submission fields independently of saving a draft', () => {
  expect(validateListingDraft({...input, username: 'bad username', description: '', links: 'bad'})).toMatchObject(
    {username: expect.any(String), description: expect.any(String), links: expect.any(String)});
});

it('rejects a renamed bot with the same Telegram identity', async () => {
  const data = setup().source();
  const result = await data.saveListingDraft(null, {...input, username: '@quest_new_bot'}, 'duplicate');
  expect(result).toMatchObject({ok: false, reason: 'duplicate', telegramId: '6812345678', bot: {applicationId: 'quest-bot'}});
  expect(data.getSnapshot().owner.applications.filter((item) => item.name === input.name && item.draft)).toHaveLength(0);
});

it('keeps the original response for a retry after a later edit', async () => {
  const {source} = setup();
  const data = source();
  const first = await data.saveListingDraft(null, input, 'first');
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const edited = {...input, description: 'Новое описание'};
  expect(await data.saveListingDraft(first.application.id, edited, 'second')).toMatchObject({ok: true});
  expect(await source().saveListingDraft(null, input, 'first')).toEqual(first);
  expect(source().getSnapshot().owner.applications.find((item) => item.id === first.application.id)?.draft).toEqual(edited);
});

it('does not change persisted data when storage fails', async () => {
  const {source} = setup();
  const data = source();
  const saved = await data.saveListingDraft(null, input, 'saved');
  expect(saved.ok).toBe(true);
  if (!saved.ok) return;
  const storage: AccountStorage = {getItem: () => { throw new Error('unavailable'); }, setItem: () => { throw new Error('unavailable'); }};
  const failing = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}});
  expect(await failing.saveListingDraft(saved.application.id, {...input, name: 'Изменённое'}, 'failure')).toEqual({ok: false, reason: 'storage'});
  expect(source().getSnapshot().owner.applications.find((item) => item.id === saved.application.id)?.draft).toEqual(input);
});

it('saves an empty draft and preserves an arbitrary username and contact after editing and reload', async () => {
  const {source} = setup();
  const data = source();
  const empty = {username: '', name: '', description: '', category: '', links: '', contact: ''};
  const saved = await data.saveListingDraft(null, empty, 'empty');
  expect(saved.ok).toBe(true);
  if (!saved.ok) return;
  const edited = {...empty, username: '@new_unlisted_bot', name: 'Новый бот', contact: '@owner'};
  expect(await data.saveListingDraft(saved.application.id, edited, 'edit')).toMatchObject({ok: true});
  const restored = source().getSnapshot().owner;
  expect(restored.applications.find((item) => item.id === saved.application.id)?.draft).toEqual(edited);
  expect(restored.bots.find((bot) => bot.applicationId === saved.application.id)).toMatchObject({name: 'Новый бот', username: '@new_unlisted_bot'});
});

it('does not replace an unresolved draft when its username resolves to an already listed bot', async () => {
  const {source} = setup();
  const data = source();
  const original = {...input, username: '@another_bot'};
  const saved = await data.saveListingDraft(null, original, 'unresolved');
  expect(saved.ok).toBe(true);
  if (!saved.ok) return;
  expect(await data.saveListingDraft(saved.application.id, {...original, username: '@quest_new_bot'}, 'resolved')).toMatchObject({ok: false, reason: 'duplicate', telegramId: '6812345678'});
  expect(source().getSnapshot().owner.applications.find((item) => item.id === saved.application.id)?.draft).toEqual(original);
});
