import {useCallback, useEffect, useEffectEvent, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Link, Navigate, useLocation, useMatch, useNavigate} from 'react-router-dom';
import {ListingRecovery} from './ServerListingRoutes';
import {ConnectedFeed, ConnectedFeedHeader, ConnectedSubscriptions, NewsSkeletons} from '../features/news/NewsFeedPage';
import {ConnectedOwnerPublications} from '../features/news/OwnerPublicationsPage';
import {ConnectedEditor} from '../features/news/PublicationEditorPage';
import {ConnectedPublicationHistory} from '../features/news/PublicationHistoryPage';
import {ChannelActions, ConnectedArticle} from '../features/news/PublicationPage';
import {ConnectedPreview} from '../features/news/PublicationPreviewPage';
import {ConnectedPublicationStatus} from '../features/news/PublicationStatusPage';
import {ConnectedSystemNews} from '../features/news/SystemNewsPage';
import {ConnectedBotMetadata} from '../features/owner/BotMetadataPage';
import {ConnectedListingParameters} from '../features/owner/ListingParametersPage';
import {ConnectedOwnerBot} from '../features/owner/OwnerBotPage';
import {ApplicationLink, ConnectedOwnerDashboard} from '../features/owner/OwnerDashboardPage';
import {ApiError} from '../shared/data/economy-client';
import type {ListingRecord} from '../shared/data/listing-contracts';
import {newsMessage} from '../shared/data/news-client';
import type {NewsAction, NewsClient} from '../shared/data/news-client';
import type {NewsChannel, NewsPage, NewsReceipt, Subscription} from '../shared/data/news-contracts';
import {positiveInt64 as validId} from '../shared/data/wire-values';
import type {ServerSource} from '../shared/data/server-source';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import {Pagination} from '../shared/ui/Pagination';
import {EmptyState} from '../shared/ui/EmptyState';
import {Icon} from '../shared/ui/Icon';
import feedStyles from '../features/news/NewsFeed.module.css';
import styles from '../features/owner/OwnerDashboard.module.css';

export function isNewsRoute(path: string): boolean {
  return path === '/news' || path.startsWith('/news/') ||
    /^\/owner\/bots(?:\/[^/]+(?:\/(?:profile|listing|publications(?:\/.*)?))?)?$/.test(path);
}

// The router keys the screen by account and location. A late read must never replace a newer screen.
export function NewsResource<T>({load, children, errorTitle, loading}: {
  load: (signal: AbortSignal) => Promise<T>; children: (value: T) => ReactElement;
  errorTitle?: string | undefined;
  loading?: ReactElement | undefined;
}): ReactElement {
  const [value, setValue] = useState<{data: T} | {error: string}>();
  const [attempt, retry] = useState(0);
  const read = useEffectEvent(load);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    void read(signal).then((data: T): void => {
      if (!signal.aborted) setValue({data});
    }).catch((error: unknown): void => {
      if (!signal.aborted) setValue({error: newsMessage(error)});
    });
    return (): void => controller.abort();
  }, [attempt]);
  if (!value) return loading ?? <p role="status">Загрузка…</p>;
  if ('data' in value) return children(value.data);
  const repeat = <Button onClick={(): void => {setValue(undefined); retry(attempt + 1);}}>Повторить</Button>;
  if (!errorTitle) return <><p role="alert">{value.error}</p>{repeat}</>;
  return <div className={feedStyles.feedback} role="alert">
    <EmptyState icon="x" tone="negative" title={errorTitle} description={value.error}>{repeat}</EmptyState>
  </div>;
}

export function NewsList<T>({load, children, errorTitle, loading}: {
  load: (cursor: string, signal: AbortSignal) => Promise<NewsPage<T>>; children: (items: T[]) => ReactElement;
  errorTitle?: string;
  loading?: ReactElement;
}): ReactElement {
  const [cursor, setCursor] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{cursor: string; attempt: number; page: NewsPage<T>} |
    {cursor: string; attempt: number; error: string}>();
  const read = useEffectEvent(load);
  useEffect((): (() => void) => {
    const controller = new AbortController();
    const {signal} = controller;
    void read(cursor, signal).then((page: NewsPage<T>): void => {
      if (!signal.aborted) setResult({cursor, attempt, page});
    }).catch((failure: unknown): void => {
      if (!signal.aborted) setResult({cursor, attempt, error: newsMessage(failure)});
    });
    return (): void => controller.abort();
  }, [cursor, attempt]);
  const current = result && result.cursor === cursor && result.attempt === attempt ? result : undefined;
  const page = current && 'page' in current ? current.page : undefined;
  const error = current && 'error' in current ? current.error : undefined;
  const retry = <Button onClick={(): void => setAttempt((value: number): number => value + 1)}>Повторить</Button>;
  return <>
    <Pagination local cursor={cursor} next={page?.nextCursor} onChange={(value: string): void => {
      setCursor(value);
      setAttempt((currentAttempt: number): number => currentAttempt + 1);
    }} loading={!page && !error} />
    {page ? children(page.items) : error && errorTitle ? <div className={feedStyles.feedback} role="alert">
      <EmptyState icon="x" tone="negative" title={errorTitle} description={error}>{retry}</EmptyState>
    </div> : error ? <><p role="alert">{error}</p>{retry}</> : loading ?? <p role="status">Загрузка…</p>}
  </>;
}

