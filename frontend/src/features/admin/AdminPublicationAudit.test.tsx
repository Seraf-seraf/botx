import {render, screen} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {expect, it} from 'vitest';
import {createAppDataSource} from '../../shared/data/createAppDataSource';
import {AdminAuditPage} from './AdminAuditPage';

it('describes a publication moderation event in the audit', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=admin-publication-moderation&session=audit#/');
  const source = createAppDataSource();
  const item = source.getSnapshot().news.ownerPublications.find((entry) => entry.draft.version === '2.5')!;
  const result = await source.moderatePublication(item.publicationId, `${item.publicationId}:${item.revision}`, 'return', 'Уточнить', item.revision, 'audit');
  if (!result.ok) throw new Error(result.reason);
  render(<MemoryRouter initialEntries={[`/admin/audit/${result.auditEventId}`]}><Routes><Route path="/admin/audit/:eventId" element={<AdminAuditPage snapshot={source.getSnapshot()} />} /></Routes></MemoryRouter>);
  expect(screen.getByText('Публикация')).toBeInTheDocument();
  expect(screen.getByText('Возвращено')).toBeInTheDocument();
  expect(screen.getByText('Уточнить')).toBeInTheDocument();
});
