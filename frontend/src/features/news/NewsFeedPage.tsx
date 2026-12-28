import type {NewsArticle, Subscription} from '../../shared/data/news-contracts';
import {categories} from './PublicationEditorPage';
import form from '../owner/OwnerBotProfile.module.css';
import {useState} from 'react';
import type {ReactElement} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {selectNews} from '../../shared/data/demo-news';
import type {NewsCategoryFilter, NewsTab} from '../../shared/data/news-contracts';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import {Icon} from '../../shared/ui/Icon';
import {BotFilterSheet} from './BotFilterSheet';
import {PublicationCard} from './PublicationCard';
import styles from './NewsFeed.module.css';

export function NewsFeedPage({snapshot, source}: {snapshot: AppSnapshot; source: AppDataSource}): ReactElement {
  const {botId} = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  const scenario = new URL(window.location.href).searchParams.get('scenario');
  const rawTab = params.get('tab') ?? (scenario === 'news-following' || scenario === 'news-empty' ? 'following' : scenario === 'news-portfolio' ? 'portfolio' : 'all');
  const tab: NewsTab = rawTab === 'following' || rawTab === 'portfolio' ? rawTab : 'all';
  const rawCategory = params.get('category') ?? (scenario === 'news-quest-events' ? 'events' : 'all');
  const category: NewsCategoryFilter = rawCategory === 'patchnotes' || rawCategory === 'events' ? rawCategory : 'all';
  const bot = snapshot.news.bots.find((item) => item.id === botId);
  const selected = (params.get('bots')?.split(',') ?? []).filter((id: string): boolean => snapshot.news.bots.some((item) => item.id === id));
  const [sheet, setSheet] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const confirmed = params.get('subscribed') === '1' && bot && snapshot.news.subscribedBotIds.includes(bot.id);
  const items = selectNews(snapshot, bot ? 'all' : tab, bot ? [bot.id] : selected, bot ? category : 'all');
  function update(key: string, value: string): void {
    const next = new URLSearchParams(location.search);
    if (value) next.set(key, value); else next.delete(key);
    void navigate(`${location.pathname}?${next.toString()}`);
  }
  async function subscribe(value: boolean): Promise<void> {
    if (!bot || pending) return;
    setPending(true); setError(false);
    try {
      const result = await source.setNewsSubscription(bot.id, value, crypto.randomUUID());
      if (result.ok) update('subscribed', value ? '1' : ''); else setError(true);
    } catch { setError(true); } finally { setPending(false); }
  }
  const tabs = bot ? [['all', 'Все'], ['patchnotes', 'Патчноуты'], ['events', 'События']] : [['all', 'Все'], ['following', 'Подписки'], ['portfolio', 'Портфель']];
  const title = bot ? `Новости ${bot.name}` : tab === 'following' ? 'Подписки' : tab === 'portfolio' ? 'Из портфеля' : 'Новости';
  return <div className={`${styles.page} ${confirmed ? styles.confirmedPage : ''}`}>
    <h1>{title}</h1>
    {!bot && tab !== 'following' && snapshot.news.status === 'ready' && <p className={styles.muted}>{tab === 'portfolio' ? 'Публикации ботов, акции которых есть у тебя' : 'Обновления ботов и события экосистемы'}</p>}
    {!confirmed && <div className={styles.tabs} aria-label={bot ? 'Категория новостей' : 'Лента новостей'}>{tabs.map(([value, label]) => <button key={value} type="button" aria-pressed={(bot ? category : tab) === value} onClick={() => update(bot ? 'category' : 'tab', value!)}>{label}</button>)}</div>}
    {confirmed ? <>
      <div className={styles.notice}><strong>Ты подписан</strong><p>Новые публикации {bot.name} появятся в твоей ленте.</p></div>
      {items.slice(0, 1).map((item) => <PublicationCard key={item.publicationId} publication={item} bot={bot} summary={item.botSummary} />)}
      <div className={styles.primaryActions}><Button onClick={() => void navigate('/news?tab=following')}>К подпискам</Button><Button variant="secondary" busy={pending} onClick={() => void subscribe(false)}>Отписаться</Button></div>
    </> : snapshot.news.status === 'loading' ? <NewsSkeletons /> : snapshot.news.status === 'error' ?
      <div className={styles.feedback}><EmptyState icon="x" tone="negative" title="Не удалось загрузить новости" description="Проверь соединение и попробуй ещё раз. Выбранные фильтры сохранены."><Button onClick={() => void source.reloadNews()}>Повторить</Button></EmptyState></div> : <>
        {!bot && tab === 'all' && <button type="button" className={styles.navigation} onClick={() => setSheet(true)}><span>Все боты <Icon name="chevron-right" /></span><small>{selected.length ? selected.map((id) => snapshot.news.bots.find((item) => item.id === id)?.name).join(', ') : 'Выбрать ботов'}</small></button>}
        {items.length ? items.map((item) => <PublicationCard key={item.publicationId} publication={item} bot={snapshot.news.bots.find((entry) => entry.id === item.botId)} summary={bot ? item.botSummary : tab === 'portfolio' ? item.portfolioSummary : undefined} />) : <div className={`${styles.feedback} ${styles.emptyFeedback}`}><EmptyState icon="briefcase" title="Здесь пока тихо" description={tab === 'following' ? 'Подпишись на ботов, чтобы видеть их обновления в этой ленте.' : 'Здесь пока нет публикаций.'}><div className={styles.actions}><Button onClick={() => setSheet(true)}>Найти ботов</Button><Button variant="secondary" onClick={() => update('tab', 'all')}>Все новости</Button></div></EmptyState></div>}
        {!bot && tab === 'following' && items.length > 0 && <button type="button" className={styles.navigation} onClick={() => setSheet(true)}><span>Мои подписки <Icon name="chevron-right" /></span><small>{snapshot.news.bots.filter((item) => snapshot.news.subscribedBotIds.includes(item.id)).map((item) => item.name).join(', ')}</small></button>}
        {bot && category === 'all' && <><button type="button" className={styles.navigation} onClick={() => void navigate(`/asset/${bot.id}`, {state: {from: 'news'}})}><span>Страница {bot.name} <Icon name="chevron-right" /></span></button><Button busy={pending} onClick={() => void subscribe(!snapshot.news.subscribedBotIds.includes(bot.id))}>{snapshot.news.subscribedBotIds.includes(bot.id) ? 'Отписаться' : 'Подписаться'}</Button></>}
        {!bot && tab === 'all' && <button type="button" className={styles.navigation} onClick={() => void navigate(`/news/system?${new URLSearchParams({origin: `${location.pathname}${location.search}`})}`, {state: {newsBack: true}})}><span>Новости BOTX <Icon name="chevron-right" /></span><small>Обновления биржи и важные объявления</small></button>}
      </>}
    {error && <p role="alert">Не удалось сохранить подписку. Попробуй ещё раз.</p>}
    {sheet && <BotFilterSheet bots={snapshot.news.bots} selected={selected} onClose={() => setSheet(false)} onReset={() => { setSheet(false); const next = new URLSearchParams(location.search); next.delete('bots'); next.set('tab', 'all'); void navigate(`/news?${next}`); }} onApply={(ids) => {setSheet(false); if (ids.length === 1) { const back = new URLSearchParams(location.search); back.set('bots', ids[0]!); void navigate(`/news/bots/${ids[0]}?${new URLSearchParams({from: `?${back}`})}`); } else update('bots', ids.join(','));}} />}
  </div>;
}