export function useNewsAction(client: NewsClient): {action: NewsAction; feedback: ReactElement | null; error?: unknown} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const active = useRef(true);
  const navigate = useNavigate();
  const {pathname, search, state} = useLocation();
  useEffect(() => {
    active.current = true;
    return (): void => {active.current = false;};
  }, []);
  const run: NewsAction['run'] = (request, accepted): void => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    void request().then((receipt: NewsReceipt): void => {
      if (active.current) accepted(receipt);
    }).catch((failure: unknown): void => {
      if (active.current) setError(failure);
    }).finally((): void => {
      if (active.current) setBusy(false);
    });
  };
  const action = {client, busy, run};
  if (!busy && client.unresolved && !(error instanceof ApiError && error.status < 500)) return {action, feedback: <>
    <p role="alert">Результат действия пока неизвестен.</p>
    <Button onClick={(): void => {void navigate('/news/recovery');}}>Проверить результат</Button>
  </>};
  const stale = error instanceof ApiError && error.status === 409;
  return {action, error, feedback: error ? <>
    <p role="alert">{newsMessage(error)}</p>
    {stale && <Button onClick={(): void => {void navigate(pathname + search, {replace: true, state});}}>Обновить данные</Button>}
  </> : null};
}

function receiptLink(result: NewsReceipt): ReactElement | null {
  const {kind, publication} = result;
  if (kind === 'profile_decision') return <Link to="/admin/bot-profiles">К модерации профилей</Link>;
  if (kind === 'profile_submit') return <Link to={'/owner/bots/' + result.botId}>В кабинет бота</Link>;
  if (!publication) return null;
  const base = kind === 'system_publish' ? '/admin/publications/botx/' :
    ['publication_approve', 'publication_reject', 'publication_return'].includes(kind) ? '/admin/publications/' :
      '/owner/bots/' + publication.botId + '/publications/';
  return <Link to={base + publication.publicationId}>К публикации</Link>;
}

