import {useNavigate} from 'react-router-dom';
import {Icon} from '../../shared/ui/Icon';
import {publicationDate} from './OwnerPublicationsPage';
import {ArticleText} from './PublicationPage';
import admin from '../admin/AdminPublicationModerationPage.module.css';
import type {NewsArticle} from '../../shared/data/news-contracts';
import {ConnectedFeed} from './NewsFeedPage';
import type {ReactElement} from 'react';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import feedStyles from './NewsFeed.module.css';
import {PublicationCard} from './PublicationCard';
import styles from './NewsReading.module.css';

export function SystemNewsPage({snapshot, source}: {snapshot: AppSnapshot; source: AppDataSource}): ReactElement {
  return <div className={styles.page}><h1>Новости BOTX</h1><p className={styles.muted}>Официальные обновления биржи</p>{snapshot.news.status === 'loading' ? <div className={feedStyles.skeletons} role="status" aria-label="Загрузка новостей">{[1, 2, 3].map((item) => <div key={item}><i /><i /><i /></div>)}</div> : snapshot.news.status === 'error' ? <div className={feedStyles.feedback}><EmptyState icon="x" tone="negative" title="Не удалось загрузить новости" description="Проверь соединение и попробуй ещё раз."><Button onClick={() => void source.reloadNews()}>Повторить</Button></EmptyState></div> : snapshot.news.publications.filter((item) => item.source === 'system' && item.status === 'published').map((item) => <PublicationCard key={item.publicationId} publication={item} />)}</div>;
}

export function ConnectedSystemNews({items}: {items: NewsArticle[]}): ReactElement {
  return <section className={styles.page}>
    <h1>Новости BOTX</h1>
    <p className={styles.muted}>Официальные обновления биржи</p>
    <ConnectedFeed items={items} system />
  </section>;
}

export function EditorialSystemNews({items, published}: {items: NewsArticle[]; published: boolean}): ReactElement {
  const navigate = useNavigate();
  const open = (id: string): void => {void navigate('/admin/publications/botx/' + id);};
  return <section className={admin.page}>
    <h1>Новости BOTX</h1>
    {published ? <div className={styles.notice}>
      <strong>Новость опубликована</strong><p>Читатели видят её в ленте BOTX.</p>
    </div> : <div className={admin.tabs}>
      <button type="button" aria-pressed="false" onClick={(): void => {void navigate('/admin/publications?view=all');}}>Боты</button>
      <button type="button" aria-pressed="true">BOTX</button>
    </div>}
    {!items.length && <p>Системных новостей пока нет.</p>}
    {items.map((item: NewsArticle): ReactElement =>
      <button type="button" className={admin.row} key={item.publicationId} onClick={(): void => open(item.publicationId)}>
        <span>{item.content.title}<Icon name="chevron-right" /></span>
        <small>Команда BOTX · {publicationDate(Date.parse(item.publishedAt))}</small>
      </button>)}
    <Button onClick={(): void => open('new')}>Написать новость</Button>
    {published && <Button variant="secondary" onClick={(): void => {void navigate('/admin/publications');}}>К новостям</Button>}
  </section>;
}

export function PublishedSystemNews({post}: {post: NewsArticle}): ReactElement {
  if (post.source !== 'system') return <p role="alert">Системная новость недоступна.</p>;
  return <article className={styles.page}>
    <h1>{post.content.title}</h1>
    <p className={styles.muted}><span>Команда BOTX</span> · {publicationDate(Date.parse(post.publishedAt))}</p>
    <ArticleText content={post.content} />
  </article>;
}
