import {createElement} from 'react';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it} from 'vitest';
import {ListingSubmissionPage} from '../../features/owner/ListingSubmissionPage';
import {DemoDataSource} from './demo-source';
import {createDemoFixtures, FILLED_LISTING_DRAFT} from './demo-fixtures';
import type {AccountStorage} from './storage';

function setup(scenario: 'listing-review-ready' | 'listing-returned' | 'listing-rejected-owner' | 'listing-approved-owner' | 'listing-listed-owner'): () => DemoDataSource {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  return () => new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario});
}

it('submits a verified draft once and preserves it on retry and reload', async () => {
  const source = setup('listing-review-ready');
  const data = source();
  const application = data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')!;
  const [first, second] = await Promise.all([data.submitListing(application.id, application.revision ?? 0, 'submit-1'), data.submitListing(application.id, application.revision ?? 0, 'submit-1')]);
  expect(first).toMatchObject({ok: true, application: {id: 'study-bot', status: 'pending', draft: FILLED_LISTING_DRAFT}});
  expect(second).toEqual(first);
  expect(source().getSnapshot().owner.applications.filter((item) => item.id === 'study-bot')).toHaveLength(1);
  expect(await source().checkListingStatus('study-bot')).toMatchObject({ok: true, application: {status: 'pending'}});
  expect(await source().submitListing('study-bot', 0, 'another')).toEqual({ok: false, reason: 'invalid'});
});

