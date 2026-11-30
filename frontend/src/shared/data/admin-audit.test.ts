import {expect, it} from 'vitest';
import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';

it('provides the two historical audit events with their recorded values', () => {
  const source = new DemoDataSource({initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}, scenario: 'admin-audit-history'});
  const events = source.getSnapshot().admin.auditEvents;
  expect(events.map((event) => event.id)).toEqual(expect.arrayContaining(['BX-E-500', 'BX-A-204']));
  expect(events.find((event) => event.id === 'BX-E-500')).toMatchObject({actorName: 'Мария Иванова', reason: 'Пополнение системного резерва', after: {amountMinor: 1_000_000, walletBalanceMinor: 25_000_000}});
  expect(events.find((event) => event.id === 'BX-A-204')).toMatchObject({before: {limitMinor: 400_000}, after: {limitMinor: 500_000}});
});

it('appends without changing historical snapshots and rejects duplicate identifiers or empty reasons', async () => {
  const {appendAuditEvent, selectAuditEvent, selectAuditEvents} = await import('./admin-audit');
  const state = createDemoFixtures(0).admin;
  const original = structuredClone(selectAuditEvent(state, 'BX-E-500'));
  const event = {...state.auditEvents[0]!, id: 'BX-E-501', requestId: 'emission-501', before: {walletBalanceMinor: 25_000_000}, after: {amountMinor: 100_000, walletBalanceMinor: 25_100_000}};
  const next = appendAuditEvent(state, event);
  expect(selectAuditEvents(next)).toHaveLength(3);
  expect(selectAuditEvents(state)).toHaveLength(2);
  expect(selectAuditEvent(next, 'BX-E-500')).toEqual(original);
  event.after.walletBalanceMinor = 1;
  expect(selectAuditEvent(next, 'BX-E-501')?.after.walletBalanceMinor).toBe(25_100_000);
  expect(() => appendAuditEvent(next, event)).toThrow();
  expect(() => appendAuditEvent(next, {...event, id: 'another'})).toThrow();
  expect(() => appendAuditEvent(state, {...event, reason: '  '})).toThrow();
});

it('restores saved audit snapshots without replacing them with fixture values', async () => {
  const {readAccount, writeAccount} = await import('./storage');
  const {readScenario} = await import('./demo-scenarios');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const admin = createDemoFixtures(0).admin;
  const historical = {...admin.auditEvents[0]!, after: {amountMinor: 1_000_000, walletBalanceMinor: 17_000_000}};
  writeAccount(storage, {revision: 3, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: admin.context, auditEvents: [historical]}}});
  const source = new DemoDataSource({storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}, scenario: 'admin-audit-history'});
  expect(source.getSnapshot().admin.auditEvents).toEqual([historical]);
  expect(readAccount(storage)?.revision).toBe(3);
  expect(readScenario(new URL('https://example.test/?scenario=admin-audit-history'))).toBe('admin-audit-history');
  expect(readScenario(new URL('https://example.test/?scenario=admin-shell-states'))).toBe('admin-shell-states');
});

it('preserves restricted context and damaged history across account updates and recovers from a valid revision', async () => {
  const {appendAuditEvent} = await import('./admin-audit');
  const {readAccount, writeAccount} = await import('./storage');
  const values = new Map<string, string>();
  const storage = {getItem: (key: string): string | null => values.get(key) ?? null, setItem: (key: string, value: string): void => { values.set(key, value); }};
  const damaged = {revision: 5, balance: 12345, holdings: {}, operations: [], claimedOn: null, extras: {admin: {context: {actorId: 'limited', permissions: []}, auditEvents: [{id: 'broken'}]}}};
  writeAccount(storage, damaged);
  const options = {storage, initial: createDemoFixtures, now: Date.now, random: () => 0.5, schedule: () => () => {}};
  const source = new DemoDataSource(options);
  expect(source.getSnapshot().admin.context).toEqual(damaged.extras.admin.context);
  expect(source.getSnapshot().admin.auditStatus).toBe('error');
  expect(source.getSnapshot().admin.auditEvents).toEqual([]);
  expect(await source.reloadAdmin('listings')).toEqual({ok: false, reason: 'denied'});
  expect(() => appendAuditEvent(source.getSnapshot().admin, createDemoFixtures(0).admin.auditEvents[0]!)).toThrow();
  const account = readAccount(storage)!;
  writeAccount(storage, {...account, revision: 6, balance: 12346});
  expect(readAccount(storage)?.extras?.admin).toEqual(damaged.extras.admin);
  const restored = createDemoFixtures(0).admin;
  writeAccount(storage, {...account, revision: 7, extras: {admin: {context: {actorId: 'limited', permissions: ['economy']}, auditEvents: restored.auditEvents}}});
  expect(await source.reloadAdmin('economy')).toEqual({ok: false, reason: 'denied'});
  const recovered = new DemoDataSource(options);
  expect(recovered.getSnapshot().admin.auditStatus).toBe('ready');
  expect(recovered.getSnapshot().admin.auditEvents).toEqual(restored.auditEvents);
});
