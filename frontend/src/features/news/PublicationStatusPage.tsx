import type {ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import styles from './PublicationCreate.module.css';
import {publicationDate} from './OwnerPublicationsPage';

export function PublicationStatusPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const {botId = '', publicationId = ''} = useParams(); const navigate = useNavigate();
  const base = `/owner/bots/${encodeURIComponent(botId)}/publications`;
  const item = snapshot.news.ownerPublications.find((entry) => entry.publicationId === publicationId && entry.botId === botId);
  const bot = snapshot.owner.bots.find((entry) => entry.botId === botId);
  const reviewing = item?.status === 'review' || item?.draftRevision?.status === 'review';
  if (item?.draftRevision?.status === 'review') return <section className={`${styles.page} ${styles.success}`}><h1>Изменения отправлены</h1><EmptyState icon="check" title="На проверке" description={item.draft.title}><div className={styles.notice}><strong>Публикация доступна</strong><p>До проверки читатели видят прежний текст.</p></div><Button onClick={() => void navigate(base)}>К публикациям</Button><Button variant="secondary" onClick={() => void navigate(`/news/posts/${encodeURIComponent(publicationId)}`, {state: {newsBack: true}})}>Открыть текущую версию</Button></EmptyState></section>;
  return <section className={`${styles.page} ${reviewing ? styles.success : styles.neutral}`}><h1>{reviewing ? 'Публикация отправлена' : 'Публикация недоступна'}</h1><EmptyState icon={reviewing ? 'check' : 'help-circle'} title={reviewing ? 'На проверке' : 'Нет данных'} description={item?.draft.title ?? ''}><div className={styles.details}><strong>Публикация</strong><p><span>Бот</span><b>{bot?.name}</b></p><p><span>Автор</span><b>Алексей Морозов</b></p><p><span>Отправлена</span><b>{item && publicationDate(item.updatedAt)}</b></p><p><span>Статус</span><b>На проверке</b></p></div><p className={styles.muted}>Результат появится в списке твоих публикаций.</p><Button onClick={() => void navigate(base)}>К публикациям</Button></EmptyState></section>;
}
