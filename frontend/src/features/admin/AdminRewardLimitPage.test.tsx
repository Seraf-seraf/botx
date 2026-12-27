import {useSyncExternalStore} from 'react';
import type {ReactElement} from 'react';
import {act, render, screen} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it} from 'vitest';
import {createDemoFixtures} from '../../shared/data/demo-fixtures';
import {DemoDataSource} from '../../shared/data/demo-source';
import {AdminIdentitiesPage} from './AdminIdentitiesPage';

function makeSource(initial = createDemoFixtures) {
  let now = Date.UTC(2026, 10, 29, 8, 50);
  let tick = (): void => {};
  const values = new Map<string, string>();
  const source = new DemoDataSource({initial, storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, now: () => now, random: () => 0.5, schedule: (callback) => { tick = callback; return () => {}; }, scenario: 'admin-identities'});
  return {source, advance: (time: number): void => { now = time; tick(); }};
}
function Live({source}: {source: DemoDataSource}): ReactElement {
  const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot);
  return <Routes><Route path="/admin/bots/:botId" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="bot" />} /></Routes>;
}

it('keeps the active bot account and daily information without quota controls', async (): Promise<void> => {
  const {source, advance} = makeSource();
  source.start();
  source.setActive(true);
  render(<MemoryRouter initialEntries={['/admin/bots/telegram-1001']}><Live source={source} /></MemoryRouter>);
  expect(screen.queryByText(/Лимит наград/)).toBeNull();
  expect(screen.getByText('450 BC')).toBeInTheDocument();
  await act(async (): Promise<void> => {
    await source.grantReward({botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Квест', requestId: 'live'});
  });
  expect(screen.getByText('500 BC')).toBeInTheDocument();
  expect(screen.getByText('12 450 BC')).toBeInTheDocument();
  act((): void => advance(Date.UTC(2026, 10, 30, 0, 0)));
  expect(screen.getAllByText('0 BC').length).toBeGreaterThan(0);
  expect(screen.getByText('12 450 BC')).toBeInTheDocument();
  source.stop();
});

it('shows only this bot’s balance and activity link', () => {
  const initial = (now: number) => {
    const base = createDemoFixtures(now);
    return {...base, owner: {...base.owner, bots: [...base.owner.bots, {botId: 'bot2', ownerId: base.owner.ownerId, applicationId: 'other', name: 'OtherBot', username: '@other_bot', balanceMinor: 100_000}], applications: [...base.owner.applications, {id: 'other', name: 'OtherBot', username: '@other_bot', status: 'listed' as const}]}};
  };
  const {source} = makeSource(initial);
  render(<MemoryRouter initialEntries={['/admin/bots/bot2']}><Live source={source} /></MemoryRouter>);
  expect(screen.queryByRole('link', {name: /Лимит наград/})).toBeNull();
  expect(screen.getByText('1 000 BC')).toBeInTheDocument();
  expect(screen.getByRole('link', {name: /История операций/})).toHaveAttribute('href', '/admin/bots/bot2/activity');
});
