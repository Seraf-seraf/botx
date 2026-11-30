import {expect, it} from 'vitest';
import {DemoDataSource} from './demo-source';
import {createDemoFixtures} from './demo-fixtures';
import type {AccountStorage} from './storage';

it('persists the same pending verification across retries and reload without submitting the listing', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const source = () => new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-draft-filled'});
  const data = source();
  expect(typeof data.requestBotVerification).toBe('function');
  const first = await data.requestBotVerification('study-bot', '@alexey_m', 'verify-1');
  expect(first).toMatchObject({ok: true, verification: {requestId: 'verify-1', status: 'pending', contact: '@alexey_m'}});
  expect(await source().requestBotVerification('study-bot', '@another', 'verify-2')).toEqual(first);
  const application = source().getSnapshot().owner.applications.find((item) => item.id === 'study-bot');
  expect(application).toMatchObject({status: 'draft', managementVerification: 'pending', verification: {requestId: 'verify-1'}});
  expect(source().getSnapshot().quotes.some((item) => item.symbol === 'STUDY')).toBe(false);
});

it('checks only the existing request and preserves the draft and market state', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const source = () => new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-draft-filled'});
  const data = source();
  const draft = {username: '@study_helper_bot', name: 'StudyBot', description: 'Учёба', category: 'Образование', links: '', contact: '@alexey_m'};
  expect((await data.saveListingDraft('study-bot', draft, 'draft-1')).ok).toBe(true);
  expect(await data.requestBotVerification('study-bot', '@alexey_m', 'verify-1')).toMatchObject({ok: true});
  expect(await data.checkBotVerification('study-bot', 'wrong')).toEqual({ok: false, reason: 'invalid'});
  expect(await data.checkBotVerification('study-bot', 'verify-1')).toMatchObject({ok: true, verification: {status: 'verified', requestId: 'verify-1'}});
  expect(source().getSnapshot().owner.applications.find((item) => item.id === 'study-bot')).toMatchObject({status: 'draft', draft, managementVerification: 'verified'});
  expect(source().getSnapshot().quotes.some((item) => item.symbol === 'STUDY')).toBe(false);
});

it('retains failure details and allows a new request without losing the draft', async () => {
  const values = new Map<string, string>();
  const storage: AccountStorage = {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }};
  const source = () => new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'owner-verification-failed'});
  const data = source();
  const before = data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot');
  expect(before?.verification).toMatchObject({status: 'failed', reason: expect.any(String)});
  expect(await data.checkBotVerification('study-bot', 'fixture-verification')).toMatchObject({ok: true, verification: {status: 'failed'}});
  expect(await data.requestBotVerification('study-bot', '@new_contact', 'retry')).toMatchObject({ok: true, verification: {status: 'pending', contact: '@new_contact'}});
  expect(source().getSnapshot().owner.applications.find((item) => item.id === 'study-bot')?.draft).toEqual(before?.draft);
});

it('reports storage failure without changing the displayed application', async () => {
  const storage: AccountStorage = {getItem: () => null, setItem: () => { throw new Error('unavailable'); }};
  const data = new DemoDataSource({storage, initial: createDemoFixtures, now: () => Date.UTC(2026, 10, 29), random: () => 0.5, schedule: () => () => {}, scenario: 'listing-draft-filled'});
  const before = data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot');
  expect(await data.requestBotVerification('study-bot', '@alexey_m', 'request')).toEqual({ok: false, reason: 'storage'});
  expect(data.getSnapshot().owner.applications.find((item) => item.id === 'study-bot')).toEqual(before);
});
