import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';

const scrollTo = HTMLElement.prototype.scrollTo;
const botId = '9007199254740993';
const cabinet = '/owner/bots/' + botId;
const settings = '/bots/' + botId + '/dividends/settings';
const adminBot = '/admin/bots/' + botId + '/dividends';
const adminMarket = '/admin/markets/12';
const listing = '/admin/listings/8';
const bot = {botId, name: 'StudyBot', username: 'study_bot', telegramBotId: '4', revision: '2',
  profile: {description: 'Словарь', category: 'Образование', links: ''}};
const market = {marketId: '12', ticker: 'STUDY', revision: '1', status: 'awaiting_open',
  issuedQuantity: '100', reserveQuantity: '100'};
const dayMs = 24 * 60 * 60 * 1_000;
const today = Date.now();
const policy = {botId, username: bot.username, revision: '0', defaultRevision: '0', values: {},
  resetValues: {dividendEnabled: 'true', dividendBaseRate: '1', dividendMaxBonusRate: '2', dividendCostShareRate: '3'},
  current: {day: new Date(today).toISOString().slice(0, 10), enabled: true, baseRate: '1', maxBonusRate: '2', costShareRate: '3'},
  effectiveDay: new Date(today + dayMs).toISOString().slice(0, 10)};

function openPage(path: string, admin = false): string[] {
  const calls: string[] = [];
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {initData: 'signed', platform: 'web'}});
  vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
    const url = input.slice('/api/v1'.length);
    if (url === '/auth/telegram') return Response.json({accessToken: 'token',
      user: {id: '7', roles: admin ? ['admin', 'player'] : ['player']}});
    if (url === '/wallet') return Response.json({availableMinor: '500', lockedMinor: '0', ready: true, granted: true});
    calls.push(init.method + ' ' + url);
    if (url === cabinet) return Response.json(bot);
    if (url === settings) return Response.json(policy);
    if (url === adminMarket + '/delisting') return Response.json({market, status: 'none', deficitMinor: '0', items: []});
    if (url === adminMarket + '/metrics') return Response.json({...market, botId, username: bot.username,
      basePriceMinor: '15000', baseCapitalizationMinor: '1500000'});
    if (url === listing) return Response.json({id: '8', ownerId: '2', botId, revision: '5', status: 'pending',
      draft: {...bot.profile, name: bot.name, username: bot.username}, verification: {status: 'verified'},
      moderation: {}, updatedAt: '2026-12-30T12:00:00Z'});
    if (url === '/requests/check' && calls.filter((call: string): boolean => call === 'GET /requests/check').length > 1) {
      return Response.json({requestId: 'check', kind: 'settings', status: 'confirmed', revision: '5'});
    }
    return Response.json({code: 'not_found'}, {status: 404});
  });
  window.location.hash = '#' + path;
  render(<App />);
  return calls;
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scrollTo;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  sessionStorage.clear();
  window.location.hash = '';
});

it('opens dividend settings for a verified bot without a market and returns to its cabinet', async (): Promise<void> => {
  const calls = openPage(cabinet);
  fireEvent.click(await screen.findByRole('button', {name: 'Дивиденды'}));
  expect(await screen.findByRole('heading', {name: 'Дивиденды @study_bot'})).toBeVisible();
  expect(window.location.hash).toBe('#' + cabinet + '/dividends');
  expect(calls).toEqual(['GET ' + cabinet, 'GET ' + settings]);
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('heading', {name: bot.name})).toBeVisible();
});

it('keeps recovery available on direct owner entry without repeating the change', async (): Promise<void> => {
  sessionStorage.setItem('botx.pending.7', 'check');
  const calls = openPage(cabinet + '/dividends');
  expect(await screen.findByRole('heading', {name: 'Дивиденды @study_bot'})).toBeVisible();
  fireEvent.click(await screen.findByRole('button', {name: 'Проверить результат операции'}));
  expect(await screen.findByText(/Восстановлен результат.*изменения настроек/)).toBeVisible();
  expect(calls.filter((call: string): boolean => call !== 'GET ' + settings))
    .toEqual(['GET /requests/check', 'GET /requests/check']);
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('heading', {name: bot.name})).toBeVisible();
});

it('resolves the selected market to its bot without reading owner data', async (): Promise<void> => {
  const calls = openPage(adminMarket, true);
  fireEvent.click(await screen.findByRole('link', {name: 'Дивиденды'}));
  expect(await screen.findByRole('heading', {name: 'Дивиденды @study_bot'})).toBeVisible();
  expect(window.location.hash).toBe('#' + adminMarket + '/dividends');
  expect(calls).toEqual(['GET ' + adminMarket + '/delisting', 'GET ' + adminMarket + '/metrics', 'GET ' + settings]);
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('heading', {name: 'Рынок STUDY'})).toBeVisible();
});

it('opens the verified bot from listing administration before issuance', async (): Promise<void> => {
  const calls = openPage(listing, true);
  fireEvent.click(await screen.findByRole('link', {name: 'Дивиденды'}));
  expect(await screen.findByRole('heading', {name: 'Дивиденды @study_bot'})).toBeVisible();
  expect(window.location.hash).toBe('#' + adminBot);
  expect(calls).toEqual(['GET ' + listing, 'GET ' + settings]);
  fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
  expect(await screen.findByRole('link', {name: 'Дивиденды'})).toBeVisible();
  expect(window.location.hash).toBe('#' + listing);
});

it('lets the server reject another owner’s bot without exposing a form', async (): Promise<void> => {
  const calls = openPage('/owner/bots/9/dividends');
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(calls).toEqual(['GET /bots/9/dividends/settings']);
  expect(screen.queryByRole('button', {name: 'Проверить изменения'})).toBeNull();
});

it.each([adminBot, adminMarket + '/dividends', '/owner/bots/0/dividends'])(
  'does not read restricted or malformed settings at %s for a player', async (path: string): Promise<void> => {
    const calls = openPage(path);
    await waitFor((): void => {expect(window.location.hash).toBe('#/balance');});
    expect(calls).toEqual([]);
  },
);
