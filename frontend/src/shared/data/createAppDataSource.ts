import {createDemoFixtures} from './demo-fixtures';
import {DemoDataSource} from './demo-source';
import {readScenario} from './demo-scenarios';
import {STORAGE_KEY} from './storage';
import type {AccountStorage} from './storage';
import type {AppDataSource, AppSnapshot} from './contracts';

const ADMIN_LISTING_RETURN_TIME_MS = Date.UTC(2026, 10, 29, 7, 30);
const ADMIN_ADJUSTMENT_TIME_MS = Date.UTC(2026, 10, 29, 8, 35);
const ADMIN_MINT_TIME_MS = Date.UTC(2026, 10, 29, 8, 30);
const ADMIN_INITIAL_BALANCE_TIME_MS = Date.UTC(2026, 10, 29, 8, 20);
const ADMIN_PERMISSION_TIME_MS = Date.UTC(2026, 10, 29, 8, 45);
const ADMIN_LIMIT_TIME_MS = Date.UTC(2026, 10, 29, 8, 15);
const ADMIN_MARKET_TIME_MS = Date.UTC(2026, 10, 29, 8, 10);
const SCENARIO_TIME_MS = new Date(2026, 10, 22, 14, 40).getTime();
const TRANSFER_EXECUTION_TIME_MS = new Date(2026, 10, 29, 14, 0).getTime();
const REWARD_EXECUTION_TIME_MS = Date.UTC(2026, 10, 29, 8, 5);
const TRADE_RESPONSE_DELAY_MS = 350;
const ADMIN_PUBLICATION_TIME_MS = Date.UTC(2026, 10, 29, 8, 40);
const PUBLICATION_REVIEW_TIME_MS = Date.UTC(2026, 10, 29, 8, 10);

