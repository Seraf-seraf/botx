import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import {App} from './App';
import {NewsList} from './ServerNewsRoutes';
import type {TelegramApp} from '../shared/telegram/bridge';

const scroll = HTMLElement.prototype.scrollTo;
const id = '9007199254740993';
const cabinet = '/owner/bots/' + id;
const posts = cabinet + '/publications';
const profile = {description: 'Словарь', category: 'Образование', links: ''};
const bot = {name: 'StudyBot', username: 'study_bot', botId: id, telegramBotId: '4', revision: '2', profile};
const date = '2026-03-19T13:15:00Z';
const content = {category: 'update', title: 'Уроки', body: 'Повторение слов'};
const article = {publicationId: '11', source: 'bot', botId: id, botName: bot.name, username: bot.username,
  authorName: 'Анна', revision: '1', content, publishedAt: date};
const post = {publicationId: '11', source: 'bot', botId: id, botName: bot.name, username: bot.username,
  authorName: 'Анна', authorId: '7', revision: '3', latestRevision: '1', draft: content,
  updatedAt: date, status: 'published', activeRevision: '1', publishedAt: date, history: {items: []}};

type RequestHandler = (path: string, method: string, body: Record<string, unknown>) => Response | Promise<Response>;
function start(path: string, handler: RequestHandler, userId = '7', back?: TelegramApp['BackButton']): ReturnType<typeof render> {
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed', BackButton: back}});
  vi.stubGlobal('fetch', async (url: string, options: RequestInit): Promise<Response> => {
    const endpoint = url.slice('/api/v1'.length);
    if (endpoint === '/auth/telegram') return Response.json({accessToken: 'token', user: {id: userId, roles: ['player']}});
    if (endpoint === '/wallet') return Response.json({availableMinor: '50', lockedMinor: '0', ready: true, granted: true});
    return handler(endpoint, options.method ?? 'GET', JSON.parse(String(options.body ?? '{}')));
  });
  window.location.hash = '#' + path;
  return render(<App />);
}

async function click(name: string | RegExp, role = 'button'): Promise<void> {
  fireEvent.click(await screen.findByRole(role, {name}));
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scroll;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  sessionStorage.clear();
  window.location.hash = '';
});

