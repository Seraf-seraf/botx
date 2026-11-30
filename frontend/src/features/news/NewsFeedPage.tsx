import {useState} from 'react';
import type {ReactElement} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, Symbol} from '../../shared/data/contracts';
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
  const selected = (params.get('bots')?.split(',') ?? []).filter((id): id is Symbol => snapshot.news.bots.some((item) => item.id === id));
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
    </> : snapshot.news.status === 'loading' ? <div className={styles.skeletons} role="status" aria-label="Загрузка новостей">{[1, 2, 3].map((n) => <div key={n}><i /><i /><i /></div>)}</div> : snapshot.news.status === 'error' ?
      <div className={styles.feedback}><EmptyState icon="x" tone="negative" title="Не удалось загрузить новости" description="Проверь соединение и попробуй ещё раз. Выбранные фильтры сохранены."><Button onClick={() => void source.reloadNews()}>Повторить</Button></EmptyState></div> : <>
        {!bot && tab === 'all' && <button type="button" className={styles.navigation} onClick={() => setSheet(true)}><span>Все боты <Icon name="chevron-right" /></span><small>{selected.length ? selected.map((id) => snapshot.news.bots.find((item) => item.id === id)?.name).join(', ') : 'Выбрать ботов'}</small></button>}
        {items.length ? items.map((item) => <PublicationCard key={item.publicationId} publication={item} bot={snapshot.news.bots.find((entry) => entry.id === item.botId)} summary={bot ? item.botSummary : tab === 'portfolio' ? item.portfolioSummary : undefined} />) : <div className={`${styles.feedback} ${styles.emptyFeedback}`}><EmptyState icon="briefcase" title="Здесь пока тихо" description={tab === 'following' ? 'Подпишись на ботов, чтобы видеть их обновления в этой ленте.' : 'Здесь пока нет публикаций.'}><div className={styles.actions}><Button onClick={() => setSheet(true)}>Найти ботов</Button><Button variant="secondary" onClick={() => update('tab', 'all')}>Все новости</Button></div></EmptyState></div>}
        {!bot && tab === 'following' && items.length > 0 && <button type="button" className={styles.navigation} onClick={() => setSheet(true)}><span>Мои подписки <Icon name="chevron-right" /></span><small>{snapshot.news.bots.filter((item) => snapshot.news.subscribedBotIds.includes(item.id)).map((item) => item.name).join(', ')}</small></button>}
        {bot && category === 'all' && <><button type="button" className={styles.navigation} onClick={() => void navigate(`/asset/${bot.id}`, {state: {from: 'news'}})}><span>Страница {bot.name} <Icon name="chevron-right" /></span><small>Цена, информация и публикации</small></button><Button busy={pending} onClick={() => void subscribe(!snapshot.news.subscribedBotIds.includes(bot.id))}>{snapshot.news.subscribedBotIds.includes(bot.id) ? 'Отписаться' : 'Подписаться'}</Button></>}
        {!bot && tab === 'all' && <button type="button" className={styles.navigation} onClick={() => void navigate(`/news/system?${new URLSearchParams({origin: `${location.pathname}${location.search}`})}`, {state: {newsBack: true}})}><span>Новости BOTX <Icon name="chevron-right" /></span><small>Обновления биржи и важные объявления</small></button>}
      </>}
    {error && <p role="alert">Не удалось сохранить подписку. Попробуй ещё раз.</p>}
    {sheet && <BotFilterSheet bots={snapshot.news.bots} selected={selected} onClose={() => setSheet(false)} onReset={() => { setSheet(false); const next = new URLSearchParams(location.search); next.delete('bots'); next.set('tab', 'all'); void navigate(`/news?${next}`); }} onApply={(ids) => {setSheet(false); if (ids.length === 1) { const back = new URLSearchParams(location.search); back.set('bots', ids[0]!); void navigate(`/news/bots/${ids[0]}?${new URLSearchParams({from: `?${back}`})}`); } else update('bots', ids.join(','));}} />}
  </div>;
}