export function NewsSkeletons(): ReactElement {
  return <div className={styles.skeletons} role="status" aria-label="Загрузка новостей">
    {[1, 2, 3].map((n: number): ReactElement => <div key={n}><i /><i /><i /></div>)}
  </div>;
}

function FeedTabs({bot = false}: {bot?: boolean}): ReactElement {
  const navigate = useNavigate();
  const {pathname, search, state} = useLocation();
  const params = new URLSearchParams(search);
  const feed = params.get('feed') ?? 'all';
  const select = (key: string): void => {
    if (key === 'all') params.delete('feed');
    else params.set('feed', key);
    void navigate({pathname, search: params.toString()}, {replace: true, state});
  };
  const labels = {all: bot ? 'Все ленты' : 'Все', subscriptions: 'Подписки', portfolio: 'Портфель'};
  return <div className={styles.tabs} role="group" aria-label="Лента новостей">
    {Object.entries(labels).map(([key, title]): ReactElement =>
      <button type="button" key={key} aria-pressed={key === feed} onClick={(): void => select(key)}>{title}</button>)}
  </div>;
}

export function ConnectedFeedHeader(): ReactElement {
  const {search} = useLocation();
  const feed = new URLSearchParams(search).get('feed') ?? 'all';
  const title = feed === 'subscriptions' ? 'Подписки' : feed === 'portfolio' ? 'Из портфеля' : 'Новости';
  return <>
    <h1>{title}</h1>
    {feed !== 'subscriptions' && <p className={styles.muted}>
      {feed === 'portfolio' ? 'Публикации ботов, акции которых есть у тебя' : 'Обновления ботов и события экосистемы'}
    </p>}
    <FeedTabs />
  </>;
}

