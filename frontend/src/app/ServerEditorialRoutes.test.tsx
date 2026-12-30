import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {App} from './App';

const scroll = HTMLElement.prototype.scrollTo;
const date = '2026-03-19T13:15:00Z';
const profile = {description: 'Словарь', category: 'Образование', links: ''};
const review = {profile: {...profile, description: 'Диалоги'}, status: 'in_review', updatedAt: date};
const bot = {name: 'StudyBot', username: 'study_bot', botId: '37', telegramBotId: '77', revision: '2', profile, review};
const draft = {category: 'patchnote', version: '2', title: 'Уроки', body: 'Каждую пятницу'};
const post = {publicationId: '91', source: 'bot', botId: bot.botId, botName: bot.name, username: bot.username,
  authorName: 'Анна', authorId: '7', revision: '8', latestRevision: '7', draft,
  updatedAt: date, status: 'in_review', activeRevision: '1', publishedAt: date, history: {items: []}};
const queue = '/admin/publications';
const system = queue + '/botx';
const profiles = '/admin/bot-profiles';
const decision = queue + '/91/decision';
const reason = 'Укажите время';
const confirmed = {createdAt: date, status: 'confirmed', code: 'ok'};

type Handler = (path: string, method: string, body: Record<string, unknown>) => Response | Promise<Response>;
function start(path: string, handler: Handler, admin = true): ReturnType<typeof render> {
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  vi.stubGlobal('fetch', async (url: string, options: RequestInit): Promise<Response> => {
    const endpoint = url.slice('/api/v1'.length);
    if (endpoint === '/auth/telegram') return Response.json({accessToken: 'token',
      user: admin ? {id: '22', roles: ['admin', 'player'], username: 'Редактор'} : {id: '7', roles: ['player']}});
    if (endpoint === '/wallet') return Response.json({availableMinor: '50', lockedMinor: '0', ready: true, granted: true});
    return handler(endpoint, options.method ?? 'GET', JSON.parse(String(options.body ?? '{}')));
  });
  window.location.hash = '#' + path;
  return render(<App />);
}

async function click(name: string | RegExp, role = 'button'): Promise<void> {
  fireEvent.click(await screen.findByRole(role, {name}));
}

function fill(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), {target: {value}});
}

afterEach((): void => {
  HTMLElement.prototype.scrollTo = scroll;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  sessionStorage.clear();
  window.location.hash = '';
});

it('returns the reviewed version with a private reason visible only to the owner', async (): Promise<void> => {
  const submitted = vi.fn();
  const result = {...post, status: 'changes_requested', revision: '9'};
  const view = start('/admin', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === queue) return Response.json({items: [post]});
    if (path === queue + '/91') return Response.json(post);
    if (path === decision) {
      submitted(method, body);
      return Response.json({...confirmed, requestId: body.requestId, kind: 'publication_return', publication: result, botId: bot.botId});
    }
    return Response.json({}, {status: 404});
  });
  await click('Модерация публикаций', 'link');
  await click(/StudyBot.*Уроки/);
  expect(await screen.findByText('Анна')).toBeInTheDocument();
  expect(screen.getByText('Каждую пятницу')).toBeInTheDocument();
  await click('Вернуть на доработку');
  expect(screen.getByText('Вернуть публикацию')).toBeDisabled();
  fill('Причина', 'а'.repeat(1025));
  expect(screen.getByRole('alert')).toHaveTextContent('Сократите причину до 1024 символов');
  expect(screen.getByText('Вернуть публикацию')).toBeDisabled();
  fill('Причина', reason);
  await click('Вернуть публикацию');
  expect(await screen.findByText('Отправлено на доработку')).toBeInTheDocument();
  expect(submitted).toHaveBeenCalledWith('POST', {requestId: expect.any(String), expectedRevision: '8',
    reviewedRevision: '7', decision: 'return', reason});
  view.unmount();
  const owner = start('/owner/bots/37/publications/91', (): Response => Response.json({...result, history: {items: [
    {id: '140', kind: 'publication_return', contentRevision: '7', content: draft, actorId: '22', actorName: 'Редактор',
      reason, createdAt: date},
  ]}}), false);
  expect(await screen.findByText(reason)).toBeInTheDocument();
  expect(screen.getByText('Редактор')).toBeInTheDocument();
  owner.unmount();
  start('/news/posts/91', (path: string): Response => Response.json(path === '/news/91' ?
    {publicationId: '91', source: 'bot', botId: bot.botId, botName: bot.name, authorName: 'Анна', revision: '1',
      publishedAt: date, content: {...draft, title: 'Прежняя версия'}} : {items: []}), false);
  expect(await screen.findByText('Прежняя версия')).toBeInTheDocument();
  expect(screen.queryByText(reason)).toBeNull();
  expect(screen.queryByText('Редактор')).toBeNull();
});

