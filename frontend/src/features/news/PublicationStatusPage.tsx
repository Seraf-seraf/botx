import type {PublicationRecord} from '../../shared/data/news-contracts';
import {ArticleByline, ArticleText} from './PublicationPage';
import type {ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import styles from './PublicationCreate.module.css';
import {publicationDate, publicationLabels} from './OwnerPublicationsPage';

export function PublicationStatusPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const {botId = '', publicationId = ''} = useParams(); const navigate = useNavigate();
  const base = `/owner/bots/${encodeURIComponent(botId)}/publications`;
  const item = snapshot.news.ownerPublications.find((entry) => entry.publicationId === publicationId && entry.botId === botId);
  const bot = snapshot.owner.bots.find((entry) => entry.botId === botId);
  const reviewing = item?.status === 'review' || item?.draftRevision?.status === 'review';
  if (item?.draftRevision?.status === 'review') {
    return <RevisionSubmitted base={base} publicationId={publicationId} title={item.draft.title} />;
  }
  return <section className={`${styles.page} ${reviewing ? styles.success : styles.neutral}`}><h1>{reviewing ? 'Публикация отправлена' : 'Публикация недоступна'}</h1><EmptyState icon={reviewing ? 'check' : 'help-circle'} title={reviewing ? 'На проверке' : 'Нет данных'} description={item?.draft.title ?? ''}><div className={styles.details}><strong>Публикация</strong><p><span>Бот</span><b>{bot?.name}</b></p><p><span>Автор</span><b>Алексей Морозов</b></p><p><span>Отправлена</span><b>{item && publicationDate(item.updatedAt)}</b></p><p><span>Статус</span><b>На проверке</b></p></div><p className={styles.muted}>Результат появится в списке твоих публикаций.</p><Button onClick={() => void navigate(base)}>К публикациям</Button></EmptyState></section>;
}

function RevisionSubmitted({base, publicationId, title, children}: {
  base: string; publicationId: string; title: string; children?: ReactElement;
}): ReactElement {
  const navigate = useNavigate();
  return <section className={`${styles.page} ${styles.success}`}>
    <h1>Изменения отправлены</h1>
    <EmptyState icon="check" title="На проверке" description={title}>
      <div className={styles.notice}>
        <strong>Публикация доступна</strong>
        <p>До проверки читатели видят прежний текст.</p>
      </div>
      <Button onClick={(): void => {void navigate(base);}}>К публикациям</Button>
      <Button variant="secondary" onClick={(): void => {
        void navigate('/news/posts/' + encodeURIComponent(publicationId), {state: {newsBack: true}});
      }}>Открыть текущую версию</Button>
    </EmptyState>
    {children}
  </section>;
}

export function ConnectedPublicationStatus({post}: {post: PublicationRecord}): ReactElement {
  const navigate = useNavigate();
  const base = '/owner/bots/' + post.botId + '/publications';
  const path = base + '/' + post.publicationId;
  const actions = <>
    <Button variant="secondary" onClick={(): void => {void navigate(path + '/history');}}>История изменений</Button>
    <Button variant="secondary" onClick={(): void => {void navigate(path, {replace: true});}}>Обновить</Button>
  </>;
  if (post.status === 'in_review' && post.activeRevision) {
    return <RevisionSubmitted base={base} publicationId={post.publicationId} title={post.draft.title}>
      {actions}
    </RevisionSubmitted>;
  }
  const edit = {draft: 'Редактировать', published: 'Новая редакция', changes_requested: 'Исправить',
    in_review: '', rejected: ''}[post.status];
  const decision = post.history?.items[0];
  return <section className={styles.page}>
    <ArticleByline post={post} />
    <h1>{post.draft.title || 'Без заголовка'}</h1>
    <div className={styles.notice}>
      <strong>{publicationLabels[post.status]}</strong>
      <p>Редакция {post.latestRevision} · {publicationDate(Date.parse(post.updatedAt))}</p>
      {decision?.reason && <><p>{decision.reason}</p><small>{decision.actorName}</small></>}
    </div>
    {post.activeRevision && post.activeRevision !== post.latestRevision &&
      <p>Читатели видят редакцию {post.activeRevision}. Изменения ещё не опубликованы.</p>}
    <ArticleText content={post.draft} />
    {edit && <Button onClick={(): void => {void navigate(path + '/edit');}}>{edit}</Button>}
    {post.status === 'draft' && <Button variant="secondary"
      onClick={(): void => {void navigate(path + '/preview');}}>Предпросмотр</Button>}
    {actions}
  </section>;
}
