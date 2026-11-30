import {act, fireEvent, render, screen} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it, vi} from 'vitest';
import type {ListingResult} from '../../shared/data/contracts';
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
