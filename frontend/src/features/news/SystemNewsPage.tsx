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