export function createAppDataSource(): AppDataSource {
  const url = new URL(window.location.href);
  const scenario = readScenario(url);
  let storage: AccountStorage | undefined;
  try {
    if (scenario) {
      const session = url.searchParams.get('session') || window.crypto.randomUUID();
      url.searchParams.set('scenario', scenario);
      url.searchParams.set('session', session);
      window.history.replaceState(window.history.state, '', url);
      const key = `botx.scenario.${session}`;
      storage = {getItem: (storageKey) => storageKey === STORAGE_KEY ? window.sessionStorage.getItem(key) : null,
        setItem: (_key, value) => window.sessionStorage.setItem(key, value)};
    } else storage = {getItem: (key) => window.localStorage.getItem(key), setItem: (key, value) => window.localStorage.setItem(key, value)};
  } catch {
    storage = undefined;
  }
  const initial = (now: number): AppSnapshot => {
    const snapshot = createDemoFixtures(now);
    return {
      ...snapshot,
      ...(scenario === 'expansion-owner-cycle' ? {
        owner: {...snapshot.owner, bots: snapshot.owner.bots.filter((bot) => bot.applicationId !== 'study-bot')},
        listings: snapshot.listings.filter((item) => item.id !== 'study-bot'),
      } : {}),
      news: {...snapshot.news, publications: snapshot.news.publications.filter((item) => (item.publicationId !== 'quest-december' || scenario === 'news-december-published') && (scenario !== 'admin-publication-moderation' || item.source === 'system' || item.publicationId === 'quest-team') && (!scenario?.startsWith('publication-') || item.publicationId !== 'quest-incident' && item.publicationId !== 'quest-winter') && (item.publicationId !== 'quest-team' || scenario !== 'news-unavailable')), status: scenario === 'news-loading' ? 'loading' : scenario === 'news-error' ? 'error' : 'ready',
        subscribedBotIds: scenario === 'news-empty' || scenario === 'news-quest-events' || scenario === 'news-reading' || scenario === 'news-history' || scenario === 'news-december-published' ? [] : snapshot.news.subscribedBotIds},
      ...(scenario === 'buy-insufficient' ? {initialTradeQuantity: 14} : {}),
      ...(scenario === 'portfolio-empty' ? {holdings: {}} : {}),
      quotes: scenario === 'market-empty' ? [] : snapshot.quotes.map((quote, index) => ({
        ...quote,
        tradingStatus: index === 0 && scenario === 'market-sell-only' ? 'sell-only' : index === 0 && scenario === 'market-delisted' ? 'delisted' : (scenario === 'market-paused' || scenario === 'trade-paused') && index === 0 ? 'paused' : 'active',
      })),
    };
  };
  return new DemoDataSource({
    initial,
    ...(scenario ? {scenario} : {requireFinancialLock: true}),
    waitForTrade: () => new Promise((resolve) => { window.setTimeout(resolve, TRADE_RESPONSE_DELAY_MS); }),
    now: scenario?.startsWith('expansion-') ? () => REWARD_EXECUTION_TIME_MS : scenario === 'admin-listing-return' ? () => ADMIN_LISTING_RETURN_TIME_MS : scenario === 'admin-publication-moderation' ? () => ADMIN_PUBLICATION_TIME_MS : scenario?.startsWith('admin-adjustment') ? () => ADMIN_ADJUSTMENT_TIME_MS : scenario?.startsWith('admin-mint') ? () => ADMIN_MINT_TIME_MS : scenario === 'admin-reward-limit' ? () => Date.UTC(2026, 10, 29, 8, 50) : scenario === 'admin-initial-balance' ? () => ADMIN_INITIAL_BALANCE_TIME_MS : scenario === 'admin-economy' ? () => Date.UTC(2026, 10, 29, 8, 0) : scenario === 'admin-activity' ? () => REWARD_EXECUTION_TIME_MS : scenario === 'admin-permissions' ? () => ADMIN_PERMISSION_TIME_MS : scenario === 'admin-identities' ? () => REWARD_EXECUTION_TIME_MS : scenario === 'admin-market-limits' ? () => ADMIN_LIMIT_TIME_MS : scenario === 'admin-market-lifecycle' ? () => ADMIN_MARKET_TIME_MS : scenario && ['reward-success', 'reward-received', 'reward-unknown', 'reward-next'].includes(scenario) ? () => REWARD_EXECUTION_TIME_MS : scenario && ['transfer-to-bot', 'reward-ready', 'reward-low-funds', 'reward-over-limit', 'reward-no-permission', 'transfer-success', 'transfer-rejected', 'transfer-unknown', 'transfer-fee-changed', 'wallet-history-empty', 'wallet-history-filter-empty', 'wallet-after-transfer', 'wallet-after-reward', 'wallet-transfer-unknown', 'wallet-after-reprice'].includes(scenario) ? () => TRANSFER_EXECUTION_TIME_MS : scenario && ['publication-returned', 'publication-rejected', 'publication-published', 'publication-revision-review'].includes(scenario) ? () => PUBLICATION_REVIEW_TIME_MS : scenario ? () => SCENARIO_TIME_MS : Date.now,
    random: scenario ? () => 0.5 : Math.random,
    schedule: (tick, intervalMs) => {
      const timer = window.setInterval(tick, intervalMs);
      return () => window.clearInterval(timer);
    },
    scheduleOnce: (tick, delayMs) => {
      const timer = window.setTimeout(tick, delayMs);
      return () => window.clearTimeout(timer);
    },
    marketStatus: scenario === 'market-loading' ? 'loading' : scenario === 'market-error' ? 'error' : 'ready',
    ...(storage ? {storage} : {}),
    ...(!scenario && window.navigator.locks ? {
      exclusive: <T>(run: () => T): Promise<T> => window.navigator.locks.request(STORAGE_KEY, run),
    } : {}),
    ...(!scenario ? {onStart: (refresh: () => void) => {
      const listener = (event: StorageEvent): void => {
        if (event.key === STORAGE_KEY || event.key === null) refresh();
      };
      window.addEventListener('storage', listener);
      return () => window.removeEventListener('storage', listener);
    }} : {}),
  });
}