it('shows one news page at a time and returns to a visited page', async (): Promise<void> => {
  const load = vi.fn(async (cursor: string): Promise<{items: string[]; nextCursor?: string}> => cursor
    ? {items: ['Вторая страница']}
    : {items: ['Первая страница'], nextCursor: 'page-2'});
  render(<MemoryRouter><NewsList load={load}>{(items) => <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>}</NewsList></MemoryRouter>);
  expect(await screen.findByText('Первая страница')).toBeVisible();
  expect(screen.queryByText('Вторая страница')).toBeNull();
  await click('Следующая страница');
  expect(await screen.findByText('Вторая страница')).toBeVisible();
  expect(screen.queryByText('Первая страница')).toBeNull();
  await click('Предыдущая страница');
  expect(await screen.findByText('Первая страница')).toBeVisible();
  expect(screen.queryByText('Вторая страница')).toBeNull();
  expect(load.mock.calls.map(([cursor]) => cursor)).toEqual(['', 'page-2', '']);
});
it('keeps visited news pages reachable after a page load fails', async (): Promise<void> => {
  const load = vi.fn(async (cursor: string): Promise<{items: string[]; nextCursor?: string}> => {
    if (cursor) throw new Error('network');
    return {items: ['Первая страница'], nextCursor: 'page-2'};
  });
  render(<MemoryRouter><NewsList load={load}>{(items) => <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>}</NewsList></MemoryRouter>);
  expect(await screen.findByText('Первая страница')).toBeVisible();
  await click('Следующая страница');
  expect(await screen.findByRole('alert')).toBeVisible();
  await click('Предыдущая страница');
  expect(await screen.findByText('Первая страница')).toBeVisible();
  expect(load).toHaveBeenCalledTimes(3);
});
it('opens an unlisted verified bot without an application and keeps its wallet, profile and editor available', async (): Promise<void> => {
  start('/owner/bots', (path: string): Response => {
    if (path === '/owner/bots') return Response.json({items: [bot]});
    if (path === cabinet) return Response.json(bot);
    if (path === posts) return Response.json({items: []});
    return Response.json({}, {status: 404});
  });
  await click(/StudyBot/, 'link');
  expect(await screen.findByRole('heading', {name: bot.name})).toBeInTheDocument();
  expect(screen.getByText('@study_bot')).toBeInTheDocument();
  expect(screen.getByText('Кошелёк бота')).toBeInTheDocument();
  expect(screen.getByText('Награды')).toBeInTheDocument();
  expect(screen.getByText('Профиль бота')).toBeInTheDocument();
  expect(screen.queryByText(/на бирже/i)).toBeNull();
  await click('Публикации');
  await click('Написать публикацию');
  expect(await screen.findByText('StudyBot')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Заголовок'), {target: {value: 'Переводы'}});
  await click('Назад');
  await click('Продолжить редактирование');
  expect(screen.getByLabelText('Заголовок')).toHaveValue('Переводы');
});

it.each([true, false])('saves an unfinished draft on exit and returns to the list (new: %s)', async (creating: boolean): Promise<void> => {
  const draft = {...post, status: 'draft', activeRevision: undefined, publishedAt: undefined, draft: {...content, body: ''}};
  const saved = {...draft, draft: {...draft.draft, title: 'Первые занятия'}};
  const writes = vi.fn();
  start(posts + (creating ? '/new' : '/11/edit'), (path, method, body): Response => {
    if (method !== 'GET') {
      writes(method, path, body);
      return Response.json({requestId: body.requestId, kind: creating ? 'publication_create' : 'publication_save',
        status: 'confirmed', createdAt: date, publication: saved});
    }
    if (path === cabinet) return Response.json(bot);
    if (path === '/owner/publications/11') return Response.json(draft);
    return Response.json({items: [saved]});
  });
  fireEvent.change(await screen.findByLabelText('Заголовок'), {target: {value: saved.draft.title}});
  await click('Назад');
  await click('Сохранить и выйти');
  expect(await screen.findByRole('heading', {name: 'Мои публикации'})).toBeVisible();
  expect(await screen.findByText(saved.draft.title)).toBeVisible();
  expect(writes).toHaveBeenCalledExactlyOnceWith(creating ? 'POST' : 'PATCH', creating ? posts : '/owner/publications/11',
    {requestId: expect.any(String), content: saved.draft, ...creating ? {} : {expectedRevision: draft.revision}});
});

it('labels preview by whether it saves and reuses an unchanged draft without writing', async (): Promise<void> => {
  const draft = {...post, status: 'draft', activeRevision: undefined, publishedAt: undefined};
  const write = vi.fn();
  start(posts + '/11/edit', (path, method): Response => {
    if (method !== 'GET') write(path);
    return Response.json(draft);
  });
  const title = await screen.findByLabelText('Заголовок');
  expect(screen.getByRole('button', {name: 'Предпросмотр'})).toBeEnabled();
  fireEvent.change(title, {target: {value: 'Диалоги'}});
  expect(screen.getByRole('button', {name: 'Сохранить и посмотреть'})).toBeEnabled();
  fireEvent.change(title, {target: {value: draft.draft.title}});
  await click('Предпросмотр');
  expect(await screen.findByRole('heading', {name: draft.draft.title})).toBeVisible();
  expect(write).not.toHaveBeenCalled();
});

it('keeps an invalid link in the editor without saving it on exit', async (): Promise<void> => {
  const write = vi.fn();
  start(posts + '/new', (path, method, body): Response => {
    if (path === cabinet) return Response.json(bot);
    if (method === 'POST') write(body);
    return Response.json({items: []});
  });
  fireEvent.change(await screen.findByLabelText('Заголовок'), {target: {value: 'Переводы'}});
  fireEvent.change(screen.getByLabelText('Текст'), {target: {value: 'Описание переводов'}});
  fireEvent.change(screen.getByLabelText('Ссылка'), {target: {value: 'example.org'}});
  expect(screen.getByRole('alert')).toHaveTextContent('https://example.org');
  expect(screen.getByText('Сохранить и посмотреть')).toBeDisabled();
  expect(screen.getByText('Сохранить черновик')).toBeDisabled();
  await click('Назад');
  expect(await screen.findByText('Сохранить и выйти')).toBeDisabled();
  await click('Продолжить редактирование');
  expect(screen.getByLabelText('Заголовок')).toHaveValue('Переводы');
  expect(screen.getByLabelText('Ссылка')).toHaveValue('example.org');
  fireEvent.change(screen.getByLabelText('Ссылка'), {target: {value: 't.me/example_bot'}});
  expect(screen.getByText('Сохранить и посмотреть')).toBeEnabled();
  expect(write).not.toHaveBeenCalled();
});

it('returns from the owner dashboard to the original profile', async (): Promise<void> => {
  start('/profile', (): Response => Response.json({items: []}));
  await click('Мои боты', 'link');
  await screen.findByRole('heading', {name: 'Мои боты'});
  await click('Назад');
  await screen.findByRole('heading', {name: 'Профиль'});
});

it.each(['/profile', '/balance'])('returns from inside the cabinet via the dashboard to %s', async (origin: string): Promise<void> => {
  start(origin, (path: string): Response => {
    if (path === '/owner/bots') return Response.json({items: [bot]});
    if (path === cabinet) return Response.json(bot);
    if (path === posts) return Response.json({items: [post]});
    if (path === '/owner/publications/11') return Response.json(post);
    return Response.json({items: []});
  });
  await click('Мои боты', origin === '/profile' ? 'link' : 'button');
  await click(/StudyBot/, 'link');
  await screen.findByRole('heading', {name: bot.name});
  await click('Обновить');
  await screen.findByRole('heading', {name: bot.name});
  await click('Публикации');
  await screen.findByRole('heading', {name: 'Мои публикации'});
  await click(/Уроки/);
  await screen.findByRole('heading', {name: 'Уроки'});
  await click('Назад');
  await screen.findByRole('heading', {name: 'Мои публикации'});
  await click('Назад');
  await screen.findByRole('heading', {name: bot.name});
  await click('Назад');
  await screen.findByRole('heading', {name: 'Мои боты'});
  await click('Назад');
  await screen.findByRole('heading', {name: origin === '/profile' ? 'Профиль' : 'Баланс'});
  expect(window.location.hash).toBe('#' + origin);
});

it.each([false, true])('returns to the profile in one step after a directory reset (bot chosen %s)',
  async (chooseBot: boolean): Promise<void> => {
    const channel = {...bot, subscribed: false};
    start('/profile', (path: string): Response => {
      if (path === '/news/bots') return Response.json({items: [channel]});
      if (path === '/news/bots/' + id) return Response.json(channel);
      return Response.json({items: [article]});
    });
    await click('Новости', 'link');
    await click('Все боты');
    await screen.findByLabelText('Поиск');
    if (chooseBot) {
      await click(/StudyBot.*@study_bot/);
      await click('Показать публикации');
      await screen.findByRole('heading', {name: 'Новости StudyBot'});
    }
    await click('Сбросить выбор');
    await screen.findByRole('heading', {name: 'Новости'});
    await click('Назад');
    await screen.findByRole('heading', {name: 'Профиль'});
  });

it.each(['Сбросить выбор', 'Все новости', 'Назад', 'Сбросить в каталоге'])(
  'returns to a single general feed after replacing the selected bot via %s', async (action: string): Promise<void> => {
    const first = {...bot, subscribed: false};
    const other = {botId: '51', name: 'TestBot', username: 'test_bot', subscribed: false};
    start('/profile', (path: string): Response => {
      if (path === '/news/bots') return Response.json({items: [first, other]});
      if (path === '/news/bots/' + id) return Response.json(first);
      if (path === '/news/bots/51') return Response.json(other);
      return Response.json({items: []});
    });
    await click('Новости', 'link');
    await click('Все боты');
    await click(/StudyBot.*@study_bot/);
    await click('Показать публикации');
    await click('Бот · StudyBot');
    await screen.findByLabelText('Поиск');
    expect(screen.getByRole('heading', {name: 'Выбрать бота'})).toBeVisible();
    await click('Назад');
    await click('Бот · StudyBot');
    await click(/TestBot.*@test_bot/);
    expect(screen.getByRole('button', {pressed: true})).toHaveTextContent('TestBot');
    await click('Показать публикации');
    await screen.findByRole('heading', {name: 'Новости TestBot'});
    if (action === 'Сбросить в каталоге') {
      await click('Бот · TestBot');
      await screen.findByLabelText('Поиск');
      await click('Сбросить выбор');
    } else await click(action);
    await screen.findByRole('heading', {name: 'Новости'});
    expect(window.location.hash).toBe('#/news');
    await click('Назад');
    await screen.findByRole('heading', {name: 'Профиль'});
  });

it.each(['Подписки', 'Портфель'])('returns from %s to all news, then the original profile', async (tab: string): Promise<void> => {
  start('/profile', (): Response => Response.json({items: []}));
  await click('Новости', 'link');
  await click(tab);
  await screen.findByText('Публикаций пока нет');
  expect(screen.getByRole('button', {name: tab})).toHaveAttribute('aria-pressed', 'true');
  await click('Назад');
  expect(await screen.findByRole('button', {name: 'Все'})).toHaveAttribute('aria-pressed', 'true');
  expect(window.location.hash).toBe('#/news');
  await click('Назад');
  await screen.findByRole('heading', {name: 'Профиль'});
});

it('clears only the empty news category without changing subscriptions', async (): Promise<void> => {
  const calls: string[] = [];
  start('/news?feed=subscriptions&category=incident', (path: string, method: string): Response => {
    calls.push(method + ' ' + path);
    return Response.json({items: path === '/news?feed=subscriptions' ? [article] : []});
  });
  await screen.findByText('В этой категории нет публикаций');
  expect(screen.queryByText(/Подпишись/)).toBeNull();
  await click('Сбросить категорию');
  expect(await screen.findByText('Уроки')).toBeVisible();
  expect(screen.getByRole('button', {name: 'Подписки'})).toHaveAttribute('aria-pressed', 'true');
  expect(calls).toEqual(['GET /news?feed=subscriptions&category=incident', 'GET /news?feed=subscriptions']);
});

it('keeps the news tabs operable during loading and after a failed request', async (): Promise<void> => {
  let finish: (value: Response) => void;
  const pending = new Promise<Response>((resolve): void => {finish = resolve;});
  start('/news', (path: string): Response | Promise<Response> => {
    if (path === '/news?feed=all') return pending;
    if (path === '/news?feed=subscriptions') return Response.json({}, {status: 503});
    return Response.json({items: [article]});
  });
  await screen.findByRole('status', {name: 'Загрузка новостей'});
  await click('Подписки');
  await screen.findByText('Не удалось загрузить новости');
  expect(screen.getByRole('heading', {name: 'Подписки'})).toBeInTheDocument();
  await click('Портфель');
  await screen.findByRole('heading', {name: 'Из портфеля'});
  await screen.findByRole('link', {name: /StudyBot.*Уроки/});
  await act(async (): Promise<void> => {finish(Response.json({items: []})); await pending;});
  expect(screen.getByText('Уроки')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('counts Unicode characters as the news directory does and flags an overlong search locally', async (): Promise<void> => {
  const search = '🤖'.repeat(128);
  const queries: string[] = [];
  start('/news/bots', (path: string): Response => {
    queries.push(path);
    return Response.json({items: []});
  });
  const field = await screen.findByLabelText('Поиск');
  fireEvent.change(field, {target: {value: search}});
  await waitFor((): void => {expect(queries).toContain('/news/bots?search=' + encodeURIComponent(search));});
  const count = queries.length;
  fireEvent.change(field, {target: {value: search + 'а'}});
  expect(await screen.findByRole('alert')).toHaveTextContent('128 символов');
  expect(queries).toHaveLength(count);
  fireEvent.change(field, {target: {value: 'Робот'}});
  await screen.findByText('Боты не найдены');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('finds and follows a bot before its first post, independently of the empty subscriptions feed', async (): Promise<void> => {
  const writes = vi.fn();
  const feed = '/news?feed=subscriptions';
  const channel = {botId: id, name: bot.name, username: bot.username, subscribed: false};
  start(feed, (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === '/news/bots?search=Study') return Response.json({items: [channel]});
    if (path === '/news/bots/' + id) return Response.json(channel);
    if (path === '/me/subscriptions/' + id) {
      writes(method);
      channel.subscribed = true;
      return Response.json({...body, kind: 'subscription_set', status: 'confirmed', code: 'ok', botId: id, subscribed: true, createdAt: date});
    }
    return Response.json({items: []});
  });
  await click('Найти ботов');
  fireEvent.change(await screen.findByLabelText('Поиск'), {target: {value: 'Study'}});
  await click(/StudyBot.*@study_bot/);
  await click('Показать публикации');
  expect(await screen.findByRole('heading', {name: 'Новости StudyBot'})).toBeInTheDocument();
  expect(screen.getByText('Публикаций пока нет')).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'К странице бота'})).toBeNull();
  await click('Подписаться');
  expect(await screen.findByText('Отписаться')).toBeInTheDocument();
  expect(writes).toHaveBeenCalledExactlyOnceWith('PUT');
  await click('Назад');
  await waitFor((): void => {expect(window.location.hash).toBe('#' + feed);});
});

it.each(['/news/posts/11', '/news?category=update&botId=' + id])(
  'opens all subscriptions after following from %s and keeps the original screen in history', async (origin: string): Promise<void> => {
    const another = {...article, publicationId: '12', botId: '9', botName: 'QuestBot', username: 'quest_bot',
      content: {...content, category: 'announcement', title: 'Новый сезон'}};
    let subscribed = false;
    start(origin, (path: string, method: string, body: Record<string, unknown>): Response => {
      if (path === '/news/11') return Response.json(article);
      if (path === '/news/bots/' + id) return Response.json({...bot, subscribed});
      if (path === '/me/subscriptions/' + id) {
        subscribed = method === 'PUT';
        return Response.json({...body, kind: 'subscription_set', status: 'confirmed', code: 'ok', botId: id, subscribed, createdAt: date});
      }
      if (path === '/news?feed=subscriptions') return Response.json({items: subscribed ? [article, another] : [another]});
      return Response.json({items: [article]});
    });
    await click('Подписаться');
    await click('К подпискам');
    expect(await screen.findByText('Новый сезон')).toBeVisible();
    expect(screen.getByText('Уроки')).toBeVisible();
    expect(window.location.hash).toBe('#/news?feed=subscriptions');
    await click('Назад');
    await screen.findByRole('heading', {name: 'Новости'});
    await click('Назад');
    await click('Отписаться');
    expect(await screen.findByRole('button', {name: 'Подписаться'})).toBeVisible();
    expect(screen.queryByRole('button', {name: 'К подпискам'})).toBeNull();
    expect(subscribed).toBe(false);
    expect(window.location.hash).toBe('#' + origin);
  });

it('links the published market from its feed and article and retains the original chart range', async (): Promise<void> => {
  const feed = '/news?botId=' + id + '&origin=%2Fasset%2F9%3Frange%3D7d';
  start(feed, (path: string): Response => {
    if (path === '/news/bots/' + id) return Response.json({...bot, marketId: '9', subscribed: false});
    if (path === '/news/11') return Response.json(article);
    if (path.startsWith('/markets/9')) return Response.json({}, {status: 404});
    return Response.json({items: [article]});
  });
  await click('К странице бота');
  await waitFor((): void => {expect(window.location.hash).toBe('#/asset/9');});
  await click('Назад');
  await screen.findByRole('heading', {name: 'Новости StudyBot'});
  await click(/StudyBot.*Уроки/, 'link');
  await screen.findByRole('button', {name: 'К странице бота'});
  expect(screen.queryByText('История изменений')).toBeNull();
  await click('К странице бота');
  await waitFor((): void => {expect(window.location.hash).toBe('#/asset/9');});
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Уроки'})).toBeVisible();
  await click('Назад');
  await screen.findByRole('heading', {name: 'Новости StudyBot'});
  await click('Назад');
  await waitFor((): void => {expect(window.location.hash).toBe('#/asset/9?range=7d');});
});

it('filters the bot feed by events or patch notes before opening an article', async (): Promise<void> => {
  const announcements = {...article, content: {...content, category: 'announcement', title: 'Анонс сезона'}};
  const incident = {...article, publicationId: '12', content: {...content, category: 'incident', title: 'Задержка наград'}};
  const patch = {...article, publicationId: '13', content: {...content, category: 'patchnote', title: 'Новые миссии'}};
  start('/news?botId=' + id, (path: string): Response => {
    if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: true});
    if (path === '/news/11') return Response.json(announcements);
    if (path === '/news?feed=all&category=events&botId=' + id) return Response.json({items: [incident, announcements]});
    if (path === '/news?feed=all&category=patchnote&botId=' + id) return Response.json({items: [patch]});
    return Response.json({items: [patch, announcements, incident]});
  });
  await click('События');
  await screen.findByText('Задержка наград');
  expect(screen.queryByText('Новые миссии')).toBeNull();
  await click(/Анонс сезона/, 'link');
  await screen.findByText('Все новости бота');
  await click('Назад');
  expect(await screen.findByRole('button', {name: 'События'})).toHaveAttribute('aria-pressed', 'true');
  await click('Патчноуты');
  await screen.findByText('Новые миссии');
  expect(screen.queryByText('Задержка наград')).toBeNull();
  await click('Все');
  expect(await screen.findByText('Задержка наград')).toBeInTheDocument();
  expect(screen.getByText('Новые миссии')).toBeInTheDocument();
});

