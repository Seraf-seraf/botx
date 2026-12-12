import {render, screen, fireEvent} from '@testing-library/react';
import {expect, vi, it} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import {ServerSource} from '../../shared/data/server-source';
import {TreasuryForm} from './AdminReservePage';
it('requires explicit reserve confirmation and stops on stale preview', async () => {
  const source = new ServerSource('signed');
  vi.spyOn(source.api, 'request').mockResolvedValue({
    confirmation: 'v1',
    targetBeforeMinor: '0',
    targetAfterMinor: '500',
    reserveAfterMinor: '500',
    supplyAfterMinor: '500',
    supplyMinor: '0',
    reserveMinor: '0',
  });
  const send = vi
    .spyOn(source, 'command')
    .mockResolvedValue({
      requestId: 'k',
      kind: 'reserve',
      status: 'rejected',
      code: 'stale',
      amountMinor: '0',
      revision: '2',
    });
  render(
    <MemoryRouter>
      <TreasuryForm kind="reserve" source={source} />
    </MemoryRouter>,
  );
  const field = screen.getByLabelText('Сумма, BC');
  expect(field).toHaveValue('');
  fireEvent.change(field, {target: {value: '5'}});
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'запуск'}});
  fireEvent.click(screen.getByText('Проверить операцию'));
  const button = await screen.findByText('Подтвердить');
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText(/Условия изменились/)).toBeInTheDocument();
  expect(send).toHaveBeenCalledOnce();
  expect(screen.queryByText('Подтвердить')).toBeNull();
});
