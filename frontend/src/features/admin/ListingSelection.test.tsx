import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it} from 'vitest';
import {createAppDataSource} from '../../shared/data/createAppDataSource';
import {ListingsPage} from './ListingsPage';
import {ListingReviewPage} from './ListingReviewPage';
import {AdminListingReturnPage} from './AdminListingReturnPage';

it('selects a stored second pending application and displays its real owner identifier', async () => {
  window.history.replaceState(null, '', '/?scenario=admin-listing-return&session=selection#/');
  const first = createAppDataSource();
  const study = first.getSnapshot().listings.find((item) => item.id === 'study-bot')!;
  await first.returnListing(study.id, 'Уточнить', study.revision ?? 0, 'seed');
  const key = 'botx.scenario.selection';
  const account = JSON.parse(window.sessionStorage.getItem(key)!);
  account.revision += 1;
  account.extras.owner.applications.push({id: 'other-bot', name: 'OtherBot', username: '@other_bot', status: 'pending', applicationNumber: 'BX-L-205', revision: 0});
  account.extras.owner.bots.push({botId: 'telegram-other', applicationId: 'other-bot', ownerId: 'owner-other', name: 'OtherBot', username: '@other_bot'});
  window.sessionStorage.setItem(key, JSON.stringify(account));
  const source = createAppDataSource();
  const snapshot = source.getSnapshot();
  const listings = snapshot.listings;
  const backRef = {current: undefined};
  render(<MemoryRouter initialEntries={['/admin/listings']}><Routes>
    <Route path="/admin/listings" element={<ListingsPage listings={listings} />} />
    <Route path="/admin/listings/:applicationId" element={<ListingReviewPage listings={listings} source={source} backRef={backRef} onHeaderChange={() => {}} />} />
    <Route path="/admin/listings/:applicationId/return" element={<AdminListingReturnPage snapshot={{...snapshot, listings}} source={source} backRef={backRef} onPendingChange={() => {}} />} />
  </Routes></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', {name: /OtherBot/}));
  expect(screen.getByRole('heading', {name: 'OtherBot'})).toBeVisible();
  fireEvent.click(screen.getByRole('button', {name: 'Вернуть на доработку'}));
  expect(screen.getByText('owner-other')).toBeVisible();
  expect(screen.queryByText('Алексей Морозов')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Исправить вторую заявку'}});
  fireEvent.click(screen.getByRole('button', {name: 'Продолжить'}));
  fireEvent.click(screen.getByRole('button', {name: 'Вернуть заявку'}));
  await waitFor(() => expect(source.getSnapshot().listings.find((item) => item.id === 'other-bot')).toMatchObject({status: 'revision', reason: 'Исправить вторую заявку'}));
  expect(source.getSnapshot().listings.find((item) => item.id === 'study-bot')).toMatchObject({status: 'revision', reason: 'Уточнить'});
});

it('keeps large listing prices exact in minor units', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-listing-return&session=precise-listing#/');
  const source = createAppDataSource();
  const listings = source.getSnapshot().listings;
  render(<MemoryRouter initialEntries={['/admin/listings/study-bot']}><Routes><Route path="/admin/listings/:applicationId" element={<ListingReviewPage listings={listings} source={source} backRef={{current: undefined}} onHeaderChange={() => {}} />} /></Routes></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/Начальная цена акции/), {target: {value: '70368744177664,01'}});
  fireEvent.change(screen.getByLabelText(/Количество акций/), {target: {value: '1'}});
  expect(screen.getByText('70 368 744 177 664,01 BC')).toBeVisible();
  fireEvent.change(screen.getByLabelText(/Количество акций/), {target: {value: '2'}});
  expect(screen.getByRole('button', {name: 'Одобрить листинг'})).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/Количество акций/), {target: {value: '1'}});
  fireEvent.change(screen.getByLabelText(/Начальная цена акции/), {target: {value: '90071992547409,92'}});
  expect(screen.getByRole('button', {name: 'Одобрить листинг'})).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/Начальная цена акции/), {target: {value: '70368744177664,01'}});
  fireEvent.click(screen.getByRole('button', {name: 'Одобрить листинг'}));
  fireEvent.click(screen.getByRole('button', {name: 'Разместить акции'}));
  await waitFor(() => expect(source.getSnapshot().listings.find((item) => item.id === 'study-bot')?.input?.price).toBe(7_036_874_417_766_401));
});