export function ConnectedFeed({items, system = false, botName, children}: {
  items: NewsArticle[]; system?: boolean; botName?: string; children?: ReactElement;
}): ReactElement {
  const navigate = useNavigate();
  const {pathname, search, state} = useLocation();
  const params = new URLSearchParams(search);
  const feed = params.get('feed') ?? 'all';
  const category = params.get('category') ?? '';
  const set = (key: string, value: string): void => {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    void navigate({pathname, search: next.toString()}, {replace: true, state});
  };
  const origin = new URLSearchParams({origin: pathname + search});
  const open = (path: string): void => {
    void navigate(path + '?' + origin, {state: {newsBack: true}});
  };
  const resetBot = (): void => {
    const previous = params.get('origin')?.split('?')[0];
    if (state?.newsBack && previous === '/news') void navigate(-1);
    else set('botId', '');
  };
  const allNews = (): void => {
    if (state?.newsBack && params.get('origin') === '/news') void navigate(-1);
    else void navigate('/news', {replace: true, state});
  };
  const filter = <label className={form.field}>Категория
    <select value={category} onChange={(event): void => set('category', event.target.value)}>
      <option value="">Все категории</option>
      {Object.entries(categories).map(([key, label]): ReactElement => <option key={key} value={key}>{label}</option>)}
      <option value="events">События</option>
    </select>
  </label>;
  return <section className={styles.page}>
    {botName && <>
      <h1>Новости {botName}</h1>
      <div className={styles.tabs} role="group" aria-label="Тип публикации">
        {Object.entries({'': 'Все', patchnote: 'Патчноуты', events: 'События'}).map(([key, label]): ReactElement =>
          <button type="button" key={key} aria-pressed={key === category} onClick={(): void => set('category', key)}>{label}</button>)}
      </div>
    </>}
    {!system && !botName && <button className={styles.navigation} type="button" onClick={(): void => open('/news/bots')}>
      <span>Все боты <Icon name="chevron-right" /></span>
    </button>}
    {!botName && filter}
    {items.map((item: NewsArticle): ReactElement => <PublicationCard key={item.publicationId} publication={item} />)}
    {!items.length && <EmptyState icon="briefcase" title="Здесь пока тихо"
      description={feed === 'subscriptions' && !botName ? 'Подпишись на ботов, чтобы видеть их обновления.' : 'Публикаций пока нет.'}>
      {!system && !botName && <Button onClick={(): void => {
        void navigate('/news/bots?find=1&' + origin, {state: {newsBack: true}});
      }}>Найти ботов</Button>}
      <Button onClick={allNews}>Все новости</Button>
    </EmptyState>}
    {children}
    {botName && <>
      <button className={styles.navigation} type="button" onClick={(): void => {
        // Changing a filter stays on the same history entry, even after several selections.
        void navigate('/news/bots?' + origin, {replace: true, state: {channelState: state}});
      }}>
        <span>Бот · {botName} <Icon name="chevron-right" /></span>
      </button>
      <Button variant="secondary" onClick={resetBot}>Сбросить выбор</Button>
      <FeedTabs bot />
      {filter}
    </>}
    {!system && feed === 'subscriptions' && <Button variant="secondary"
      onClick={(): void => open('/news/subscriptions')}>Мои подписки</Button>}
    {!system && <button className={styles.navigation} type="button" onClick={(): void => open('/news/system')}>
      <span>Новости BOTX <Icon name="chevron-right" /></span>
      <small>Официальные объявления команды</small>
    </button>}
    <Button variant="secondary" onClick={(): void => {void navigate(pathname + search, {replace: true, state});}}>Обновить</Button>
  </section>;
}

export function ConnectedSubscriptions({items}: {items: Subscription[]}): ReactElement {
  const navigate = useNavigate();
  const {pathname, search} = useLocation();
  const open = (id: string): void => {
    const previous = new URLSearchParams(search).get('origin') ?? '';
    const params = new URLSearchParams({feed: 'subscriptions', botId: id, origin: pathname + search});
    const category = new URLSearchParams(previous.split('?')[1]).get('category');
    if (category) params.set('category', category);
    void navigate('/news?' + params, {state: {newsBack: true}});
  };
  return <section className={styles.page}>
    <h1>Мои подписки</h1>
    {!items.length && <p>Подписок пока нет.</p>}
    {items.map((item: Subscription): ReactElement => <button key={item.botId} className={styles.botRow} type="button"
      onClick={(): void => open(item.botId)}>
      <span>{item.name}</span><small>@{item.username}</small>
    </button>)}
  </section>;
}