it('rejects unverified, invalid and stale submissions without changing data', async () => {
  const source = setup('listing-review-ready');
  const data = source();
  const before = data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')!;
  expect(await data.submitListing('study-bot', (before.revision ?? 0) + 1, 'stale')).toEqual({ok: false, reason: 'invalid'});
  expect(await data.submitListing('missing', 0, 'missing')).toEqual({ok: false, reason: 'invalid'});
  expect(data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')).toEqual(before);
});

it('keeps the returned application and decision while saving its corrected draft', async () => {
  const source = setup('listing-returned');
  const data = source();
  const before = data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')!;
  expect(before).toMatchObject({status: 'revision', reason: expect.any(String), moderator: expect.any(String), decisionAt: expect.any(Number), draft: FILLED_LISTING_DRAFT});
  const draft = {...FILLED_LISTING_DRAFT, description: 'Исправленное описание'};
  expect(await data.saveListingDraft('study-bot', draft, 'edit-1')).toMatchObject({ok: true, application: {id: 'study-bot', status: 'revision', draft}});
  const saved = source().getSnapshot().owner.applications.find((item) => item.id === 'study-bot')!;
  expect(saved).toMatchObject({status: 'revision', reason: before.reason, draft});
  expect(await source().submitListing('study-bot', saved.revision ?? 0, 'resubmit')).toMatchObject({ok: true, application: {status: 'pending', draft}});
});

it('retains rejection and opens the market only for listed', async () => {
  for (const [scenario, status, visible] of [['listing-rejected-owner', 'rejected', false], ['listing-approved-owner', 'approved', false], ['listing-listed-owner', 'listed', true]] as const) {
    const data = setup(scenario)();
    const result = await data.checkListingStatus('study-bot');
    expect(result).toMatchObject({ok: true, application: {status}});
    if (status === 'rejected') expect(result).toMatchObject({application: {reason: expect.any(String), moderator: expect.any(String), decisionAt: expect.any(Number)}});
    expect(data.getSnapshot().quotes.some((quote) => quote.symbol === 'STUDY')).toBe(visible);
  }
});

it('requires valid fields and verified management and preserves data on storage failure', async () => {
  const now = () => Date.UTC(2026, 10, 29);
  const make = (scenario: string, storage?: AccountStorage): DemoDataSource => {
    const values = new Map<string, string>();
    const store: AccountStorage = storage ?? {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
    return new DemoDataSource({storage: store, initial: createDemoFixtures, now, random: () => 0.5, schedule: () => () => {}, scenario});
  };
  const unverified = make('owner-verification-pending');
  expect(await unverified.submitListing('study-bot', 0, 'unverified')).toEqual({ok: false, reason: 'invalid'});
  const invalid = make('listing-review-ready');
  const saved = await invalid.saveListingDraft('study-bot', {...FILLED_LISTING_DRAFT, description: ''}, 'invalid-draft');
  expect(saved.ok).toBe(true);
  if (saved.ok) expect(await invalid.submitListing('study-bot', saved.application.revision ?? 0, 'invalid')).toEqual({ok: false, reason: 'invalid'});
  const storage: AccountStorage = {getItem: () => null, setItem: () => { throw new Error('unavailable'); }};
  const data = make('listing-review-ready', storage);
  const before = data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot');
  expect(await data.submitListing('study-bot', 0, 'failure')).toEqual({ok: false, reason: 'storage'});
  expect(data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')).toEqual(before);
});

it('records moderator and timestamp on an administrator rejection', async () => {
  const source = setup('listing-review-ready');
  const data = source();
  expect((await data.submitListing('study-bot', 0, 'submit')).ok).toBe(true);
  expect(await data.rejectListing('study-bot', 'Причина отказа', 'reject')).toMatchObject({ok: true, application: {status: 'rejected', reason: 'Причина отказа', moderator: expect.any(String), decisionAt: expect.any(Number)}});
});

it('recovers an unknown submission response through the persisted status without duplicating it', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const data = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-review-ready', waitForTrade: async () => { throw new Error('response lost'); }});
  expect(await data.submitListing('study-bot', 0, 'lost-response')).toEqual({ok: false, reason: 'unknown'});
  expect(await data.checkListingStatus('study-bot')).toMatchObject({ok: true, application: {status: 'pending', submitRequestId: 'lost-response'}});
  expect(data.getSnapshot().owner.applications.filter((item) => item.id === 'study-bot')).toHaveLength(1);
});

it('asks to check an unknown result before continuing to the confirmed status', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-review-ready', waitForTrade: async () => { throw new Error('response lost'); }});
  const application = source.getSnapshot().owner.applications.find((item) => item.id === 'study-bot');
  const view = render(createElement(MemoryRouter, {initialEntries: ['/review']}, createElement(Routes, null,
    createElement(Route, {path: '/review', element: createElement(ListingSubmissionPage, {source, application, backRef: {current: undefined}, onHeaderChange: () => {}})}),
    createElement(Route, {path: '/owner/applications/study-bot/status', element: createElement('p', null, 'Подтверждённый статус')}))));
  fireEvent.click(screen.getByRole('button', {name: 'Отправить заявку'}));
  await screen.findByRole('alert');
  expect(screen.queryByRole('button', {name: 'Отправить заявку'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Проверить статус'}));
  await waitFor(() => expect(screen.getByText('Подтверждённый статус')).toBeTruthy());
  view.unmount();
});

it('retains verification only for the same Telegram identity and rechecks a returned application after a change', async () => {
  const sameSource = setup('listing-review-ready');
  const same = sameSource();
  const preserved = await same.saveListingDraft('study-bot', {...FILLED_LISTING_DRAFT, username: 'STUDY_HELPER_BOT', description: 'Новое описание'}, 'same-username');
  expect(preserved).toMatchObject({ok: true, application: {managementVerification: 'verified', verification: {status: 'verified'}, draft: {description: 'Новое описание'}}});
  const alias = await same.saveListingDraft('study-bot', {...FILLED_LISTING_DRAFT, username: '@study_bot'}, 'same-identity');
  expect(alias).toMatchObject({ok: true, application: {managementVerification: 'verified', verification: {status: 'verified'}}});

  const returned = setup('listing-returned')();
  const input = {...FILLED_LISTING_DRAFT, username: '@different_bot', description: 'Сохранённое исправление'};
  const changed = await returned.saveListingDraft('study-bot', input, 'new-identity');
  expect(changed).toMatchObject({ok: true, application: {status: 'revision', managementVerification: 'unverified', draft: input}});
  if (!changed.ok) throw new Error('draft save failed');
  expect(changed.application.verification).toBeUndefined();
  expect(await returned.submitListing('study-bot', changed.application.revision ?? 0, 'too-early')).toEqual({ok: false, reason: 'invalid'});
  expect(await returned.requestBotVerification('study-bot', '@alexey_m', 'new-verification')).toMatchObject({ok: true, verification: {status: 'pending'}});
  expect(await returned.checkBotVerification('study-bot', 'new-verification')).toMatchObject({ok: true, verification: {status: 'verified'}});
  expect(await returned.submitListing('study-bot', changed.application.revision ?? 0, 'resubmit-new')).toMatchObject({ok: true, application: {status: 'pending', draft: input}});
});