it('keeps filters through a retry, an article, subscription and back, without a fictional market', async (): Promise<void> => {
  let subscribed = false;
  let loads = 0;
  const filter = '/news?feed=all&category=update&botId=' + id;
  start(filter, (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === filter) return ++loads === 1 ? Response.json({}, {status: 503}) : Response.json({items: [article]});
    if (path.startsWith('/news?feed=portfolio')) return Response.json({items: []});
    if (path === '/news/11') return Response.json(article);
    if (path === '/news/bots/' + id) return Response.json({...bot, subscribed});
    if (path === '/me/subscriptions/' + id) {
      subscribed = method === 'PUT';
      return Response.json({...body, kind: 'subscription_set', status: 'confirmed', code: 'ok', botId: id, subscribed, createdAt: date});
    }
    return Response.json({}, {status: 404});
  });
  await click('Повторить');
  const card = await screen.findByRole('link', {name: /StudyBot.*Уроки/});
  expect(card).toHaveTextContent('Анна');
  fireEvent.click(card);
  await click('Подписаться');
  expect(await screen.findByText('Отписаться')).toBeInTheDocument();
  expect(screen.getByText('Анна')).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'К странице бота'})).toBeNull();
  await click('Назад');
  expect(await screen.findByRole('link', {name: /StudyBot.*Уроки/})).toBeInTheDocument();
  expect(window.location.hash).toBe('#' + filter);
  await click('Портфель');
  expect(await screen.findByText('Публикаций пока нет')).toBeInTheDocument();
});