it('keeps new submissions separate from approved articles in the bot catalog and its public history', async (): Promise<void> => {
  const article = {publicationId: '91', source: 'bot', botId: bot.botId, botName: bot.name, authorName: post.authorName,
    revision: post.activeRevision, publishedAt: date, content: {...draft, title: 'Вводный урок', body: 'Введение'}};
  start(queue, (path: string): Response => {
    if (path === queue) return Response.json({items: [post]});
    if (path === queue + '/91') return Response.json(post);
    if (path === '/news?feed=bots' || path === '/news/91/history') return Response.json({items: [article]});
    if (path === '/news?feed=system') return Response.json({items: []});
    if (path === '/news/91') return Response.json(article);
    if (path === '/news/bots/37') return Response.json({...bot, subscribed: false});
    return Response.json({}, {status: 404});
  });
  await click('Все публикации ботов');
  await click(/Уроки.*На проверке/);
  expect(await screen.findByText('Каждую пятницу')).toBeVisible();
  await click('Назад');
  await click(/Вводный урок.*Опубликовано/);
  expect(await screen.findByText('Введение')).toBeVisible();
  expect(screen.queryByText('Каждую пятницу')).toBeNull();
  expect(screen.queryByText('Одобрить')).toBeNull();
  await click('История изменений');
  expect(await screen.findByRole('heading', {name: 'История изменений'})).toBeVisible();
  expect(screen.queryByText('Каждую пятницу')).toBeNull();
  await click('Назад');
  await click('Открыть в ленте');
  expect(await screen.findByText('Все новости бота')).toBeVisible();
  expect(screen.queryByText('Каждую пятницу')).toBeNull();
  await click('Назад');
  await screen.findByText('Открыть в ленте');
  await click('Назад');
  await click('BOTX');
  expect(await screen.findByRole('heading', {name: 'Новости BOTX'})).toBeVisible();
  await click('Боты');
  expect(await screen.findByRole('heading', {name: 'Публикации'})).toBeVisible();
  await click('Назад');
  expect(await screen.findByRole('heading', {name: 'Модерация публикаций'})).toBeVisible();
});

it('opens only the approved article from the decision without exposing the moderation reason', async (): Promise<void> => {
  const published = {...post, status: 'published', revision: '9', activeRevision: post.latestRevision};
  start(queue + '/91', (path, method, body): Response => {
    if (path === queue + '/91') return Response.json(post);
    if (path === decision && method === 'POST') return Response.json({...confirmed, kind: 'publication_approve',
      requestId: body.requestId, publication: published});
    if (path === '/news/91') return Response.json({publicationId: '91', source: 'bot', botId: bot.botId, botName: bot.name,
      authorName: post.authorName, revision: post.latestRevision, publishedAt: date, content: draft});
    if (path === '/news/bots/37') return Response.json({...bot, subscribed: false});
    return Response.json({}, {status: 404});
  });
  await click('Одобрить');
  fill('Причина', 'Проверено редактором');
  await click('Одобрить публикацию');
  await screen.findByRole('heading', {name: 'Публикация одобрена'});
  expect(screen.getByText('Проверено редактором')).toBeVisible();
  expect(screen.getByText('Редактор')).toBeVisible();
  await click(/Открыть публикацию/);
  expect(await screen.findByText('Все новости бота')).toBeVisible();
  expect(screen.getByText(draft.body)).toBeVisible();
  expect(screen.queryByText('Проверено редактором')).toBeNull();
  expect(screen.queryByText('Редактор')).toBeNull();
});

