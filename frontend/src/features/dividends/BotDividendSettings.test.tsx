import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {ReactElement} from 'react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ApiError} from '../../shared/data/economy-client';
import {ServerSource} from '../../shared/data/server-source';
import {EconomySettingsForm} from '../admin/EconomySettingsForm';

const path = '/bots/17/dividends/settings';
const defaults = {dividendEnabled: 'true', dividendBaseRate: '1', dividendMaxBonusRate: '2', dividendCostShareRate: '66.67'};
const settings = {
  botId: '17', username: 'market_bot', revision: '0', defaultRevision: '0', values: {}, resetValues: defaults,
  current: {day: '2026-03-05', enabled: false, baseRate: '1', maxBonusRate: '2', costShareRate: '66.67'},
  effectiveDay: '2026-03-06',
};
const receipt = {kind: 'settings', requestId: 'abc', status: 'confirmed', amountMinor: '0', revision: '1'} as const;

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-03-05T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

function review(): void {
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Смена ставок'}});
  fireEvent.click(screen.getByText('Проверить изменения'));
}

it('reads only the selected bot and submits explicit zero rates with both initial revisions', async () => {
  const source = new ServerSource('owner');
  const read = vi.spyOn(source.api, 'request').mockResolvedValue(settings);
  const send = vi.spyOn(source, 'command').mockResolvedValue(receipt);
  render(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  const base = await screen.findByLabelText('Базовая ставка, %');
  expect(read.mock.calls.map(([url]) => url)).toEqual([path]);
  expect(screen.getByRole('heading', {name: 'Дивиденды @market_bot'})).toBeVisible();
  expect(screen.getByText(/из кошелька бота.*только его выплаты/)).toBeVisible();
  expect(screen.getByText('Сейчас начисление отключено.')).toBeVisible();
  const midnight = new Date('2026-03-06T00:00:00Z');
  const localTime = midnight.toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'});
  expect(screen.getByRole('time')).toHaveTextContent(`${midnight.getDate()} марта, ${localTime}`);
  expect(base).toHaveValue('');
  expect(base).toHaveAttribute('placeholder', '1');
  expect(screen.getByLabelText('Доля издержек на бонус, %')).toHaveAttribute('placeholder', '66,67');
  expect(screen.getByLabelText('Начисление дивидендов')).toHaveValue('');
  expect(screen.getByRole('option', {name: 'Включено по умолчанию'})).toBeVisible();
  expect(screen.queryByText('Вернуть общие настройки')).toBeNull();
  fireEvent.change(base, {target: {value: '0'}});
  fireEvent.change(screen.getByLabelText('Максимальный бонус, %'), {target: {value: '100'}});
  fireEvent.change(screen.getByLabelText('Начисление дивидендов'), {target: {value: 'false'}});
  expect(screen.queryByText(/В плане/)).toBeNull();
  review();
  expect(screen.getByRole('time')).toHaveAttribute('datetime', '2026-03-06T00:00:00Z');
  expect(screen.getByText(/1% .*→ 0%/)).toBeVisible();
  expect(screen.getByText('Включено по умолчанию → Выключено')).toBeVisible();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Подтвердить'));
  expect(await screen.findByText(/Настройки сохранены/)).toBeVisible();
  expect(send).toHaveBeenCalledWith(path, {
    values: {dividendBaseRate: '0', dividendEnabled: 'false', dividendMaxBonusRate: '100'}, clear: [],
    reason: 'Смена ставок', confirmed: true, expectedRevision: '0', expectedDefaultRevision: '0',
    expectedDividendDay: '2026-03-06',
  }, 'PATCH');
  await waitFor(() => expect(read.mock.calls.map(([url]) => url)).toEqual([path, path]));
});

it('clears only overrides and requires a fresh review when the inherited rate changes', async () => {
  const source = new ServerSource('owner');
  const custom = {...settings, values: {dividendEnabled: 'false', dividendBaseRate: '0'}, revision: '3', defaultRevision: '7'};
  vi.spyOn(source.api, 'request').mockResolvedValueOnce(custom).mockResolvedValue({
    ...custom, defaultRevision: '8', resetValues: {...defaults, dividendBaseRate: '3'},
  });
  const send = vi.spyOn(source, 'command').mockResolvedValue({...receipt, status: 'rejected', code: 'stale'});
  render(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  fireEvent.click(await screen.findByText('Вернуть общие настройки'));
  expect(screen.getByLabelText('Базовая ставка, %')).toHaveValue('');
  review();
  expect(screen.getByText(/0% → 1% /)).toBeVisible();
  fireEvent.click(screen.getByText('Подтвердить'));
  expect(await screen.findByText(/Данные изменились/)).toBeVisible();
  expect(send).toHaveBeenCalledWith(path, expect.objectContaining({
    expectedRevision: '3', expectedDefaultRevision: '7', values: {}, clear: ['dividendEnabled', 'dividendBaseRate'],
  }), 'PATCH');
  expect(await screen.findByLabelText('Базовая ставка, %')).toHaveAttribute('placeholder', '3');
  expect(screen.queryByText('Подтвердить')).toBeNull();
  fireEvent.click(screen.getByText('Проверить изменения'));
  expect(screen.getByText(/0% → 3% /)).toBeVisible();
});

it('does not expose previous data or carry edits across a denied and a different bot', async () => {
  const source = new ServerSource('owner');
  const read = vi.spyOn(source.api, 'request').mockResolvedValueOnce(settings)
    .mockRejectedValueOnce(new ApiError(404, 'not_found'))
    .mockResolvedValue({...settings, botId: '19', username: 'another_bot'});
  const form = (botId: string): ReactElement =>
    <EconomySettingsForm source={source} group="dividends" botId={botId} />;
  const view = render(form('17'));
  fireEvent.change(await screen.findByLabelText('Базовая ставка, %'), {target: {value: '9'}});
  review();
  view.rerender(form('18'));
  expect(screen.queryByText(/@market_bot/)).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('Данные недоступны');
  view.rerender(form('19'));
  expect(await screen.findByLabelText('Базовая ставка, %')).toHaveValue('');
  expect(screen.getByLabelText('Причина')).toHaveValue('');
  expect(read.mock.calls.some(([url]) => url.startsWith('/admin'))).toBe(false);
});

it('does not fall back to admin settings for a malformed ID or accept a response for another bot', async () => {
  const source = new ServerSource('owner');
  const read = vi.spyOn(source.api, 'request').mockResolvedValue({...settings, botId: '51'});
  const view = render(<EconomySettingsForm source={source} group="dividends" botId="" />);
  expect(screen.getByRole('alert')).toHaveTextContent('Бот недоступен');
  expect(read).not.toHaveBeenCalled();
  view.rerender(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось получить');
  expect(screen.queryByText(/@market_bot/)).toBeNull();
  expect(screen.queryByLabelText('Базовая ставка, %')).toBeNull();
  expect(read.mock.calls.map(([url]) => url)).toEqual([path]);
});

it('can reset one rate without overwriting an unchanged flag or another rate', async () => {
  const source = new ServerSource('owner');
  vi.spyOn(source.api, 'request').mockResolvedValue({
    ...settings, values: {dividendBaseRate: '0', dividendEnabled: 'false', dividendCostShareRate: '20'}, revision: '2',
  });
  const send = vi.spyOn(source, 'command').mockResolvedValue(receipt);
  render(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  fireEvent.change(await screen.findByLabelText('Доля издержек на бонус, %'), {target: {value: ''}});
  review();
  expect(screen.getByText('20% → 66,67% по умолчанию')).toBeVisible();
  fireEvent.click(screen.getByText('Подтвердить'));
  expect(await screen.findByText(/Настройки сохранены/)).toBeVisible();
  expect(send).toHaveBeenCalledWith(path, expect.objectContaining({values: {}, clear: ['dividendCostShareRate']}), 'PATCH');
});

it('reconciles an unknown outcome with the original request and reloads the same bot', async () => {
  const source = new ServerSource('owner');
  vi.spyOn(source.api, 'login').mockResolvedValue({id: '31', roles: []});
  vi.spyOn(source, 'refresh').mockResolvedValue();
  await source.start();
  const request = vi.spyOn(source.api, 'request').mockResolvedValueOnce(settings)
    .mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline'));
  render(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  fireEvent.change(await screen.findByLabelText('Базовая ставка, %'), {target: {value: '2,5'}});
  review();
  fireEvent.click(screen.getByText('Подтвердить'));
  expect(await screen.findByText(/Проверьте результат операции/)).toBeVisible();
  expect(screen.getByText('Подтвердить')).toBeDisabled();
  const requestId = source.pendingRequestId;
  expect(requestId).toBeTruthy();
  request.mockResolvedValueOnce({...receipt, requestId})
    .mockResolvedValue({...settings, revision: '1', values: {dividendBaseRate: '2.5'}});
  await act(async () => {await source.recover();});
  expect(await screen.findByLabelText('Базовая ставка, %')).toHaveValue('2.5');
  expect(screen.getByLabelText('Причина')).toHaveValue('');
  expect(request.mock.calls.map(([url]) => url)).toEqual([path, path, '/requests/' + requestId, '/requests/' + requestId, path]);
});

it('refreshes a reopened bot form when a pending change is replayed after reconnecting', async () => {
  const source = new ServerSource('owner');
  vi.spyOn(source.api, 'login').mockResolvedValue({id: '31', roles: []});
  vi.spyOn(source, 'refresh').mockResolvedValue();
  await source.start();
  const request = vi.spyOn(source.api, 'request').mockResolvedValueOnce(settings)
    .mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(settings);
  const form = <EconomySettingsForm source={source} group="dividends" botId="17" />;
  const first = render(form);
  fireEvent.change(await screen.findByLabelText('Базовая ставка, %'), {target: {value: '3'}});
  review();
  fireEvent.click(screen.getByText('Подтвердить'));
  await screen.findByText(/Проверьте результат операции/);
  const requestId = source.pendingRequestId;
  expect(requestId).toBeTruthy();
  first.unmount();
  render(form);
  expect(await screen.findByLabelText('Базовая ставка, %')).toHaveValue('');
  request.mockRejectedValueOnce(new ApiError(404, 'not_found'))
    .mockResolvedValueOnce({...receipt, botId: '17', requestId})
    .mockResolvedValue({...settings, revision: '1', values: {dividendBaseRate: '3'}});
  await act(async () => {await source.recover();});
  expect(source.snapshot().pending).toBe(false);
  expect(await screen.findByLabelText('Базовая ставка, %')).toHaveValue('3');
  expect(request.mock.calls.filter(([, method]) => method === 'PATCH')).toEqual([
    [path, 'PATCH', expect.objectContaining({requestId})], [path, 'PATCH', expect.objectContaining({requestId})],
  ]);
});

it('reloads a response that arrived after the UTC day changed', async () => {
  const source = new ServerSource('owner');
  const read = vi.spyOn(source.api, 'request').mockImplementationOnce(async () => {
    vi.setSystemTime(new Date('2026-03-06T00:00:01Z'));
    return settings;
  }).mockResolvedValue({...settings, effectiveDay: '2026-03-07',
    current: {...settings.current, day: '2026-03-06', enabled: true}});
  render(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  expect(await screen.findByText(/Сейчас начисление включено/)).toBeVisible();
  expect(screen.getByRole('time')).toHaveAttribute('datetime', '2026-03-07T00:00:00Z');
  expect(read).toHaveBeenCalledTimes(2);
});

it('rechecks the same effective date only once if the device clock is ahead', async () => {
  vi.setSystemTime(new Date('2026-03-06T00:00:01Z'));
  const source = new ServerSource('owner');
  const read = vi.spyOn(source.api, 'request').mockResolvedValue(settings);
  render(<EconomySettingsForm source={source} group="dividends" botId="17" />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(await screen.findByLabelText('Базовая ставка, %')).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});