it('saves a returned revision and submits the previewed text once even if the answer is lost', async (): Promise<void> => {
  const saved = {...post, status: 'draft', revision: '7', latestRevision: '7', draft: {...content, title: 'Диалоги'}};
  const submitted = {...saved, status: 'in_review', revision: '8'};
  const returned = {...post, status: 'changes_requested', revision: '6', latestRevision: '4', history: {items: [
    {id: '8', kind: 'publication_return', contentRevision: '4', content, actorName: 'Иван', actorId: '2',
      reason: 'Уточните тему', createdAt: date},
  ]}};
  let current: object = returned;
  const writes: Record<string, unknown>[] = [];
  let receipt = '';
  const view = start(posts + '/11', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === '/owner/publications/11' && method === 'GET') return Response.json(current);
    if (path === '/owner/publications/11' && method === 'PATCH') {
      writes.push(body);
      current = saved;
      return Response.json({requestId: body.requestId, kind: 'publication_save', publication: saved, status: 'confirmed',
        code: 'ok', createdAt: date, botId: id, revision: '7'});
    }
    if (path === '/owner/publications/11/submit') {
      writes.push(body);
      current = submitted;
      receipt = String(body.requestId);
      throw new TypeError('lost');
    }
    if (path === '/news/requests/' + receipt) {
      return Response.json({requestId: receipt, kind: 'publication_submit', publication: submitted, status: 'confirmed',
        code: 'ok', createdAt: date, botId: id, revision: '8'});
    }
    return Response.json({}, {status: 404});
  });
  expect(await screen.findByText('Уточните тему')).toBeInTheDocument();
  await click('Исправить');
  fireEvent.change(await screen.findByLabelText('Заголовок'), {target: {value: 'Диалоги'}});
  await click('Сохранить и посмотреть');
  expect(await screen.findByRole('heading', {name: 'Диалоги'})).toBeInTheDocument();
  await click('Отправить изменения');
  expect(await screen.findByText('На проверке')).toBeInTheDocument();
  expect(writes).toEqual([
    {requestId: expect.any(String), expectedRevision: '6', content: saved.draft},
    {requestId: receipt, expectedRevision: '7'},
  ]);
  expect(sessionStorage.length).toBe(0);
  view.unmount();
  start('/news/posts/11', (path: string): Response => Response.json(path === '/news/11' ? article : {items: []}), '9');
  expect(await screen.findByRole('heading', {name: 'Уроки'})).toBeInTheDocument();
  expect(screen.queryByText('Диалоги')).toBeNull();
  expect(screen.queryByText('Уточните тему')).toBeNull();
});