function Recovery({client}: {client: NewsClient}): ReactElement {
  const [result, setResult] = useState<NewsReceipt>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const references = client.references;
  const check = async (requestId: string): Promise<void> => {
    setBusy(true);
    setResult(undefined);
    setError('');
    try {
      setResult(await client.recover(requestId));
    } catch (failure) {
      const unknown = client.references.some((item): boolean => item.requestId === requestId);
      setError(unknown && !(failure instanceof ApiError && failure.status === 403)
        ? 'Итог пока неизвестен. Проверьте результат позднее.' : newsMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return <section className={styles.page}>
    <h1>Результат действия</h1>
    {!references.length && !busy && !result && !error && <p>Нет действий для проверки.</p>}
    {references.map(({requestId, kind}, index: number): ReactElement => {
      const name = kind === 'subscription_set' ? 'Подписка' : kind === 'system_publish' ? 'Новости BOTX' :
        kind.startsWith('profile_') ? 'Профиль бота' : 'Публикация';
      return <Button key={requestId} busy={busy} onClick={(): void => {void check(requestId);}}>
        Проверить результат{references.length > 1 && ' · ' + name + ' №' + (index + 1)}
      </Button>;
    })}
    {error && <p role="alert">{error}</p>}
    {result && <p role="status">Выполнено · {new Date(result.createdAt).toLocaleString('ru-RU')}</p>}
    {result && receiptLink(result)}
    <Link to="/news">К новостям</Link>
  </section>;
}

function Dashboard({source}: {source: ServerSource}): ReactElement {
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback((): void => setRefresh((value: number): number => value + 1), []);
  const registry = <NewsList errorTitle="Не удалось загрузить ботов" load={(cursor, signal) => source.news.bots(cursor, signal)}>
    {(bots): ReactElement => <>
      <ConnectedOwnerDashboard bots={bots} listingPending={Boolean(source.listing.pending)} />
      {bots.some((bot) => 'botId' in bot && bot.application) &&
        <NewsList load={(cursor, signal) => source.listing.list(cursor, signal)}>
          {(items): ReactElement => <>
            {items.filter((item: ListingRecord): boolean => item.status === 'rejected' &&
              !bots.some((bot) => bot.application?.id === item.id)).map((item: ListingRecord): ReactElement =>
              <ApplicationLink key={item.id} item={{id: item.id, status: item.status, verification: item.verification.status}} />)}
          </>}
        </NewsList>}
    </>}
  </NewsList>;
  if (!source.listing.pending) return registry;
  return <ListingRecovery key={refresh} client={source.listing} reload={reload} auto id={undefined}>
    {registry}
  </ListingRecovery>;
}

function OwnerScreen({id, section, action, author}: {
  id: string; section: string; action: NewsAction; author: string;
}): ReactElement {
  const {client} = action;
  const [area, postId, view, extra] = section.split('/');
  if (area !== 'publications' || !postId || postId === 'new') {
    return <NewsResource load={(signal) => client.bot(id, signal)}>
      {(bot): ReactElement => {
        if (section === 'profile') return <ConnectedBotMetadata bot={bot} action={action} />;
        if (section === 'listing') return <ConnectedListingParameters bot={bot} />;
        if (section === 'publications/new') return <ConnectedEditor botId={id} name={bot.name}
          username={bot.username} action={action} author={author} />;
        if (section === 'publications') return <NewsList key={id} load={(cursor, signal) => client.posts(id, cursor, signal)}>
          {(posts) => <ConnectedOwnerPublications bot={bot} posts={posts} />}
        </NewsList>;
        return <ConnectedOwnerBot bot={bot} />;
      }}
    </NewsResource>;
  }
  if (!validId(postId) || extra) return <Navigate replace to={'/owner/bots/' + id} />;
  if (view === 'history') return <NewsList key={id + ':' + postId} load={async (cursor, signal) => {
    const post = await client.post(id, postId, cursor, signal);
    return post.history ?? {items: []};
  }}>{(items) => <ConnectedPublicationHistory items={items} />}</NewsList>;
  return <NewsResource load={(signal) => client.post(id, postId, '', signal)}>
    {(post): ReactElement => {
      if (view === 'edit') return <ConnectedEditor botId={id} name={post.botName || 'Бот недоступен'}
        username={post.username ?? ''} author={post.authorName} post={post} action={action} />;
      if (view === 'preview') return <ConnectedPreview post={post} action={action} />;
      return <ConnectedPublicationStatus post={post} />;
    }}
  </NewsResource>;
}

const maxChannelSearchCharacters = 128;

function ChannelPicker({client}: {client: NewsClient}): ReactElement {
  const {search, state: picker} = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const origin = backPath('/news/bots', search);
  const filters = new URLSearchParams(origin.split('?')[1]);
  const changing = filters.has('botId');
  const state = changing ? picker?.channelState : picker;
  const [query, setQuery] = useState('');
  const [selected, select] = useState(filters.get('botId') ?? '');
  const term = query.trim();
  const tooLong = Array.from(term).length > maxChannelSearchCharacters;
  const apply = (id: string): void => {
    if (!id && state?.newsBack && (!changing || filters.get('origin')?.split('?')[0] === '/news')) {
      void navigate(-1);
      return;
    }
    if (id) {
      if (params.get('find') === '1') filters.delete('feed');
      filters.set('botId', id);
      if (!changing && !filters.has('origin')) filters.set('origin', origin);
    } else {
      filters.delete('botId');
    }
    void navigate('/news' + (filters.size ? '?' + filters : ''), {replace: true, state});
  };
  return <section className={feedStyles.filterSheet}>
    <h1>Выбрать бота</h1>
    <label>Поиск<input type="search" aria-invalid={tooLong} value={query} placeholder="Имя, @username, тикер или ID"
      onChange={(event): void => setQuery(event.target.value)} /></label>
    {tooLong ? <p role="alert">Введите не больше {maxChannelSearchCharacters} символов.</p> :
      <NewsList key={term} load={(cursor, signal) => client.channels(term, cursor, signal)}>
        {(items): ReactElement => <>
          {!items.length && <p>Боты не найдены</p>}
          {items.map((bot: NewsChannel): ReactElement =>
            <button type="button" className={feedStyles.botRow} key={bot.botId} aria-pressed={selected === bot.botId}
              onClick={(): void => select(bot.botId === selected ? '' : bot.botId)}>
              <span>{bot.name} <Icon name="chevron-right" /></span>
              <small>{selected === bot.botId && 'Выбран · '}@{bot.username}</small>
            </button>)}
        </>}
      </NewsList>}
    <p className={feedStyles.muted}>{selected ? 'Выбран 1 бот' : 'Бот не выбран'}</p>
    <Button disabled={!selected} onClick={(): void => apply(selected)}>Показать публикации</Button>
    <Button variant="secondary" onClick={(): void => apply('')}>Сбросить выбор</Button>
  </section>;
}

function ReaderScreen({action}: {action: NewsAction}): ReactElement {
  const {client} = action;
  const {pathname, search} = useLocation();
  const match = useMatch('/news/posts/:id/*');
  const id = match?.params.id;
  if (pathname === '/news/bots') return <ChannelPicker client={client} />;
  if (pathname === '/news/subscriptions') return <NewsList
    load={(cursor, signal) => client.page<Subscription>('/me/subscriptions', cursor, signal)}>
    {(items) => <ConnectedSubscriptions items={items} />}
  </NewsList>;
  if (pathname === '/news' || pathname === '/news/system') {
    const params = new URLSearchParams(search);
    const system = pathname === '/news/system' || params.get('feed') === 'system';
    const filters = new URLSearchParams({feed: system ? 'system' : params.get('feed') ?? 'all'});
    const category = params.get('category');
    const botId = params.get('botId');
    if (category) filters.set('category', category);
    if (!system && botId) filters.set('botId', botId);
    const list = <NewsList key={filters.toString()} errorTitle="Не удалось загрузить новости" loading={<NewsSkeletons />}
      load={(cursor, signal) => client.articles('/news', filters.toString(), cursor, signal)}>
      {(items) => system ? <ConnectedSystemNews items={items} /> : !botId ? <ConnectedFeed items={items} /> :
        <NewsResource load={(signal) => client.channel(botId, signal)}>
          {(channel) => <ConnectedFeed items={items} botName={channel.name}>
            <ChannelActions channel={channel} action={action} />
          </ConnectedFeed>}
        </NewsResource>}
    </NewsList>;
    if (system || botId) return list;
    return <section className={feedStyles.page}><ConnectedFeedHeader />{list}</section>;
  }
  if (!validId(id)) return <Navigate replace to="/news" />;
  if (match?.params['*'] === 'history') return <NewsList key={id}
    load={(cursor, signal) => client.articles('/news/' + id + '/history', '', cursor, signal)}>
    {(items) => <ConnectedPublicationHistory items={items} />}
  </NewsList>;
  return <NewsResource load={(signal) => client.article(id, signal)}>
    {(post): ReactElement => {
      const {botId} = post;
      return <>
        <ConnectedArticle post={post} />
        {post.source === 'bot' && botId && <NewsResource load={(signal) => client.channel(botId, signal)}>
          {(channel) => <ChannelActions channel={channel} action={action} />}
        </NewsResource>}
      </>;
    }}
  </NewsResource>;
}

function backPath(path: string, search: string): string {
  if (path === '/news/recovery') return '/balance';
  if (path.startsWith('/owner/bots/')) {
    if (path.endsWith('/preview')) return path.slice(0, -'preview'.length) + 'edit';
    return path.slice(0, path.lastIndexOf('/'));
  }
  if (path.endsWith('/history')) return path.slice(0, -'/history'.length) + search;
  const origin = new URLSearchParams(search).get('origin');
  if (origin && /^\/news(?:[/?]|$)/.test(origin)) return origin;
  if (path === '/news' && origin && /^\/asset\/[1-9]\d*(?:\?range=(?:1h|1d|7d|30d))?$/.test(origin)) return origin;
  return path === '/news' ? '/balance' : '/news';
}

export function ServerNewsRoutes({source, returnToTab}: {source: ServerSource; returnToTab: () => void}): ReactElement {
  const {pathname, search, state} = useLocation();
  const navigate = useNavigate();
  const owner = useMatch('/owner/bots/:botId/*');
  const id = owner?.params.botId;
  const {action, feedback} = useNewsAction(source.news);
  const user = source.snapshot().user;
  const author = user?.username || 'Игрок ' + user?.id;
  const back = (): void => {
    const params = new URLSearchParams(search);
    const feed = params.get('feed');
    if (pathname === '/news' && !params.has('botId') && (feed === 'subscriptions' || feed === 'portfolio')) {
      params.delete('feed');
      void navigate({pathname, search: params.toString()}, {replace: true, state});
    } else if (state?.newsBack || state?.ownerBack) {
      void navigate(-1);
    } else if (pathname === '/owner/bots') {
      returnToTab();
    } else {
      void navigate(backPath(pathname, search), {replace: true, state: state?.channelState});
    }
  };
  return <AppShell title={pathname.startsWith('/owner/') ? 'Мои боты' : 'Новости'} backDisabled={action.busy} onBack={back}>
    <div className={styles.page}>
      {pathname === '/news/recovery' ? <Recovery client={source.news} /> : <>
        {pathname === '/owner/bots' ? <Dashboard source={source} /> :
          owner ? validId(id) ? <OwnerScreen id={id} section={owner.params['*'] ?? ''} action={action} author={author} /> :
            <Navigate replace to="/owner/bots" /> : <ReaderScreen action={action} />}
        {feedback}
      </>}
    </div>
  </AppShell>;
}