it('reloads a conflicting submission before a new decision and uses exactly the new revision', async (): Promise<void> => {
  let current = post;
  const calls: Record<string, unknown>[] = [];
  start(queue + '/91', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === queue + '/91') return Response.json(current);
    if (path === decision && method === 'POST') {
      calls.push(body);
      if (calls.length === 1) {
        current = {...post, revision: '11', latestRevision: '10', draft: {...draft, body: 'В пятницу в 11:00'}};
        return Response.json({status: 'rejected', kind: 'publication_approve', code: 'stale',
          requestId: body.requestId, createdAt: date}, {status: 409});
      }
      return Response.json({...confirmed, kind: 'publication_approve', requestId: body.requestId,
        publication: {...current, status: 'published', revision: '12', activeRevision: '10'}});
    }
    return Response.json({}, {status: 404});
  });
  await click('Одобрить');
  fill('Причина', 'Согласовано');
  await click('Одобрить публикацию');
  expect(await screen.findByText('В пятницу в 11:00')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent(/изменил/);
  expect(screen.queryByDisplayValue('Согласовано')).toBeNull();
  await click('Одобрить');
  fill('Причина', 'Время указано');
  await click('Одобрить публикацию');
  expect(await screen.findByText('Публикация одобрена')).toBeInTheDocument();
  expect(calls).toMatchObject([
    {expectedRevision: '8', reviewedRevision: '7', reason: 'Согласовано'},
    {expectedRevision: '11', reviewedRevision: '10', reason: 'Время указано'},
  ]);
  expect(calls[0]?.requestId).not.toBe(calls[1]?.requestId);
});

it('compares edited and approved profiles and binds a rejection to the version shown', async (): Promise<void> => {
  const submitted = vi.fn();
  start('/admin', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === profiles) return Response.json({items: [bot]});
    if (path === profiles + '/37/decision') {
      submitted(method, body);
      return Response.json({...confirmed, requestId: body.requestId, kind: 'profile_decision', botId: '37',
        review: {...review, status: 'rejected', reason}, revision: '3'});
    }
    return Response.json({}, {status: 404});
  });
  await click('Модерация профилей', 'link');
  expect(await screen.findByText('StudyBot')).toBeInTheDocument();
  expect(screen.getByText('Словарь')).toBeInTheDocument();
  expect(screen.getByText('Диалоги')).toBeInTheDocument();
  await click('Отклонить');
  fill('Причина', reason);
  await click('Отклонить изменения');
  expect(await screen.findByText('Изменения профиля отклонены')).toBeInTheDocument();
  expect(submitted).toHaveBeenCalledWith('POST', {requestId: expect.any(String), expectedRevision: '2',
    decision: 'reject', reason});
});

it('publishes from E81–E85 once after editing a preview, with the team as the only public credit', async (): Promise<void> => {
  const title = 'Новый перевод';
  const content = {title, category: 'update', body: 'Доступен сегодня'};
  const publication = {publicationId: '83', source: 'system', authorId: '22', authorName: 'Редактор', revision: '1',
    latestRevision: '1', activeRevision: '1', draft: content, status: 'published', updatedAt: date, publishedAt: date};
  const item = {publicationId: '83', source: 'system', authorName: 'Команда BOTX', revision: '1', content, publishedAt: date};
  const calls: Record<string, unknown>[] = [];
  start('/admin', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === '/news?feed=system') return Response.json({items: calls.length ? [item] : []});
    if (path === '/news/83') return Response.json(item);
    if (path === '/admin/system-news' && method === 'POST') {
      calls.push(body);
      return Response.json({...confirmed, requestId: body.requestId, kind: 'system_publish', publication, revision: '1'});
    }
    return Response.json({}, {status: 404});
  });
  await click('Новости BOTX', 'link');
  await click('Написать новость');
  expect(await screen.findByText('Новость BOTX')).toBeInTheDocument();
  fill('Заголовок', title);
  fill('Текст', 'Доступен завтра');
  await click('Предпросмотр');
  expect(screen.getByText('Доступен завтра')).toBeInTheDocument();
  await click('Редактировать');
  expect(screen.getByLabelText('Заголовок')).toHaveValue(title);
  fill('Текст', content.body);
  await click('Предпросмотр');
  expect(screen.getByText(content.body)).toBeInTheDocument();
  expect(screen.getByText('Опубликовать')).toBeDisabled();
  fill('Причина публикации', 'а'.repeat(1025));
  expect(screen.getByRole('alert')).toHaveTextContent('Сократите причину до 1024 символов');
  expect(screen.getByText('Опубликовать')).toBeDisabled();
  fill('Причина публикации', 'Решение команды');
  const publish = screen.getByRole('button', {name: 'Опубликовать'});
  fireEvent.click(publish);
  fireEvent.click(publish);
  expect(await screen.findByText('Новость опубликована')).toBeInTheDocument();
  expect(calls).toEqual([{requestId: expect.any(String), content, reason: 'Решение команды'}]);
  await click(new RegExp(title));
  expect(await screen.findByRole('heading', {name: title})).toBeInTheDocument();
  expect(screen.getByText('Команда BOTX')).toBeInTheDocument();
  expect(screen.queryByText('Редактор')).toBeNull();
  expect(screen.queryByText('Решение команды')).toBeNull();
  await click('Назад');
  expect(await screen.findByText('Новости BOTX')).toBeInTheDocument();
});