it('keeps the session after loss of ownership, and does not show private data', async (): Promise<void> => {
  const paths: string[] = [];
  start(cabinet, (path: string): Response => {
    paths.push(path);
    return Response.json({}, {status: 404});
  });
  await waitFor((): void => expect(paths).toContain(cabinet));
  expect(await screen.findByRole('alert')).toHaveTextContent(/недоступ/i);
  await click('Назад');
  await waitFor((): void => expect(window.location.hash).toBe('#/owner/bots'));
  expect(screen.queryByText(/через Telegram/)).toBeNull();
});

it('resends only the exact saved patchnote after a missing receipt and handles a stale submit', async (): Promise<void> => {
  const draft = {category: 'patchnote', title: 'Новые темы', version: '2', body: 'Семья'};
  const saved = {...post, activeRevision: undefined, draft, status: 'draft', revision: '1'};
  const writes: Record<string, unknown>[] = [];
  let lookup = '';
  let missing = false;
  start(posts + '/new', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === posts && method === 'POST') {
      writes.push(body);
      if (writes.length === 1) throw new TypeError('no connection');
      return Response.json({requestId: body.requestId, kind: 'publication_create', publication: saved, status: 'confirmed',
        code: 'ok', createdAt: date, botId: id, revision: '1'});
    }
    if (path.startsWith('/news/requests/')) {
      lookup = path;
      return Response.json({}, {status: 404});
    }
    if (path === '/owner/publications/11') return missing ? Response.json({}, {status: 404}) : Response.json(saved);
    if (path === '/owner/publications/11/submit') {
      missing = true;
      return Response.json({requestId: body.requestId, kind: 'publication_submit', status: 'rejected',
        code: 'stale', createdAt: date}, {status: 409});
    }
    return Response.json({}, {status: 404});
  });
  fireEvent.change(await screen.findByLabelText('Категория'), {target: {value: 'patchnote'}});
  fireEvent.change(screen.getByLabelText('Заголовок'), {target: {value: draft.title}});
  fireEvent.change(screen.getByLabelText('Текст'), {target: {value: draft.body}});
  expect(screen.getByText('Сохранить и посмотреть')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Версия'), {target: {value: draft.version}});
  await click('Сохранить и посмотреть');
  expect(await screen.findByRole('heading', {name: draft.title})).toBeInTheDocument();
  expect(writes).toEqual([{requestId: expect.any(String), content: draft}, writes[0]]);
  expect(lookup).toBe('/news/requests/' + writes[0]?.requestId);
  await click('Отправить на проверку');
  expect(await screen.findByRole('alert')).toHaveTextContent('Данные изменились');
  expect(sessionStorage.length).toBe(0);
  await click('Обновить данные');
  expect(await screen.findByRole('alert')).toHaveTextContent('недоступен');
  expect(screen.queryByText(draft.title)).toBeNull();
});

it('shows a returned profile next to unchanged approved data and submits only the editable fields', async (): Promise<void> => {
  const change = {...profile, description: 'Словарь с озвучкой'};
  const corrected = {...change, description: 'Карточки слов с озвучкой'};
  const request = vi.fn();
  let current = {...bot, review: {profile: change, status: 'changes_requested', updatedAt: date, reason: 'Опишите формат'}};
  start(cabinet + '/profile', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === cabinet) return Response.json(current);
    if (path === cabinet + '/profile' && method === 'PATCH') {
      request(body);
      const review = {profile: corrected, status: 'in_review', updatedAt: date, reason: ''};
      current = {...bot, review, revision: '3'};
      return Response.json({requestId: body.requestId, kind: 'profile_submit', review, status: 'confirmed',
        code: 'ok', createdAt: date, botId: id, revision: '3'});
    }
    return Response.json({}, {status: 404});
  });
  expect(await screen.findByText('Опишите формат')).toBeInTheDocument();
  expect(screen.getByLabelText('Описание')).toHaveValue(change.description);
  fireEvent.change(screen.getByLabelText('Описание'), {target: {value: 'а'.repeat(4097)}});
  expect(screen.getByRole('alert')).toHaveTextContent('Сократите описание до 4096 символов');
  expect(screen.getByText('Отправить на проверку')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Описание'), {target: {value: corrected.description}});
  fireEvent.change(screen.getByLabelText('Ссылка'), {target: {value: 'example.org'}});
  expect(screen.getByRole('alert')).toHaveTextContent('https://example.org');
  expect(screen.getByText('Отправить на проверку')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Ссылка'), {target: {value: corrected.links}});
  await click('Отправить на проверку');
  expect(await screen.findByText('Сведения на проверке')).toBeInTheDocument();
  expect(screen.getByText(profile.description)).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith({requestId: expect.any(String), expectedRevision: bot.revision, profile: corrected});
  await click('Профиль бота');
  expect(await screen.findByLabelText('Описание')).toBeDisabled();
});

it('restores a receipt for its account only, without persisting or reconstructing the draft', async (): Promise<void> => {
  let key = '';
  const writes = vi.fn();
  const view = start(posts + '/new', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === cabinet) return Response.json(bot);
    if (method === 'POST') {
      writes();
      key = String(body.requestId);
    }
    return Response.json({}, {status: 503});
  });
  fireEvent.change(await screen.findByLabelText('Заголовок'), {target: {value: 'Личные заметки'}});
  await click('Сохранить черновик');
  expect(await screen.findByRole('alert')).toHaveTextContent('пока неизвестен');
  const marker = sessionStorage.getItem('botx.pending.news');
  expect(JSON.parse(marker!)).toEqual({userId: '7', kind: 'publication_create', requestId: key});
  view.unmount();
  const checks: string[] = [];
  const restore = start('/balance', (path: string, method: string): Response => {
    if (method !== 'GET') writes();
    checks.push(path);
    return Response.json({}, {status: 404});
  });
  await click('Проверить результат по новостям');
  await click('Проверить результат');
  expect(await screen.findByRole('alert')).toHaveTextContent('пока неизвестен');
  expect(writes).toHaveBeenCalledTimes(1);
  expect(checks).toEqual(['/news/requests/' + key]);
  restore.unmount();
  start('/balance', (path: string): Response => {
    checks.push(path);
    return Response.json({}, {status: 403});
  }, '8');
  expect(await screen.findByText('Мои боты')).toBeInTheDocument();
  expect(screen.queryByText('Проверить результат по новостям')).toBeNull();
  expect(sessionStorage.length).toBe(0);
  expect(checks).toHaveLength(1);
});

