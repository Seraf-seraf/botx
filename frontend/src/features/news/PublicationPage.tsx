import type {NewsArticle, NewsChannel, PublicationDraft} from '../../shared/data/news-contracts';
import type {NewsAction} from '../../shared/data/news-client';
import {categories as labels} from './PublicationEditorPage';
import {useState} from 'react';
import type {ReactElement} from 'react';
import {Link, useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {readPublication} from '../../shared/data/demo-news';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import {Icon} from '../../shared/ui/Icon';
import styles from './NewsReading.module.css';

const categories = {update: 'Обновление', patchnote: 'Патчноут', integration: 'Интеграция', maintenance: 'Технические работы', incident: 'Инцидент', announcement: 'Анонс'};
const dateTime = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'});
const time = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'});

export function PublicationPage({snapshot, source}: {snapshot: AppSnapshot; source: AppDataSource}): ReactElement {
  const {publicationId = ''} = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  const publication = snapshot.news.publications.find((item) => item.publicationId === publicationId);
  const revisionId = params.get('revision') ?? publication?.revisionId ?? '';
  const result = readPublication(snapshot.news, publicationId, revisionId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const origin = params.get('origin');
  const back = origin && /^\/news(?:[/?]|$)/.test(origin) ? origin : '/news';
  if (result.status === 'loading') return <div role="status">Загружаем публикацию…</div>;
  if (result.status === 'error') return <EmptyState icon="x" title="Не удалось загрузить публикацию" description="Попробуй ещё раз." tone="negative"><Button onClick={() => void source.reloadNews()}>Повторить</Button></EmptyState>;
  if (result.status === 'unavailable') return <div className={styles.unavailable}><h1>Публикация недоступна</h1><EmptyState icon="briefcase" title="Материал недоступен" description="Автор или модератор снял его с публикации."><Button onClick={() => void navigate(back)}>К новостям</Button></EmptyState></div>;
  const {revision, history} = result;
  const post = result.publication;
  const bot = snapshot.news.bots.find((item) => item.id === post.botId);
  const showAuthor = post.source === 'system' || !bot || post.authorName !== bot.name;
  const subscribed = bot ? snapshot.news.subscribedBotIds.includes(bot.id) : false;
  async function toggle(): Promise<void> {
    if (!bot || pending) return;
    setPending(true); setError(false);
    try {
      const response = await source.setNewsSubscription(bot.id, !subscribed, crypto.randomUUID());
      if (!response.ok) setError(true);
      else if (!subscribed) {
        const readingParams = new URLSearchParams(location.search);
        readingParams.set('revision', revisionId);
        const destination = new URLSearchParams({subscribed: '1', origin: `${location.pathname}?${readingParams}`});
        void navigate(`/news/bots/${bot.id}?${destination}`);
      }
    }
    catch { setError(true); } finally { setPending(false); }
  }
  return <div className={styles.page}>
    <h1>{post.title}</h1>
    {post.publicationId === 'botx-history' ? <p className={styles.meta}>{post.authorName} · {dateTime.format(post.publishedAt).replace(' г.', '').replace(' в ', ', ')}</p> : <>
      <p className={styles.meta}>{[bot?.name ?? (post.source === 'system' ? 'BOTX' : ''), bot?.username ? '@' + bot.username : '', categories[post.category], post.version ? `Версия ${post.version}` : ''].filter(Boolean).join(' · ')}</p>
      <div className={styles.muted}>{(post.category === 'patchnote' || post.source === 'system') && showAuthor ? <p>{post.authorName}</p> : null}<p>{post.category !== 'patchnote' && post.source !== 'system' && showAuthor ? `${post.authorName} · ` : ''}{dateTime.format(post.publishedAt).replace(' г.', '').replace(' в ', ', ')}{post.updatedAt > post.publishedAt ? ` · Обновлено ${post.source === 'system' ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(post.updatedAt).replace(' в ', ', ') : `в ${time.format(post.updatedAt)}`}` : ''}</p></div>
    </>}
    {revision.notice && <div className={`${styles.notice} ${post.category === 'maintenance' && post.source === 'bot' ? styles.info : ''}`}><strong>{revision.notice}</strong>{revision.paragraphs[0] && <p>{revision.paragraphs[0]}</p>}</div>}
    <div className={styles.article}>{(revision.notice ? revision.paragraphs.slice(1) : revision.paragraphs).map((paragraph, index) => <div key={paragraph}><p>{paragraph}</p>{index === 0 && revision.heading && <><p>{revision.heading}</p><ul>{revision.bullets?.map((bullet) => <li key={bullet}>{bullet}</li>)}</ul></>}</div>)}</div>
    {history.length > 1 && <button type="button" className={styles.row} onClick={() => void navigate(`${location.pathname}/history?${new URLSearchParams({revision: revisionId, origin: back})}`, {state: {newsBack: true}})}><span>История изменений <Icon name="chevron-right" /></span><small>{history.length} версии публикации</small></button>}
    {bot && post.category === 'patchnote' && <><button type="button" className={styles.row} onClick={() => void navigate(`/asset/${bot.id}`, {state: {from: 'news'}})}><span>{bot.name} <Icon name="chevron-right" /></span></button><Button variant={subscribed ? 'secondary' : 'primary'} busy={pending} onClick={() => void toggle()}>{subscribed ? `Отписаться от ${bot.name}` : `Подписаться на ${bot.name}`}</Button></>}
    {post.publicationId === 'botx-history' && <button type="button" className={styles.row} disabled><span>Открыть историю <Icon name="chevron-right" /></span></button>}
    {error && <p role="alert">Не удалось сохранить подписку. Попробуй ещё раз.</p>}
  </div>;
}

export function ArticleText({content}: {content: PublicationDraft}): ReactElement {
  const {link} = content;
  const href = link?.toLowerCase().startsWith('t.me/') ? 'https://' + link : link;
  return <div className={styles.article}>
    <p className={styles.meta}>{labels[content.category]}{content.version && ' · Версия ' + content.version}</p>
    <p style={{whiteSpace: 'pre-wrap'}}>{content.body}</p>
    {content.details && <p style={{whiteSpace: 'pre-wrap'}}>{content.details}</p>}
    {href && /^https?:\/\//i.test(href) && <a href={href} target="_blank" rel="noopener noreferrer">{link}</a>}
  </div>;
}

export function ArticleByline({post}: {post: Pick<NewsArticle, 'source' | 'botName' | 'username' | 'authorName'>}): ReactElement {
  if (post.source === 'system') return <strong>Команда BOTX</strong>;
  return <div className={styles.page}>
    <strong>{post.botName || 'Бот недоступен'}</strong>
    {post.username && <p className={styles.meta}>@{post.username}</p>}
    {post.botName !== post.authorName && <p className={styles.muted}>{post.authorName}</p>}
  </div>;
}

export function ChannelActions({channel, action}: {
  channel: NewsChannel; action: NewsAction;
}): ReactElement {
  const [following, setFollowing] = useState(channel.subscribed);
  const {botId, name, marketId} = channel;
  const navigate = useNavigate();
  const {pathname, search, state} = useLocation();
  const toggle = (): void => {
    action.run(() => action.client.subscribe(botId, !following), (result): void => {
      setFollowing(result.subscribed === true);
      if (pathname === '/news' && new URLSearchParams(search).get('feed') === 'subscriptions') {
        void navigate(pathname + search, {replace: true, state});
      }
    });
  };
  return <>
    {marketId && <Link className={styles.row} to={'/asset/' + marketId} state={{fromPricing: true}}>
      <span>Страница {name} <Icon name="chevron-right" /></span>
    </Link>}
    {following && <>
      {!channel.subscribed && <div role="status" className={styles.notice}>
        <strong>Ты подписан</strong><p>Новые публикации {name} появятся в твоей ленте.</p>
      </div>}
      <Button disabled={action.busy} onClick={(): void => {
        void navigate('/news?feed=subscriptions', {state: {newsBack: true}});
      }}>К подпискам</Button>
    </>}
    <Button variant={following ? 'secondary' : 'primary'} busy={action.busy} onClick={toggle}>
      {following ? 'Отписаться от ' : 'Подписаться на '}{name}
    </Button>
  </>;
}

export function OpenArticle({id, label = 'Открыть в ленте'}: {id: string; label?: string}): ReactElement {
  const navigate = useNavigate();
  return <Button variant="secondary" onClick={(): void => {
    void navigate('/news/posts/' + encodeURIComponent(id), {state: {newsBack: true}});
  }}>{label}</Button>;
}

export function ConnectedArticle({post}: {post: NewsArticle}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const origin = location.pathname + location.search;
  const {botId} = post;
  return <article className={styles.page}>
    <ArticleByline post={post} />
    <h1>{post.content.title}</h1>
    <p className={styles.muted}>{dateTime.format(new Date(post.publishedAt))}</p>
    <ArticleText content={post.content} />
    {post.source === 'bot' && !post.symbol && !new URLSearchParams(location.search).has('origin') &&
      <Button onClick={(): void => {void navigate('/news', {state: {newsBack: true}});}}>К новостям</Button>}
    <button className={styles.row} type="button" onClick={(): void => {
      void navigate(location.pathname + '/history' + location.search, {state: {newsBack: true}});
    }}><span>История изменений <Icon name="chevron-right" /></span></button>
    {post.source === 'bot' && botId && <Button variant="secondary"
      onClick={(): void => {void navigate('/news?' + new URLSearchParams({botId, origin}), {state: {newsBack: true}});}}>Все новости бота</Button>}
  </article>;
}