it.each([profiles, queue, system + '/new'])('keeps a player out of %s', async (path: string): Promise<void> => {
  const api = vi.fn((): Response => Response.json({}, {status: 403}));
  start(path, api, false);
  await waitFor((): void => expect(window.location.hash).toBe('#/balance'));
  expect(screen.queryByText('Написать новость')).toBeNull();
  expect(screen.queryByLabelText('Текст')).toBeNull();
  expect(api).not.toHaveBeenCalled();
});

it('opens the actual moderation record after recovery, without navigating to a private owner route', async (): Promise<void> => {
  let key = '';
  let checks = 0;
  let writes = 0;
  const published = {...post, status: 'published', activeRevision: post.latestRevision, revision: '9'};
  start(queue + '/91', (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === queue + '/91') return Response.json(checks ? published : post);
    if (path === decision && method === 'POST') {
      key = String(body.requestId);
      writes++;
      throw new TypeError('no response');
    }
    if (path === '/news/requests/' + key && ++checks > 1) return Response.json({
      ...confirmed, kind: 'publication_approve', requestId: key, botId: bot.botId, publication: published,
    });
    return Response.json({}, {status: 503});
  });
  await click('Одобрить');
  fill('Причина', 'Проверено');
  await click('Одобрить публикацию');
  await click('Проверить результат');
  await click('Проверить результат');
  const link = await screen.findByRole('link', {name: 'К публикации'});
  expect(link).toHaveAttribute('href', '#/admin/publications/91');
  fireEvent.click(link);
  expect(await screen.findByText('Опубликовано')).toBeInTheDocument();
  expect(screen.queryByText('Одобрить')).toBeNull();
  expect(writes).toBe(1);
});

it('replaces the profile comparison after a conflict and closes the decision form on revoked access', async (): Promise<void> => {
  let active = bot;
  let attempts = 0;
  start(profiles, (path: string, method: string, body: Record<string, unknown>): Response => {
    if (path === profiles) return Response.json({items: [active]});
    if (method === 'POST' && ++attempts === 1) {
      active = {...bot, revision: '4', review: {...review, profile: {...profile, description: 'Викторины'}}};
      return Response.json({status: 'rejected', kind: 'profile_decision', code: 'stale',
        requestId: body.requestId, createdAt: date}, {status: 409});
    }
    return Response.json({code: 'forbidden'}, {status: 403});
  });
  await click('Одобрить');
  fill('Причина', 'Проверено');
  await click('Одобрить изменения');
  expect(await screen.findByText('Викторины')).toBeInTheDocument();
  expect(screen.queryByText('Диалоги')).toBeNull();
  expect(screen.queryByLabelText('Причина')).toBeNull();
  await click('Одобрить');
  fill('Причина', 'Согласовано');
  await click('Одобрить изменения');
  expect(await screen.findByRole('alert')).toHaveTextContent(/прав/i);
  expect(screen.queryByLabelText('Причина')).toBeNull();
  expect(screen.queryByText('Викторины')).toBeNull();
  await click('Назад');
  expect(await screen.findByText('Новости BOTX')).toBeInTheDocument();
});

it('shows who reviewed the text in the internal history, with the reviewed content and reason', async (): Promise<void> => {
  const submitted = {...post, history: {items: [{id: '48', actorId: '44', actorName: 'Ирина',
    kind: 'publication_return', contentRevision: '2', content: {...draft, body: 'Суббота'}, reason, createdAt: date}]}};
  start(queue + '/91', (): Response => Response.json(submitted));
  await click('История модерации');
  expect(await screen.findByText('Ирина · №44')).toBeInTheDocument();
  expect(screen.getByText('Суббота')).toBeInTheDocument();
  expect(screen.getByText(reason)).toBeInTheDocument();
});
