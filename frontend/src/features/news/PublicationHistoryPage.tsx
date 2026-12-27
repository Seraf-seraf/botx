import type {NewsArticle, PublicationEvent} from '../../shared/data/news-contracts';
import {ArticleByline, ArticleText} from './PublicationPage';
import type {ReactElement} from 'react';
import {useLocation, useParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {readPublication} from '../../shared/data/demo-news';
import {Card} from '../../shared/ui/Card';
import styles from './NewsReading.module.css';

const date = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'});
export function PublicationHistoryPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const {publicationId = ''} = useParams();
  const location = useLocation();
  const revisionId = new URLSearchParams(location.search).get('revision') ?? '';
  const result = readPublication(snapshot.news, publicationId, revisionId);
  if (result.status !== 'ready') return <p>{result.status === 'loading' ? 'Загружаем историю…' : result.status === 'error' ? 'Не удалось загрузить историю' : 'Материал недоступен'}</p>;
  return <div className={styles.page}><h1>История изменений</h1>{result.history.map((item) => <div className={styles.page} key={item.revisionId}><Card className={styles.details ?? ''}><strong>{date.format(item.createdAt).replace(' в ', ', ')}</strong><div><span>Автор</span><strong>{item.authorName}</strong></div><div><span>Версия</span><strong>{item.version}</strong></div></Card><p className={styles.muted}>{item.changeSummary}</p></div>)}</div>;
}

const eventLabels = {publication_create: 'Создан черновик', publication_save: 'Сохранена редакция',
  publication_submit: 'Отправлено на проверку', publication_return: 'Возвращено на доработку',
  publication_reject: 'Отклонено', publication_approve: 'Опубликовано'};

export function ConnectedPublicationHistory({items}: {items: (NewsArticle | PublicationEvent)[]}): ReactElement {
  return <section className={styles.page}>
    <h1>История изменений</h1>
    {!items.length && <p>Изменений пока нет.</p>}
    {items.map((item: NewsArticle | PublicationEvent): ReactElement =>
      <Card key={'id' in item ? item.id : item.revision} className={styles.details ?? ''}>
        {'kind' in item ? <>
          <strong>{eventLabels[item.kind]} · Редакция {item.contentRevision}</strong>
          <p>{item.actorName} · №{item.actorId}</p>
          <p>{date.format(new Date(item.createdAt))}</p>
          {item.reason && <p>{item.reason}</p>}
        </> : <>
          <ArticleByline post={item} />
          <p>Редакция {item.revision} · {date.format(new Date(item.publishedAt))}</p>
        </>}
        <h2>{item.content.title}</h2><ArticleText content={item.content} />
      </Card>)}
  </section>;
}
