import {useState} from 'react';
import {reasonLengthError} from '../../shared/data/content-validation';
import type {EditorialDecision, PublicationModerationDecision} from '../../shared/data/admin-contracts';
import type {ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import {PublicationCard} from './PublicationCard';
import {EmptyState} from '../../shared/ui/EmptyState';
import {categories} from './PublicationEditorPage';
import {publicationDate} from './OwnerPublicationsPage';
import styles from './PublicationCreate.module.css';

export function PublicationDecisionPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const {botId = '', publicationId = ''} = useParams(); const navigate = useNavigate();
  const base = `/owner/bots/${encodeURIComponent(botId)}/publications`;
  const item = snapshot.news.ownerPublications.find((entry) => entry.publicationId === publicationId && entry.botId === botId);
  const bot = snapshot.owner.bots.find((entry) => entry.botId === botId);
  const publicItem = snapshot.news.publications.find((entry) => entry.publicationId === publicationId && entry.status === 'published');
  const previousPublic = Boolean(item?.publishedRevisionId && publicItem?.revisionId === item.publishedRevisionId);
  const previousNotice = previousPublic ? <div className={`${styles.notice} ${styles.publishedNotice}`}><strong>Прежняя публикация доступна</strong><button type="button" className={styles.row} onClick={() => void navigate(`/news/posts/${encodeURIComponent(publicationId)}`, {state: {newsBack: true}})}><span>Открыть публикацию <Icon name="chevron-right" /></span></button></div> : null;
  if (!item || !bot) return <section className={styles.page}><h1>Публикация недоступна</h1><Button onClick={() => void navigate(base)}>К публикациям</Button></section>;
  if (item.status === 'published' && publicItem) return <section className={styles.page}><h1>Публикация доступна</h1>{item.decision?.reason && <p className={`${styles.notice} ${styles.publishedNotice}`}>{item.decision.reason}</p>}<PublicationCard publication={publicItem} bot={snapshot.news.bots.find((entry) => entry.id === publicItem.botId)} summary={publicItem.botSummary} /><button type="button" className={styles.row} onClick={() => void navigate(`/news/posts/${encodeURIComponent(publicationId)}/history?revision=${encodeURIComponent(publicItem.revisionId)}`, {state: {newsBack: true}})}><span>История изменений <Icon name="chevron-right" /></span><small>{snapshot.news.revisions.filter((revision) => revision.publicationId === publicationId).length} версии</small></button><Button onClick={() => void navigate(`${base}/${encodeURIComponent(publicationId)}/revision`)}>Редактировать</Button></section>;
  if (item.status === 'rejected') return <section className={styles.page}><h1>{previousPublic ? 'Редакция отклонена' : 'Публикация отклонена'}</h1><EmptyState icon="x" tone="negative" description={item.decision?.reason ?? ''}><div className={styles.details}><strong>Решение</strong><p><span>Модератор</span><b>{item.decision?.moderator}</b></p><p><span>Дата</span><b>{item.decision && publicationDate(item.decision.decidedAt)}</b></p></div>{previousNotice}<Button onClick={() => void navigate(base)}>К публикациям</Button></EmptyState></section>;
  return <section className={styles.page}><h1>Нужны изменения</h1><div className={`${styles.notice} ${styles.warningNotice}`}><strong>Уточни время работ</strong><p>{item.decision?.reason}</p></div>{previousNotice}<div className={styles.details}><strong>{item.draft.title}</strong><p><span>Бот</span><b>{bot.name}</b></p><p><span>Категория</span><b>{categories[item.draft.category]}</b></p><p><span>Модератор</span><b>{item.decision?.moderator}</b></p><p><span>Проверено</span><b>{item.decision && publicationDate(item.decision.decidedAt)}</b></p></div><Button onClick={() => void navigate(`${base}/${encodeURIComponent(publicationId)}/edit`)}>Исправить публикацию</Button></section>;
}

export interface DecisionProps {
  busy: boolean;
  onDecision: (decision: EditorialDecision) => void;
}

export function DecisionForm({busy, onDecision, labels}: DecisionProps & {
  labels: Record<PublicationModerationDecision, string>;
}): ReactElement {
  const [decision, choose] = useState<PublicationModerationDecision>();
  const [reason, setReason] = useState('');
  if (!decision) return <div className={styles.actions}>
    <Button disabled={busy} onClick={(): void => choose('approve')}>Одобрить</Button>
    <Button variant="secondary" disabled={busy} onClick={(): void => choose('return')}>Вернуть на доработку</Button>
    <Button variant="secondary" disabled={busy} onClick={(): void => choose('reject')}>Отклонить</Button>
  </div>;
  const reasonError = reasonLengthError(reason);
  const submit = (): void => onDecision({decision, reason: reason.trim()});
  return <div className={styles.actions}>
    <label className={styles.field}>Причина
      <textarea disabled={busy} required aria-invalid={Boolean(reasonError)} value={reason} onChange={(event): void => setReason(event.target.value)} />
    </label>
    {reasonError && <p role="alert" className={styles.error}>{reasonError}</p>}
    <Button busy={busy} disabled={!reason.trim() || Boolean(reasonError)} onClick={submit}>{labels[decision]}</Button>
    <Button variant="secondary" disabled={busy} onClick={(): void => {
      setReason('');
      choose(undefined);
    }}>Отмена</Button>
  </div>;
}
