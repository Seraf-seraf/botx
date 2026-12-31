import {describe, it, expect, vi} from 'vitest';
import {fireEvent, render, screen} from '@testing-library/react';
import {EconomySettingsForm, groups, parseSetting} from './EconomySettingsForm';
import {ServerSource} from '../../shared/data/server-source';
describe('Настройки экономики', () => {
  it('distinguishes all supported values from missing fields', () => {
    const fields = Object.values(groups).map((group) => group.fields).flat();
    const names = new Set<string>(fields.map((f) => f[0]));
    expect(names.size).toBe(22);
    expect(names.has('dividendEnabled')).toBe(true);
    expect(names.has('rewardEnabled')).toBe(true);
    expect(names.has('rewardRate')).toBe(true);
    for (const key of ['rewardLimitMinor', 'rewardBudgetMinor', 'rewardPeriodSeconds']) expect(names.has(key)).toBe(false);
    for (const [, , kind] of fields) {
      expect(parseSetting(kind, kind === 'flag' ? 'false' : '1')).toBe(
        kind === 'bc' ? '100' : kind === 'flag' ? 'false' : '1',
      );
      expect(parseSetting(kind, '')).toBe('');
    }
    expect(parseSetting('rate', '0')).toBe('0');
    expect(parseSetting('bc', '0,001')).toBeNull();
  });
  it('shows the cost after a reset separately from an explicit zero and warns about unused rates', async () => {
    const source = new ServerSource('signed');
    vi.spyOn(source.api, 'request').mockResolvedValue({
      revision: '2', values: {transferRate: '0'}, resetValues: {transferRate: '0.5', paymentRate: '0.5'},
    });
    render(<EconomySettingsForm source={source} group="fees" />);
    const field = await screen.findByLabelText('Перевод, %');
    expect(screen.getByText('Сейчас · 0,5% по умолчанию')).toBeInTheDocument();
    expect(screen.getByText(/Ставка административных начислений сохраняется, но не применяется/)).toBeInTheDocument();
    fireEvent.change(field, {target: {value: ''}});
    fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Стандартная ставка'}});
    fireEvent.click(screen.getByText('Проверить изменения'));
    expect(screen.getByText('0% → 0,5% по умолчанию')).toBeInTheDocument();
  });
  it('discloses a permission that becomes enabled on reset', async () => {
    const source = new ServerSource('signed');
    vi.spyOn(source.api, 'request').mockResolvedValue({
      revision: '3', values: {rewardEnabled: 'false'}, resetValues: {rewardEnabled: 'true'},
    });
    render(<EconomySettingsForm source={source} group="limits" />);
    fireEvent.change(await screen.findByLabelText('Награды'), {target: {value: ''}});
    fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Возобновить'}});
    fireEvent.click(screen.getByText('Проверить изменения'));
    expect(screen.getByText('Запрещено → Разрешено по умолчанию')).toBeInTheDocument();
  });
  it.each(['confirmed', 'rejected'] as const)('keeps the %s result when reading settings fails', async (status) => {
    const source = new ServerSource('signed');
    const read = vi.spyOn(source.api, 'request')
      .mockResolvedValueOnce({revision: '1', values: {startMinor: '5000000'}})
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({revision: '2', values: {startMinor: status === 'confirmed' ? '4200000' : '4500000'}});
    const send = vi.spyOn(source, 'command').mockResolvedValue({
      status, kind: 'settings', requestId: 's', amountMinor: '0', revision: '2',
    });
    render(<EconomySettingsForm source={source} group="start" />);
    fireEvent.change(await screen.findByLabelText('Стартовый баланс, BC'), {target: {value: '42000'}});
    fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'новый старт'}});
    fireEvent.click(screen.getByText('Проверить изменения'));
    fireEvent.click(screen.getByText('Подтвердить'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось получить');
    expect(screen.getByRole('status')).toHaveTextContent(status === 'confirmed' ? 'Настройки сохранены' : 'Данные изменились');
    fireEvent.click(screen.getByRole('button', {name: 'Повторить'}));
    expect(await screen.findByLabelText('Стартовый баланс, BC')).toHaveValue(status === 'confirmed' ? '42000,00' : '42000');
    expect(screen.getByLabelText('Причина')).toHaveValue(status === 'confirmed' ? '' : 'новый старт');
    expect(read).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('requires review and reloads a changed revision', async () => {
    const source = new ServerSource('signed');
    vi.spyOn(source.api, 'request')
      .mockResolvedValueOnce({revision: '1', values: {startMinor: '5000000'}})
      .mockResolvedValue({revision: '2', values: {startMinor: '4500000'}});
    const send = vi
      .spyOn(source, 'command')
      .mockResolvedValue({
        status: 'rejected',
        kind: 'settings',
        code: 'stale',
        revision: '2',
        amountMinor: '0',
        requestId: 's',
      });
    render(<EconomySettingsForm source={source} group="start" />);
    fireEvent.change(await screen.findByLabelText('Стартовый баланс, BC'), {target: {value: '42000'}});
    fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'новый старт'}});
    fireEvent.click(screen.getByText('Проверить изменения'));
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Подтвердить'));
    expect(await screen.findByText(/Данные изменились/)).toBeInTheDocument();
    expect(await screen.findByLabelText('Стартовый баланс, BC')).toHaveValue('42000');
    expect(send).toHaveBeenCalledWith(
      '/admin/economy/settings',
      expect.objectContaining({values: {startMinor: '4200000'}, expectedRevision: '1'}),
      'PATCH',
    );
  });
});
