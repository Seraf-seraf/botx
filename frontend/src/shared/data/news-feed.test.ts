import {describe, expect, it, vi} from 'vitest';
import {createAppDataSource} from './createAppDataSource';

describe('news source', () => {
  it('exposes the assigned news state and subscription command', () => {
    window.history.replaceState(null, '', '/?scenario=news-empty&session=news-red#/news');
    const source = createAppDataSource();
    expect(Reflect.get(source.getSnapshot(), 'news')).toBeDefined();
    expect(Reflect.get(source, 'setNewsSubscription')).toBeTypeOf('function');
  });
});

it('filters published news by subscription, portfolio and category', async () => {
  const {selectNews} = await import('./demo-news');
  window.history.replaceState(null, '', '/?scenario=news-all&session=filters#/news');
  const snapshot = createAppDataSource().getSnapshot();
  const ids = (items: ReturnType<typeof selectNews>): string[] => items.map((item) => item.publicationId);
  expect(ids(selectNews(snapshot, 'all', ['QST']))).toEqual(['quest-team', 'quest-incident', 'quest-winter']);
  expect(selectNews(snapshot, 'all', ['QST'], 'patchnotes').map((item) => item.version)).toEqual(['2.4']);
  expect(ids(selectNews(snapshot, 'all', ['QST'], 'events'))).toEqual(['quest-incident', 'quest-winter']);
  expect(ids(selectNews(snapshot, 'all'))).not.toEqual(ids(selectNews(snapshot, 'following')));
  expect(ids(selectNews(snapshot, 'following'))).not.toEqual(ids(selectNews(snapshot, 'portfolio')));
  expect(ids(selectNews(snapshot, 'following'))).toContain('muse-telegram');
  expect(ids(selectNews(snapshot, 'portfolio'))).toContain('neko-search');
  const changed = {...snapshot, holdings: {MUSE: {quantity: 1, cost: 1}}};
  expect(ids(selectNews(changed, 'all'))).toEqual(ids(selectNews(snapshot, 'all')));
  expect(ids(selectNews(changed, 'following'))).toEqual(ids(selectNews(snapshot, 'following')));
  expect(ids(selectNews(changed, 'portfolio'))).toEqual(['muse-telegram']);
});

it('saves an idempotent subscription in one session, preserving account and isolating another', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?scenario=news-empty&session=first#/news');
  const source = createAppDataSource();
  const before = source.getSnapshot();
  expect(await source.setNewsSubscription('QST', true, 'subscribe-1')).toEqual({ok: true, botId: 'QST', subscribed: true});
  expect(await source.setNewsSubscription('QST', true, 'subscribe-1')).toEqual({ok: true, botId: 'QST', subscribed: true});
  expect(await source.setNewsSubscription('QST', false, 'subscribe-1')).toEqual({ok: false, reason: 'invalid'});
  const restored = createAppDataSource().getSnapshot();
  expect(restored.news.subscribedBotIds).toEqual(['QST']);
  expect(restored.balance).toBe(before.balance);
  expect(restored.holdings).toEqual(before.holdings);
  expect(restored.operations).toEqual(before.operations);
  window.history.replaceState(null, '', '/?scenario=news-empty&session=second#/news');
  expect(createAppDataSource().getSnapshot().news.subscribedBotIds).toEqual([]);
});

it('keeps news on storage failure and can retry; reload distinguishes error from empty', async () => {
  window.history.replaceState(null, '', '/?scenario=news-error&session=retry#/news');
  const source = createAppDataSource();
  expect(source.getSnapshot().news.status).toBe('error');
  expect(source.getSnapshot().news.publications.length).toBeGreaterThan(0);
  const setter = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
  expect(await source.setNewsSubscription('NEKO', true, 'retry')).toEqual({ok: false, reason: 'storage'});
  expect(source.getSnapshot().news.subscribedBotIds).not.toContain('NEKO');
  setter.mockRestore();
  expect(await source.setNewsSubscription('NEKO', true, 'retry')).toMatchObject({ok: true});
  expect(await source.reloadNews()).toEqual({ok: true});
  expect(source.getSnapshot().news.status).toBe('ready');
});
