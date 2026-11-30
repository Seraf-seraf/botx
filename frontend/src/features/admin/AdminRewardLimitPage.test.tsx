import {useRef, useSyncExternalStore} from 'react';
import type {ReactElement} from 'react';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it} from 'vitest';
import {createDemoFixtures} from '../../shared/data/demo-fixtures';
import {DemoDataSource} from '../../shared/data/demo-source';
import {AdminRewardLimitPage} from './AdminRewardLimitPage';
import {AdminIdentitiesPage} from './AdminIdentitiesPage';

function makeSource(initial = createDemoFixtures) {
  let now = Date.UTC(2026, 10, 29, 8, 50);
  let tick = (): void => {};
  const values = new Map<string, string>();
  const source = new DemoDataSource({initial, storage: {getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }}, now: () => now, random: () => 0.5, schedule: (callback) => { tick = callback; return () => {}; }, scenario: 'admin-reward-limit'});
  return {source, advance: (time: number): void => { now = time; tick(); }};
}
function Live({source}: {source: DemoDataSource}): ReactElement {
  const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const ref = useRef<(() => void) | undefined>(undefined);
  return <Routes><Route path="/admin/bots/:botId/reward-limit" element={<AdminRewardLimitPage snapshot={snapshot} source={source} backRef={ref} onPendingChange={() => {}} />} /><Route path="/admin/bots/:botId" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="bot" />} /></Routes>;
}
function row(label: string): HTMLElement { return screen.getByText(label, {exact: true}).parentElement!; }

it('updates the open form and confirmation after a reward and the day changes while preserving input', async () => {
  const {source, advance} = makeSource();
  source.start();
  source.setActive(true);
  render(<MemoryRouter initialEntries={['/admin/bots/telegram-1001/reward-limit']}><Live source={source} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/Новый дневной лимит/), {target: {value: '2500'}});
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Причина'}});
  await act(async () => { await source.grantReward({botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Квест', requestId: 'live'}); });
  expect(within(row('Уже выдано')).getByText('500 BC')).toBeInTheDocument();
  expect(within(row('Кошелёк')).getByText('12 450 BC')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Проверить изменение'}));
  expect(within(row('Останется в лимите')).getByText('2 000 BC')).toBeInTheDocument();
  await act(async () => { await source.grantReward({botId: 'telegram-1001', recipientId: 'seraf', amountMinor: 5000, reason: 'Ещё квест', requestId: 'live-confirm'}); });
  expect(within(row('Уже выдано')).getByText('550 BC')).toBeInTheDocument();
  expect(within(row('Останется в лимите')).getByText('1 950 BC')).toBeInTheDocument();
  act(() => advance(Date.UTC(2026, 10, 30, 8, 50)));
  expect(within(row('Уже выдано')).getByText('0 BC')).toBeInTheDocument();
  expect(within(row('Останется в лимите')).getByText('2 500 BC')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Отменить'}));
  expect(screen.getByLabelText('Причина')).toHaveValue('Причина');
  expect(screen.getByLabelText(/Новый дневной лимит/)).toHaveValue('2500');
  expect(within(row('Осталось')).getByText('2 000 BC')).toBeInTheDocument();
  source.stop();
});

it('links the selected funded bot to its own reward limit', () => {
  const initial = (now: number) => {
    const base = createDemoFixtures(now);
    return {...base, owner: {...base.owner, bots: [...base.owner.bots, {botId: 'bot2', ownerId: base.owner.ownerId, applicationId: 'other', name: 'OtherBot', username: '@other_bot', balanceMinor: 100_000}], applications: [...base.owner.applications, {id: 'other', name: 'OtherBot', username: '@other_bot', status: 'listed' as const}]}};
  };
  const {source} = makeSource(initial);
  render(<MemoryRouter initialEntries={['/admin/bots/bot2']}><Live source={source} /></MemoryRouter>);
  const link = screen.getByRole('link', {name: /Лимит наград/});
  expect(link).toHaveAttribute('href', '/admin/bots/bot2/reward-limit');
  fireEvent.click(link);
  expect(screen.getByRole('heading', {name: 'Лимит наград OtherBot'})).toBeInTheDocument();
});

it('shows the latest limit in the open form and confirmation while retaining the original revision for conflict', async () => {
  const {source} = makeSource();
  render(<MemoryRouter initialEntries={['/admin/bots/telegram-1001/reward-limit']}><Live source={source} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/Новый дневной лимит/), {target: {value: '3000'}});
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Моё изменение'}});
  await act(async () => { expect(await source.setRewardDailyLimit('telegram-1001', 250_000, 'Другая вкладка', 0, 'external-1')).toMatchObject({ok: true}); });
  expect(within(row('Лимит')).getByText('2 500 BC')).toBeInTheDocument();
  expect(within(row('Осталось')).getByText('2 050 BC')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Проверить изменение'}));
  expect(within(row('Лимит сейчас')).getByText('2 500 BC')).toBeInTheDocument();
  expect(within(row('Останется в лимите')).getByText('2 550 BC')).toBeInTheDocument();
  await act(async () => { expect(await source.setRewardDailyLimit('telegram-1001', 270_000, 'Ещё изменение', 1, 'external-2')).toMatchObject({ok: true}); });
  expect(within(row('Лимит сейчас')).getByText('2 700 BC')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Сохранить лимит'}));
  expect(await screen.findByRole('heading', {name: 'Данные изменились'})).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Обновить'}));
  expect(await screen.findByLabelText('Причина')).toHaveValue('Моё изменение');
  expect(screen.getByLabelText(/Новый дневной лимит/)).toHaveValue('3000');
  expect(within(row('Лимит')).getByText('2 700 BC')).toBeInTheDocument();
});