it('explains an empty news recovery link and returns to the feed', async (): Promise<void> => {
  const requests: string[] = [];
  start('/news/recovery', (path: string, method: string): Response => {
    requests.push(method + ' ' + path);
    return Response.json({items: [article]});
  });
  expect(await screen.findByText('Нет действий для проверки.')).toBeVisible();
  expect(screen.queryByRole('button', {name: /Проверить результат/})).toBeNull();
  expect(requests).toEqual([]);
  await click('К новостям', 'link');
  expect(await screen.findByRole('link', {name: /StudyBot.*Уроки/})).toBeVisible();
  expect(requests).toEqual(['GET /news?feed=all']);
});

it('shows only the public system credit and no revision controls in a post', async (): Promise<void> => {
  const item = {publicationId: '12', source: 'system', authorName: 'Команда BOTX', revision: '1', publishedAt: date,
    content: {...content, title: 'Версия приложения'}};
  start('/news/system', (path: string): Response => {
    if (path === '/news/12') return Response.json(item);
    if (path === '/news?feed=system') return Response.json({items: [item]});
    return Response.json({}, {status: 404});
  });
  await click(/Версия приложения/, 'link');
  expect(await screen.findByText('Команда BOTX')).toBeInTheDocument();
  expect(screen.queryByText(/Подписаться/)).toBeNull();
  expect(screen.queryByText('История изменений')).toBeNull();
  expect(await screen.findByRole('heading', {name: item.content.title, level: 1})).toBeVisible();
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Новости BOTX'})).toBeInTheDocument();
});

it('ignores a late response from the previous feed and refreshes the active version', async (): Promise<void> => {
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve: (response: Response) => void): void => {finish = resolve;});
  const first = vi.fn();
  let active = article;
  start('/news?feed=portfolio', (path: string): Response | Promise<Response> => {
    if (path === '/news?feed=portfolio') {
      first();
      return delayed;
    }
    if (path === '/news?feed=all') return Response.json({items: [active]});
    return Response.json({}, {status: 404});
  });
  await waitFor((): void => expect(first).toHaveBeenCalledOnce());
  window.location.hash = '#/news?feed=all';
  expect(await screen.findByText('Уроки')).toBeInTheDocument();
  await act(async (): Promise<void> => {
    finish(Response.json({items: []}));
    await delayed;
  });
  expect(screen.getByText('Уроки')).toBeInTheDocument();
  active = {...article, revision: '4', content: {...content, title: 'Новые уроки'}};
  await click('Обновить');
  expect(await screen.findByText('Новые уроки')).toBeInTheDocument();
  expect(screen.queryByText('Уроки')).toBeNull();
});

it.each([
  {authorName: bot.name, showsAuthor: false},
  {authorName: 'Анна', showsAuthor: true},
])('shows the bot identity and keeps a distinct author ($authorName)', async ({authorName, showsAuthor}: {
  authorName: string; showsAuthor: boolean;
}): Promise<void> => {
  const item = {...article, authorName};
  start('/news?feed=all', (path: string): Response => {
    if (path === '/news/11') return Response.json(item);
    return Response.json({items: [item]});
  });
  expect(await screen.findByText('Уроки')).toBeVisible();
  expect(screen.getByText('@study_bot')).toBeVisible();
  expect(screen.getAllByText(bot.name, {exact: true})).toHaveLength(1);
  if (showsAuthor) expect(screen.getByText(authorName, {exact: true})).toBeVisible();

  await click(/Уроки/, 'link');
  expect(await screen.findByRole('heading', {name: 'Уроки'})).toBeVisible();
  expect(screen.getByText('@study_bot')).toBeVisible();
  if (showsAuthor) expect(screen.getByText(authorName, {exact: true})).toBeVisible();
  else expect(screen.getAllByText(bot.name, {exact: true})).toHaveLength(1);
});

it('distinguishes a pending revision from a first submission and opens the approved text from its status', async (): Promise<void> => {
  const pending = {...post, status: 'in_review', revision: '5', latestRevision: '4', draft: {...content, body: 'Скрытый текст'}};
  const first = {...pending, publicationId: '12', activeRevision: undefined, draft: {...content, title: 'Первый урок'}};
  start(posts, (path: string): Response => {
    if (path === cabinet) return Response.json(bot);
    if (path === posts) return Response.json({items: [pending, first]});
    if (path === '/owner/publications/11') return Response.json(pending);
    if (path === '/news/11') return Response.json(article);
    if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: false});
    return Response.json({}, {status: 404});
  });
  expect(await screen.findByRole('button', {name: /Первый урок.*На проверке/})).not.toHaveTextContent('Опубликовано');
  await click(/Уроки.*Опубликовано · Изменения на проверке/);
  await screen.findByRole('heading', {name: 'Изменения отправлены'});
  expect(screen.queryByText('История изменений')).toBeNull();
  await click('Открыть текущую версию');
  await screen.findByText(content.body);
  expect(screen.queryByText(pending.draft.body)).toBeNull();
  await click('Назад');
  await screen.findByRole('heading', {name: 'Изменения отправлены'});
  expect(window.location.hash).toBe('#' + posts + '/11');
  await click('К публикациям');
  await screen.findByRole('heading', {name: 'Мои публикации'});
});

it.each([posts + '/11', '/news/posts/11'])('redirects an old history link to the current post at %s', async (path) => {
  const calls: string[] = [];
  start(path + '/history', (url: string): Response => {
    calls.push(url);
    if (url === '/owner/publications/11') return Response.json(post);
    if (url === '/news/11') return Response.json(article);
    if (url === '/news/bots/' + id) return Response.json({...bot, subscribed: false});
    return Response.json({}, {status: 404});
  });
  await waitFor(() => expect(window.location.hash).toBe('#' + path));
  expect(await screen.findByText(content.body)).toBeVisible();
  expect(screen.queryByText('История изменений')).toBeNull();
  expect(calls.some((url) => url.includes('/history'))).toBe(false);
});

