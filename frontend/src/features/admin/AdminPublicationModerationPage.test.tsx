import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it, vi} from 'vitest';
import type {ModerationResult} from '../../shared/data/admin-contracts';
import {createAppDataSource} from '../../shared/data/createAppDataSource';
import {AdminPublicationModerationPage} from './AdminPublicationModerationPage';

it('locks the reason and back action until the pending decision finishes', async () => {
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=pending-ui#/');
  const source = createAppDataSource();
  let resolve!: (value: ModerationResult) => void;
  const moderate = vi.spyOn(source, 'moderatePublication').mockImplementation(() => new Promise((done) => {resolve = done;}));
  const backRef: {current: (() => void) | undefined} = {current: undefined};
  const onPendingChange = vi.fn();
  render(<MemoryRouter initialEntries={['/admin/publications/owner-quest-december']}><Routes><Route path="/admin/publications/:publicationId" element={<AdminPublicationModerationPage snapshot={source.getSnapshot()} source={source} view="detail" backRef={backRef} onPendingChange={onPendingChange} />} /></Routes></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', {name: 'Одобрить'}));
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Проверено'}});
  fireEvent.click(screen.getByRole('button', {name: 'Подтвердить'}));
  expect(screen.getByLabelText('Причина')).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Подтвердить'})).toBeDisabled();
  act(() => backRef.current?.());
  expect(screen.getByLabelText('Причина')).toHaveValue('Проверено');
  expect(moderate).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ok: false, reason: 'storage'}));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Не удалось сохранить'));
  expect(screen.getByLabelText('Причина')).toHaveValue('Проверено');
  expect(screen.getByLabelText('Причина')).toBeEnabled();
  expect(onPendingChange.mock.calls.map(([pending]) => pending)).toEqual([true, false]);
});
