import {act, fireEvent, render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {expect, it, vi} from 'vitest';
import {ApiError} from '../../shared/data/economy-client';
import {ServerSource} from '../../shared/data/server-source';
import {walletEntry} from '../../shared/data/wallet-response';
import {EconomySettingsForm} from '../admin/EconomySettingsForm';
import {ConnectedHistory, ConnectedOperation} from '../wallet/WalletHistoryPage';
import {AdminDividends, MarketYield, PersonalDividends} from './DividendViews';

function localBoundary(day: number): string {
  return new Date(Date.UTC(2026, 2, day)).toLocaleString('ru-RU', {dateStyle: 'short', timeStyle: 'short'});
}

const dividend = {marketId: '4', ticker: 'BOT', day: '2026-03-05', baseMinor: '101', bonusMinor: '4'};
const latest = {...dividend, status: 'pending_reserve', rate: '1.04', baseRate: '1', bonusRate: '0.04'} as const;
const paid = {...dividend, status: 'paid', amountMinor: '105', operationId: '11'};
const policy = {day: dividend.day, enabled: true, baseRate: '1', maxBonusRate: '2', costShareRate: '66.67'};
const report = {current: policy, next: {...policy, day: '2026-03-06'}, items: [{...latest, deficitMinor: '34'}]};

it('shows the last yield separately from the active policy and an empty period', () => {
  const view = render(<MarketYield data={{enabled: true, latest: null}} />);
  expect(screen.getByText('Дивиденды ещё не рассчитаны')).toBeVisible();
  view.rerender(<MarketYield data={{enabled: false, latest}} />);
  expect(screen.getByText('1,04%')).toBeVisible();
  expect(screen.getByText('База 1% · Бонус 0,04%')).toBeVisible();
  expect(screen.getByText('За ' + localBoundary(5) + ' – ' + localBoundary(6) + ' · Ожидает пополнения кошелька бота')).toBeVisible();
  expect(screen.getByText(/отключено/)).toBeVisible();
  view.rerender(<MarketYield data={{enabled: true, latest: {...latest, status: 'paid'}}} />);
  expect(screen.getByText(/Выплачено/)).toBeVisible();
});

it('formats both UTC boundaries independently when local clocks change', (): void => {
  render(<MarketYield data={{enabled: true, latest: {...latest, day: '2026-03-08'}}} />);
  expect(screen.getByText('За ' + localBoundary(8) + ' – ' + localBoundary(9) +
    ' · Ожидает пополнения кошелька бота')).toBeVisible();
});

it('retries, separates credits from pending and clears personal data on session change', async () => {
  const source = new ServerSource('a');
  const refresh = vi.spyOn(source, 'refresh').mockResolvedValue();
  vi.spyOn(source.api, 'request').mockRejectedValueOnce(Error()).mockResolvedValue({
    paidMinor: '105', pendingMinor: '99', items: [paid,
      {...dividend, baseMinor: '95', day: '2026-03-06', amountMinor: '99', status: 'pending_reserve'}],
  });
  const view = render(<PersonalDividends source={source} />, {wrapper: MemoryRouter});
  fireEvent.click(await screen.findByText('Повторить'));
  expect(await screen.findByText('Чек №11')).toHaveAttribute('href', '/operations/11');
  expect(screen.getAllByText('1,05 BC')).toHaveLength(2);
  expect(screen.getAllByText('0,99 BC')).toHaveLength(2);
  expect(screen.getByText(/не входят в доступный баланс/)).toBeVisible();
  expect(screen.getByText('За ' + localBoundary(6) + ' – ' + localBoundary(7) + ' · Ожидает пополнения кошелька бота')).toBeVisible();
  expect(refresh).toHaveBeenCalledOnce();
  const next = new ServerSource('b');
  vi.spyOn(next.api, 'request').mockResolvedValue({paidMinor: '0', pendingMinor: '0', items: []});
  view.rerender(<PersonalDividends source={next} />);
  expect(screen.queryByText('Чек №11')).toBeNull();
  expect(await screen.findByText('Начислений пока нет')).toBeVisible();
});

it('links a filtered dividend to an itemised receipt with consistent amounts', async () => {
  const entry = {operationId: '11', kind: 'dividend', amountMinor: '105', afterMinor: '430',
    createdAt: '2026-03-06T00:02:00Z', dividend};
  expect(walletEntry(entry)).toBe(true);
  expect(walletEntry({...entry, amountMinor: '106'})).toBe(false);
  const source = new ServerSource('a');
  const read = vi.spyOn(source.transfers, 'history').mockResolvedValue({items: [entry]});
  vi.spyOn(source.transfers, 'receipt').mockResolvedValue(entry);
  const view = render(<ConnectedHistory source={source} botId="" />, {wrapper: MemoryRouter});
  fireEvent.click(screen.getByRole('button', {name: 'Дивиденды'}));
  const receipt = await screen.findByRole('link', {name: /BOT · за /});
  expect(receipt).toHaveAttribute('href', '/operations/11?kind=dividend');
  expect(screen.getByText('BOT · за ' + localBoundary(5) + ' – ' + localBoundary(6))).toBeVisible();
  expect(read).toHaveBeenLastCalledWith('', 'dividend', '', '', expect.any(AbortSignal));
  view.rerender(<ConnectedOperation source={source} operationId="11" botId="" />);
  expect(await screen.findByText('Базовая часть')).toBeVisible();
  expect(screen.getByText('1,01 BC')).toBeVisible();
  expect(screen.getByText('0,04 BC')).toBeVisible();
});

it('shows the deficit only for the authorised session', async () => {
  const source = new ServerSource('a');
  vi.spyOn(source.api, 'request').mockResolvedValue(report);
  const view = render(<AdminDividends source={source} />, {wrapper: MemoryRouter});
  expect(await screen.findByText('Не хватает 0,34 BC')).toBeVisible();
  expect(screen.getByText(/Ожидает пополнения кошелька бота/)).toBeVisible();
  const other = new ServerSource('b');
  vi.spyOn(other.api, 'request').mockRejectedValue(new ApiError(403, 'forbidden'));
  view.rerender(<AdminDividends source={other} />);
  expect(screen.queryByText(/Не хватает/)).toBeNull();
  expect(await screen.findByText('Недостаточно прав.')).toBeVisible();
});

it('reviews the next UTC policy, resets a rate and catches a stale revision', async ({onTestFinished}) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-03-05T12:00:00Z'));
  onTestFinished(() => {vi.useRealTimers();});
  const source = new ServerSource('a');
  vi.spyOn(source.api, 'request').mockImplementation(async (path) => path === '/admin/dividends' ? report :
    {values: {dividendBaseRate: '0'}, resetValues: {dividendBaseRate: '1'}, revision: '2'});
  const send = vi.spyOn(source, 'command').mockResolvedValue({kind: 'settings', requestId: '1',
    status: 'rejected', code: 'stale', amountMinor: '0', revision: '3'});
  render(<EconomySettingsForm source={source} group="dividends" />);
  fireEvent.change(await screen.findByLabelText('Базовая ставка, %'), {target: {value: ''}});
  expect(screen.getByRole('heading', {name: 'Дивиденды по умолчанию'})).toBeVisible();
  expect(screen.getByText(/из кошелька бота.*только его выплаты/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('Начисление дивидендов'), {target: {value: 'true'}});
  fireEvent.change(screen.getByLabelText('Максимальный бонус, %'), {target: {value: '100,01'}});
  expect(screen.getByRole('alert')).toHaveTextContent('от 0 до 100');
  fireEvent.change(screen.getByLabelText('Максимальный бонус, %'), {target: {value: '1,5'}});
  fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Смена ставок'}});
  fireEvent.click(screen.getByText('Проверить изменения'));
  expect(screen.getByRole('time')).toHaveAttribute('datetime', '2026-03-06T00:00:00Z');
  expect(screen.getByText('0% → 1% по умолчанию')).toBeVisible();
  fireEvent.click(screen.getByText('Подтвердить'));
  expect(await screen.findByText(/Данные изменились/)).toBeVisible();
  expect(send).toHaveBeenCalledWith('/admin/economy/settings', expect.objectContaining({
    expectedDividendDay: '2026-03-06', values: {dividendEnabled: 'true', dividendMaxBonusRate: '1.5'}, clear: ['dividendBaseRate'], expectedRevision: '2',
  }), 'PATCH');
});

it('separates active rates from the draft and renews the review at UTC midnight', async () => {
  vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
  try {
    vi.setSystemTime(new Date('2026-03-05T23:59:59Z'));
    const source = new ServerSource('a');
    const tomorrow = {...report.next, baseRate: '3'};
    vi.spyOn(source.api, 'request').mockImplementation(async (path) => path === '/admin/dividends' ?
      (new Date().getUTCDate() === 5 ? {...report, next: tomorrow} :
        {...report, current: tomorrow, next: {...tomorrow, day: '2026-03-07'}}) :
      {values: {dividendBaseRate: '3'}, revision: '2'});
    const send = vi.spyOn(source, 'command').mockResolvedValue({
      kind: 'settings', requestId: '1', status: 'confirmed', amountMinor: '0', revision: '3',
    });
    render(<EconomySettingsForm source={source} group="dividends" />);
    await act(async () => {await vi.advanceTimersByTimeAsync(0);});
    expect(screen.getByText(/База 1%/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('Базовая ставка, %'), {target: {value: '4'}});
    expect(screen.queryByText(/В плане/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Причина'), {target: {value: 'Смена ставок'}});
    fireEvent.click(screen.getByText('Проверить изменения'));
    expect(screen.getByText('3% → 4%')).toBeVisible();
    expect(screen.getByRole('time')).toHaveAttribute('datetime', '2026-03-06T00:00:00Z');
    await act(async () => {await vi.advanceTimersByTimeAsync(1000);});
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByText('Подтвердить')).toBeNull();
    expect(screen.getByRole('time')).toHaveAttribute('datetime', '2026-03-07T00:00:00Z');
    expect(screen.getByLabelText('Базовая ставка, %')).toHaveValue('4');
    expect(screen.getByText(/База 3%/)).toBeVisible();
    fireEvent.click(screen.getByText('Проверить изменения'));
    await act(async () => {fireEvent.click(screen.getByText('Подтвердить'));});
    expect(send).toHaveBeenCalledWith('/admin/economy/settings',
      expect.objectContaining({expectedDividendDay: '2026-03-07'}), 'PATCH');
    expect(screen.getByText('Настройки сохранены.')).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