it('keeps approval details out of the published post before and after opening the feed', async (): Promise<void> => {
  const reason = 'Проверили описание';
  start(posts + '/11', (path: string): Response => {
    if (path === '/owner/publications/11') return Response.json({...post, updatedAt: '2026-03-20T13:15:00Z',
      history: {items: [{reason, actorName: 'Редактор'}]}});
    if (path === '/news/11') return Response.json(article);
    if (path === '/news?feed=all') return Response.json({items: [article]});
    if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: false});
    return Response.json({}, {status: 404});
  });
  expect(await screen.findByText(content.body)).toBeVisible();
  expect(screen.queryByText('Опубликовано')).toBeNull();
  expect(screen.queryByText(/Редакция 1/)).toBeNull();
  expect(screen.queryByText(reason)).toBeNull();
  expect(screen.queryByText('Редактор')).toBeNull();
  const published = new Date(date).toLocaleString('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  expect(screen.getByText(published)).toBeVisible();
  expect(screen.queryByText('История изменений')).toBeNull();
  await click('Открыть в ленте');
  await screen.findByText('Все новости бота');
  expect(window.location.hash).toBe('#/news/posts/11');
  expect(screen.queryByText(reason)).toBeNull();
  await click('К новостям');
  await screen.findByRole('heading', {name: 'Новости'});
  expect(await screen.findByRole('link', {name: /StudyBot.*Уроки/})).toBeVisible();
  expect(window.location.hash).toBe('#/news');
  await click('Назад');
  await screen.findByText('Все новости бота');
  await click('Назад');
  expect(await screen.findByRole('button', {name: 'Новая редакция'})).toBeEnabled();
  expect(screen.queryByText(reason)).toBeNull();
});

it('creates a new version of a published post and preserves the active reader edition', async (): Promise<void> => {
  const edited = {...content, body: 'Новый материал'};
  const draft = {...post, revision: '4', latestRevision: '4', status: 'draft', draft: edited};
  let saved = false;
  const amend = vi.fn();
  start(posts + '/11', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path !== '/owner/publications/11') return Response.json({}, {status: 404});
    if (method === 'GET') return Response.json(saved ? draft : post);
    amend(method, body);
    saved = true;
    return Response.json({requestId: body.requestId, kind: 'publication_save', publication: draft, status: 'confirmed',
      code: 'ok', createdAt: date, botId: id, revision: '4'});
  });
  await click('Новая редакция');
  fireEvent.change(await screen.findByLabelText('Текст'), {target: {value: edited.body}});
  await click('Сохранить черновик');
  expect(await screen.findByText(/Читатели видят редакцию 1/)).toBeInTheDocument();
  expect(amend).toHaveBeenCalledWith('PATCH', {requestId: expect.any(String), expectedRevision: '3', content: edited});
  expect(screen.getByText(edited.body)).toBeInTheDocument();
});

it('keeps the approved application separate from the live market and earlier rejection', async (): Promise<void> => {
  const registered = {...bot, application: {id: '8', status: 'approved', verification: 'verified'},
    issue: {marketId: '44', symbol: 'STUDY2', status: 'delisted', basePriceMinor: '300', issuedQuantity: '321', createdAt: date}};
  start('/owner/bots', (path: string): Response => {
    if (path === '/owner/bots') return Response.json({items: [registered]});
    if (path === '/owner/listings') return Response.json({items: [{
      botId: id, id: '2', ownerId: '7', revision: '6', status: 'rejected', draft: {...profile, username: bot.username, name: bot.name},
      moderation: {}, verification: {status: 'verified'}, updatedAt: date,
    }]});
    if (path === cabinet) return Response.json(registered);
    return Response.json({}, {status: 404});
  });
  expect(await screen.findByRole('link', {name: /Одобрен.*STUDY2/})).toHaveAttribute('href', '#/owner/applications/8/status');
  expect(await screen.findByRole('link', {name: /Заявка отклонена/})).toHaveAttribute('href', '#/owner/applications/2/status');
  await click(/StudyBot/, 'link');
  expect(await screen.findByText('Снят с торгов · STUDY2')).toBeInTheDocument();
  expect(screen.queryByText('На бирже')).toBeNull();
  expect(screen.getByText('Публикации')).toBeInTheDocument();
  await click('Параметры листинга');
  expect(await screen.findByText('История выпуска')).toBeVisible();
  expect(screen.getByText('Первичное размещение')).toBeVisible();
  expect(screen.getByText('963,00 BC')).toBeVisible();
  expect(screen.getByText('321 акция')).toBeVisible();
  const issuedAt = new Date(date).toLocaleString('ru-RU', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  }).replace(' в ', ', ');
  expect(screen.getByText(issuedAt)).toHaveAttribute('datetime', date);
  expect(screen.queryByText('Администратор')).toBeNull();
});

it('keeps the filtered subscriptions as the return destination when browsing a single bot', async (): Promise<void> => {
  const feed = '/news?feed=subscriptions&category=update';
  start(feed, (path: string): Response => {
    if (path === '/me/subscriptions') return Response.json({items: [bot]});
    if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: true});
    if (path.startsWith('/news?feed=subscriptions')) return Response.json({items: [article]});
    return Response.json({}, {status: 404});
  });
  await click('Мои подписки');
  await click(/StudyBot/);
  expect(await screen.findByText('Уроки')).toBeInTheDocument();
  expect(window.location.hash).toContain('botId=' + id);
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Мои подписки'})).toBeInTheDocument();
  await click('Назад');
  expect(await screen.findByText('Уроки')).toBeInTheDocument();
  expect(window.location.hash).toBe('#' + feed);
});

it('clears only a directly refused draft when the server closes the session', async (): Promise<void> => {
  const writes = vi.fn();
  start(posts + '/new', (path: string, method: string): Response => {
    if (path === cabinet) return Response.json(bot);
    writes(path, method);
    return Response.json({code: 'unauthorized'}, {status: 401});
  });
  fireEvent.change(await screen.findByLabelText('Заголовок'), {target: {value: 'Черновик'}});
  await click('Сохранить черновик');
  await screen.findByText(/Откройте приложение заново/);
  expect(writes).toHaveBeenCalledExactlyOnceWith(posts, 'POST');
  expect(sessionStorage.getItem('botx.pending.news')).toBeNull();
});

