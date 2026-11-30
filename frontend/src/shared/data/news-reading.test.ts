import {describe, expect, it} from 'vitest';
import {createAppDataSource} from './createAppDataSource';
import {readPublication} from './demo-news';

describe('publication reading', () => {
  it('reads the requested publication and revision without replacing it with the December post', () => {
    window.history.replaceState(null, '', '/?scenario=news-december-published&session=reading-version#/news');
    const source = createAppDataSource();
    const get = (publicationId: string, revisionId: string) => readPublication(source.getSnapshot().news, publicationId, revisionId);
    const original = get('quest-team', 'quest-team-2');
    expect(original.status).toBe('ready');
    if (original.status !== 'ready') throw new Error('publication unavailable');
    expect(original.publication.title).toBe('Встречайте командные квесты');
    expect(original.publication.version).toBe('2.4');
    expect(original.revision.revisionId).toBe('quest-team-2');
    expect(original.history.map((item: {version: number}) => item.version)).toEqual([2, 1]);
    const december = get('quest-december', 'quest-december-1');
    expect(december.status).toBe('ready');
    if (december.status !== 'ready') throw new Error('December publication unavailable');
    expect(december.publication.version).toBe('2.5');
    expect(get('quest-team', 'quest-december-1').status).toBe('unavailable');
    expect(get('missing', 'missing').status).toBe('unavailable');
  });

  it('provides the complete system maintenance text and distinguishes read states', () => {
    window.history.replaceState(null, '', '/?scenario=news-system-maintenance&session=maintenance#/news');
    const source = createAppDataSource();
    const get = (publicationId: string, revisionId: string) => readPublication(source.getSnapshot().news, publicationId, revisionId);
    const result = get('botx-maintenance', 'botx-maintenance-1');
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('maintenance unavailable');
    expect(result.publication.authorName).toBe('Команда BOTX');
    expect(JSON.stringify(result.revision)).toContain('03:00');
    expect(JSON.stringify(result.revision)).toContain('03:20');
    expect(JSON.stringify(result.revision)).toContain('03:18');
  });

  it('keeps loading, error, and unavailable distinct and persists unsubscribe', async () => {
    window.history.replaceState(null, '', '/?scenario=news-loading&session=reading-loading#/news');
    expect(readPublication(createAppDataSource().getSnapshot().news, 'quest-team', 'quest-team-2').status).toBe('loading');
    window.history.replaceState(null, '', '/?scenario=news-error&session=reading-error#/news');
    expect(readPublication(createAppDataSource().getSnapshot().news, 'quest-team', 'quest-team-2').status).toBe('error');
    window.history.replaceState(null, '', '/?scenario=news-unavailable&session=reading-unavailable#/news');
    expect(readPublication(createAppDataSource().getSnapshot().news, 'quest-team', 'quest-team-2').status).toBe('unavailable');
    window.history.replaceState(null, '', '/?scenario=news-subscribed&session=reading-subscription#/news');
    const source = createAppDataSource();
    expect(source.getSnapshot().news.subscribedBotIds).toContain('QST');
    expect(await source.setNewsSubscription('QST', false, 'unsubscribe-reading')).toEqual({ok: true, botId: 'QST', subscribed: false});
    expect(createAppDataSource().getSnapshot().news.subscribedBotIds).not.toContain('QST');
  });
});
