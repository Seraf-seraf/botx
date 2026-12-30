import {act, fireEvent, render, screen} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it, vi} from 'vitest';
import type {ListingResult} from '../../shared/data/contracts';
import {ApiError} from '../../shared/data/economy-client';
import {maxReasonCodePoints} from '../../shared/data/content-validation';
import {createAppDataSource} from '../../shared/data/createAppDataSource';
import {AdminListingReturnPage} from './AdminListingReturnPage';

it.each(['storage', 'conflict', 'denied'] as const)('preserves input and handles %s after pending', async (failure) => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', `/?scenario=admin-listing-return&session=ui-${failure}#/`);
  const source = createAppDataSource();
  let resolve!: (value: ListingResult) => void;
  const command = vi.spyOn(source, 'returnListing').mockImplementation(() => new Promise((done) => {resolve = done;}));
  const backRef: {current: (() => void) | undefined} = {current: undefined};
  const pending = vi.fn();
  render(<MemoryRouter initialEntries={['/admin/listings/study-bot/return']}><Routes><Route path="/admin/listings/:applicationId/return" element={<AdminListingReturnPage snapshot={source.getSnapshot()} source={source} backRef={backRef} onPendingChange={pending} />} /></Routes></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Поправить текст'}});
  fireEvent.click(screen.getByRole('button', {name: 'Продолжить'}));
  fireEvent.click(screen.getByRole('button', {name: 'Вернуть заявку'}));
  expect(screen.getByRole('button', {name: /Возвращаем/})).toBeDisabled();
  act(() => backRef.current?.());
  expect(screen.getByRole('heading', {name: 'Подтвердите возврат'})).toBeVisible();
  expect(command).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ok: false, reason: failure}));
  expect(screen.getByRole('alert')).toBeVisible();
  act(() => backRef.current?.());
  expect(screen.getByLabelText('Причина')).toHaveValue('Поправить текст');
  expect(pending.mock.calls.map(([value]) => value)).toEqual([true, false]);
});

it('counts Unicode code points in a server return reason and refreshes on conflict', async () => {
  const reload = vi.fn();
  const send = vi.fn().mockRejectedValue(new ApiError(409, 'stale'));
  const record = {
    id: '39', ownerId: '44', revision: '6', status: 'pending', updatedAt: '2026-02-01T10:00:00Z',
    verification: {status: 'verified'}, moderation: {},
    draft: {name: 'Факт', username: 'test_bot', category: 'Другое', links: '', description: 'Описание'},
  } as const;
  render(
    <MemoryRouter>
      <AdminListingReturnPage record={record} reload={reload} send={send} backRef={{current: undefined}} />
    </MemoryRouter>,
  );
  const reason = '🟢'.repeat(maxReasonCodePoints);
  const input = screen.getByLabelText('Причина');
  const next = screen.getByRole('button', {name: 'Продолжить'});
  fireEvent.change(input, {target: {value: reason + '!'}});
  expect(next).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Сократите причину до 1024 символов');
  fireEvent.change(input, {target: {value: reason}});
  expect(next).toBeEnabled();
  fireEvent.click(next);
  fireEvent.click(screen.getByRole('button', {name: 'Вернуть заявку'}));
  expect(send).toHaveBeenCalledWith({decision: 'return', reason}, expect.any(String));
  fireEvent.click(await screen.findByText('Обновить заявку'));
  expect(reload).toHaveBeenCalledOnce();
});