it.each([
  ['publication_create', 404],
  ['system_publish', 403],
] as const)('can subscribe after an inconclusive %s check without losing or replaying the old request',
  async (kind: string, status: number): Promise<void> => {
    const requestId = crypto.randomUUID();
    const marker = JSON.stringify({userId: '7', requestId, kind});
    sessionStorage.setItem('botx.pending.news', marker);
    const writes = vi.fn();
    const checks = vi.fn();
    start('/balance', (path: string, method: string, body: Record<string, unknown>): Response => {
      if (path === '/news/requests/' + requestId) {
        checks(method);
        return Response.json({}, {status});
      }
      if (path === '/news?feed=all') return Response.json({items: [article]});
      if (path === '/news/11') return Response.json(article);
      if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: false});
      writes(method, path, body.requestId);
      return Response.json({...body, kind: 'subscription_set', status: 'confirmed', code: 'ok', botId: id,
        subscribed: true, createdAt: date});
    });
    await click('Проверить результат по новостям');
    await click('Проверить результат');
    await screen.findByRole('alert');
    await click('К новостям', 'link');
    await click(/StudyBot.*Уроки/, 'link');
    await click('Подписаться');
    await screen.findByText('Отписаться');
    expect(checks).toHaveBeenCalledExactlyOnceWith('GET');
    expect(writes).toHaveBeenCalledExactlyOnceWith('PUT', '/me/subscriptions/' + id, expect.not.stringMatching(requestId));
    expect(sessionStorage.getItem('botx.pending.news')).toBe(marker);
  });

it('keeps the confirmed cabinet and publications available while another listing creation is unresolved',
  async (): Promise<void> => {
    const requestId = crypto.randomUUID();
    const marker = JSON.stringify({requestId, kind: 'create'});
    sessionStorage.setItem('botx.listing.owner.7', marker);
    const calls: string[] = [];
    const registered = {...bot, application: {id: '36', status: 'draft', verification: 'verified'}};
    start('/owner/bots', (path: string, method: string): Response => {
      calls.push(method + ' ' + path);
      if (path === '/owner/bots') return Response.json({items: [registered]});
      if (path === '/owner/listings') return Response.json({items: [{
        id: '36', ownerId: '7', botId: id, status: 'draft', revision: '3', updatedAt: date,
        draft: {...profile, username: bot.username, name: bot.name}, verification: {status: 'verified'}, moderation: {},
      }]});
      if (path === cabinet) return Response.json(registered);
      if (path === posts) return Response.json({items: [post]});
      return Response.json({code: 'not_found'}, {status: 404});
    });
    await screen.findByText(/Результат пока неизвестен/);
    await screen.findByText('StudyBot');
    expect(screen.getAllByText('StudyBot')).toHaveLength(1);
    expect(screen.queryByText('Добавить бота')).toBeNull();
    await click('В кабинет бота');
    await click('Публикации');
    await screen.findByText(content.title);
    expect(calls).toContain('GET /listing/requests/' + requestId);
    expect(calls).toContain('GET /owner/bots');
    expect(calls.every((call: string): boolean => call.startsWith('GET '))).toBe(true);
    expect(sessionStorage.getItem('botx.listing.owner.7')).toBe(marker);
  });

it('retains a second lost command independently and lets the account reconcile either request after reopening',
  async (): Promise<void> => {
    const first = crypto.randomUUID();
    const marker = JSON.stringify({userId: '7', kind: 'publication_create', requestId: first});
    sessionStorage.setItem('botx.pending.news', marker);
    let second = '';
    const view = start('/news/posts/11', (path: string, method: string, body: Record<string, unknown>): Response => {
      if (path === '/news/11') return Response.json(article);
      if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: false});
      if (method === 'PUT') second = String(body.requestId);
      return Response.json({}, {status: 503});
    });
    await click('Подписаться');
    await waitFor((): void => {expect(sessionStorage.length).toBe(2);});
    expect(second).not.toBe('');
    view.unmount();
    const checks: string[] = [];
    start('/news/recovery', (path: string, method: string): Response => {
      checks.push(method + ' ' + path);
      if (path === '/news/requests/' + second) return Response.json({requestId: second, kind: 'subscription_set',
        status: 'confirmed', code: 'ok', botId: id, subscribed: true, createdAt: date});
      return Response.json({}, {status: 404});
    });
    await click(/Проверить.*подписк/i);
    await screen.findByText(/Выполнено/);
    expect(sessionStorage.getItem('botx.pending.news')).toBe(marker);
    expect(sessionStorage.length).toBe(1);
    await click('Проверить результат');
    await screen.findByRole('alert');
    expect(checks).toEqual(['GET /news/requests/' + second, 'GET /news/requests/' + first]);
  });

it.each([false, true])('returns from a bot feed via the article to its filtered subscriptions (Telegram Back %s)',
  async (telegram: boolean): Promise<void> => {
    const feed = '/news?feed=subscriptions&category=update';
    let press: (() => void) | undefined;
    const button = {
      show: vi.fn(), hide: vi.fn(),
      onClick: (handler: () => void): void => {press = handler;},
      offClick: (): void => {press = undefined;},
    };
    const back = async (): Promise<void> => {
      if (telegram) act((): void => press!());
      else await click('Назад');
    };
    start(feed, (path: string): Response => {
      if (path === '/news/11') return Response.json(article);
      if (path === '/news/bots/' + id) return Response.json({...bot, subscribed: true});
      if (path.startsWith('/news?')) return Response.json({items: [article]});
      return Response.json({}, {status: 404});
    }, '7', telegram ? button : undefined);
    await click(/StudyBot.*Уроки/, 'link');
    await screen.findByText('Все новости бота');
    const opened = window.location.hash;
    await click('Все новости бота');
    await screen.findByRole('link', {name: /StudyBot.*Уроки/});
    expect(window.location.hash).toContain('botId=' + id);
    await back();
    await waitFor((): void => {expect(window.location.hash).toBe(opened);});
    await screen.findByText('Все новости бота');
    await back();
    await screen.findByRole('link', {name: /StudyBot.*Уроки/});
    expect(window.location.hash).toBe('#' + feed);
    expect(screen.getByLabelText('Категория')).toHaveValue('update');
    expect(screen.getByRole('button', {name: 'Подписки'})).toHaveAttribute('aria-pressed', 'true');
  });
