import type {NewsArticle, PublicationRecord} from '../../shared/data/news-contracts';
import {reasonLengthError} from '../../shared/data/content-validation';
import {ArticleByline, ArticleText, OpenArticle} from '../news/PublicationPage';
import {DecisionForm} from '../news/PublicationDecisionPage';
import type {DecisionProps} from '../news/PublicationDecisionPage';
import {publicationLabels} from '../news/OwnerPublicationsPage';
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement, ReactNode} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {PublicationModerationDecision} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import type {OwnerPublication} from '../../shared/data/news-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import styles from './AdminPublicationModerationPage.module.css';

interface Props {snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void; view: 'queue' | 'detail' | 'botx'}
type Step = 'detail' | PublicationModerationDecision | 'success';
const category: Record<string, string> = {patchnote: 'Патчноут', announcement: 'Объявление', incident: 'Событие', maintenance: 'Обслуживание', integration: 'Интеграция', update: 'Обновление'};
const decisionHeading = {approve: 'Одобрить публикацию', return: 'Вернуть публикацию', reject: 'Отклонить публикацию'};
const date = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'});
function Pair({label, value}: {label: string; value: string}): ReactElement { return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>; }
function Row({title, meta, onClick}: {title: string; meta?: string; onClick: () => void}): ReactElement {
  return <button className={styles.row} type="button" onClick={onClick}><span>{title}<Icon name="chevron-right" /></span>{meta && <small>{meta}</small>}</button>;
}
function pending(item: OwnerPublication): boolean { return item.status === 'review' || item.status === 'published' && item.draftRevision?.status === 'review'; }

export function AdminPublicationModerationPage({snapshot, source, backRef, onPendingChange, view}: Props): ReactElement {
  const {publicationId = ''} = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [step, setStep] = useState<Step>('detail');
  const [decision, setDecision] = useState<PublicationModerationDecision>('approve');
  const [baseline, setBaseline] = useState<OwnerPublication>();
  const [reason, setReason] = useState('');
  const reasonError = reasonLengthError(reason);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [eventId, setEventId] = useState('');
  const waiting = useRef(false);
  const request = useRef<string | undefined>(undefined);
  const all = new URLSearchParams(location.search).get('view') === 'all';
  const item = snapshot.news.ownerPublications.find((entry) => entry.publicationId === publicationId);
  const publicItem = snapshot.news.publications.find((entry) => entry.publicationId === publicationId && entry.source === 'bot');
  const selected = baseline ?? item;
  const draft = selected?.draftRevision?.draft ?? selected?.draft;
  const bot = snapshot.owner.bots.find((entry) => entry.botId === selected?.botId);
  const botName = bot?.name ?? snapshot.news.bots.find((entry) => entry.id === publicItem?.botId)?.name ?? 'Бот';
  const canReview = Boolean(item && pending(item));
  const back = (): void => {
    if (waiting.current) return;
    if (view === 'detail' && step !== 'detail') { if (step === 'success') void navigate('/admin/publications'); else {setStep('detail'); setBaseline(undefined); setError('');} }
    else if (view === 'detail') void navigate(location.state?.fromAll ? '/admin/publications?view=all' : '/admin/publications', {state: {transition: 'back'}});
    else if (view === 'botx' || all) void navigate('/admin/publications', {state: {transition: 'back'}});
    else void navigate('/admin', {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const open = (id: string, fromAll = false): void => { void navigate(`/admin/publications/${encodeURIComponent(id)}`, {state: {fromAll}}); };
  const choose = (value: PublicationModerationDecision): void => { if (!item || !pending(item)) return; setBaseline(item); setDecision(value); setStep(value); setReason(''); setError(''); request.current = undefined; };
  const submit = async (): Promise<void> => {
    if (waiting.current || !baseline) return;
    if (!reason.trim()) {setError('Укажите причину решения.'); return;}
    waiting.current = true; setBusy(true); onPendingChange(true);
    request.current ??= crypto.randomUUID();
    const result = await source.moderatePublication(baseline.publicationId, `${baseline.publicationId}:${baseline.revision}`, decision, reason, baseline.revision, request.current);
    waiting.current = false; setBusy(false); onPendingChange(false);
    if (result.ok) {setEventId(result.auditEventId); setStep('success');}
    else {if (result.reason === 'conflict') request.current = undefined; setError(result.reason === 'conflict' ? 'Публикация изменилась. Вернитесь к карточке и проверьте актуальные данные.' : result.reason === 'denied' ? 'Недостаточно прав для решения.' : result.reason === 'invalid' ? 'Проверьте причину решения.' : 'Не удалось сохранить решение. Попробуйте снова.');}
  };
  if (!snapshot.admin.context.permissions.includes('listings')) return <section className={styles.page}><h1>Недостаточно прав</h1><p>Для модерации необходимо соответствующее полномочие.</p><Button onClick={() => void navigate('/admin')}>К администрированию</Button></section>;
  if (view === 'queue' && !all) return <section className={styles.page}><h1>Модерация публикаций</h1>{snapshot.news.ownerPublications.filter(pending).map((entry) => <Row key={entry.publicationId} title={(entry.draftRevision?.draft ?? entry.draft).title} meta={`${snapshot.owner.bots.find((b) => b.botId === entry.botId)?.name ?? 'Бот'} · ${category[(entry.draftRevision?.draft ?? entry.draft).category]} · На проверке`} onClick={() => open(entry.publicationId)} />)}<Row title="Все публикации ботов" onClick={() => void navigate('/admin/publications?view=all')} /><Row title="Новости BOTX" onClick={() => void navigate('/admin/publications/botx')} /></section>;
  if (view === 'botx' || view === 'queue') {
    const list = view === 'botx' ? snapshot.news.publications.filter((entry) => entry.source === 'system') : snapshot.news.publications.filter((entry) => entry.source === 'bot');
    return <section className={styles.page}><h1>{view === 'botx' ? 'Новости BOTX' : 'Публикации'}</h1><div className={styles.tabs}><button type="button" aria-pressed={view !== 'botx'} onClick={() => void navigate('/admin/publications?view=all')}>Боты</button><button type="button" aria-pressed={view === 'botx'} onClick={() => void navigate('/admin/publications/botx')}>BOTX</button></div>{list.map((entry) => <Row key={entry.publicationId} title={entry.title} meta={`${entry.source === 'system' ? 'Команда BOTX' : snapshot.news.bots.find((b) => b.id === entry.botId)?.name ?? 'Бот'} · ${entry.source === 'system' ? '' : 'Опубликовано · '}${date.format(entry.publishedAt).replace(' в ', ', ')}`} onClick={() => entry.source === 'system' ? void navigate(`/news/posts/${encodeURIComponent(entry.publicationId)}`, {state: {newsBack: true}}) : open(entry.publicationId, true)} />)}{view !== 'botx' && snapshot.news.ownerPublications.filter((entry) => !snapshot.news.publications.some((p) => p.publicationId === entry.publicationId)).map((entry) => <Row key={entry.publicationId} title={entry.draft.title} meta={`${snapshot.owner.bots.find((b) => b.botId === entry.botId)?.name ?? 'Бот'} · ${entry.status === 'review' ? 'На проверке' : entry.status === 'rejected' ? 'Отклонено' : entry.status === 'revision' ? 'На доработке' : 'Черновик'}`} onClick={() => open(entry.publicationId, true)} />)}</section>;
  }
  if (!selected && !publicItem) return <section className={styles.page}><h1>Публикация недоступна</h1><Button onClick={back}>К публикациям</Button></section>;
  const title = draft?.title ?? publicItem?.title ?? '';
  const version = draft?.version ?? publicItem?.version ?? '—';
  const details = <Card className={styles.card ?? ''}><strong>Публикация</strong><Pair label="Заголовок" value={title} /><Pair label="Бот" value={botName} /></Card>;
  const event = snapshot.admin.auditEvents.find((entry) => entry.id === eventId);
  if (step === 'success') return <section className={styles.page}><h1>{decision === 'approve' ? 'Публикация одобрена' : decision === 'return' ? 'Отправлено на доработку' : 'Публикация отклонена'}</h1><div className={styles.success}><span><Icon name="check" size={24} /></span><h2>{decision === 'approve' ? 'Опубликовано' : decision === 'return' ? 'Возвращено автору' : 'Решение сохранено'}</h2><p>{title}</p></div>{decision === 'reject' && <div className={styles.notice}><strong>Причина отказа</strong><p>{reason}</p></div>}<Card className={styles.card ?? ''}><strong>{decision === 'reject' ? 'Проверка' : 'Решение'}</strong><Pair label="Модератор" value={event?.actorName ?? '—'} /><Pair label="Время" value={event ? date.format(event.time).replace(' в ', ', ') : '—'} />{decision === 'approve' && <Pair label="Причина" value={reason} />}</Card>{decision === 'return' && <p className={styles.caption}>{reason}</p>}{decision === 'approve' && <Row title="Открыть публикацию" meta={`${botName} · ${category[draft?.category ?? '']} ${version}`} onClick={() => void navigate(`/news/posts/${encodeURIComponent(publicationId)}`)} />}<Button onClick={() => void navigate('/admin')}>К администрированию</Button></section>;
  if (step !== 'detail') return <section className={styles.page}><h1>{decisionHeading[step]}</h1>{details}<label className={styles.label}>Причина<textarea aria-invalid={Boolean(reasonError)} value={reason} disabled={busy} onChange={(e) => {setReason(e.target.value); setError('');}} /></label>{(reasonError || error) && <p role="alert" className={styles.error}>{reasonError || error}</p>}<Button busy={busy} disabled={Boolean(reasonError)} onClick={() => void submit()}>{step === 'approve' ? 'Подтвердить' : step === 'return' ? 'Подтвердить возврат' : 'Подтвердить отказ'}</Button></section>;
  const published = !canReview && publicItem;
  const revisions = snapshot.news.revisions.filter((entry) => entry.publicationId === publicationId);
  return <section className={styles.page}><h1>{title}</h1><Card className={styles.card ?? ''}><strong>Публикация</strong><Pair label="Бот" value={botName} /><Pair label="Автор" value={publicItem?.authorName ?? 'Алексей Морозов'} /><Pair label="Категория" value={category[draft?.category ?? publicItem?.category ?? ''] ?? '—'} /><Pair label="Версия бота" value={version} /><Pair label={published ? 'Статус' : 'Отправлена'} value={published ? 'Опубликовано' : selected ? date.format(selected.updatedAt).replace(' в ', ', ') : '—'} /><Pair label={published ? 'Дата' : 'Статус'} value={published ? date.format(publicItem.publishedAt).replace(' в ', ', ') : canReview ? 'На проверке' : selected?.status === 'rejected' ? 'Отклонено' : 'На доработке'} /></Card>{canReview ? <><p className={styles.body}>{draft?.body}</p><div className={styles.info}><strong>{selected?.publishedRevisionId ? 'Новая редакция' : 'Первая редакция'}</strong><p>{selected?.publishedRevisionId ? 'Прежняя версия остаётся доступной.' : 'Материал ещё не опубликован.'}</p></div><div className={styles.actions}><Button onClick={() => choose('approve')}>Одобрить</Button><Button variant="secondary" onClick={() => choose('return')}>Вернуть на доработку</Button><Button variant="secondary" onClick={() => choose('reject')}>Отклонить</Button></div></> : published ? <><p className={styles.caption}>{publicItem.botSummary ?? publicItem.summary}</p><Row title="История изменений" meta={`${revisions.length} редакции публикации`} onClick={() => void navigate(`/news/posts/${encodeURIComponent(publicationId)}/history?revision=${encodeURIComponent(publicItem.revisionId)}`, {state: {newsBack: true}})} /><Row title="Открыть в ленте" meta="Публичная запись" onClick={() => void navigate(`/news/posts/${encodeURIComponent(publicationId)}`, {state: {newsBack: true}})} /></> : <p className={styles.caption}>{selected?.decision?.reason}</p>}</section>;
}

const queue = '/admin/publications';

export function ConnectedPublicationQueue({all, children}: {all: boolean; children: ReactNode}): ReactElement {
  const navigate = useNavigate();
  const {pathname, search} = useLocation();
  const system = (): void => {void navigate(queue + '/botx', {state: {fromQueue: true}});};
  return <section className={styles.page}>
    <h1>{all ? 'Публикации' : 'Модерация публикаций'}</h1>
    {all && <div className={styles.tabs}>
      <button type="button" aria-pressed="true">Боты</button>
      <button type="button" aria-pressed="false" onClick={system}>BOTX</button>
    </div>}
    {children}
    {!all && <>
      <Row title="Все публикации ботов" onClick={(): void => {void navigate(queue + '?view=all');}} />
      <Row title="Новости BOTX" onClick={system} />
    </>}
    <Button variant="secondary" onClick={(): void => {
      void navigate(pathname + search, {replace: true});
    }}>Обновить</Button>
  </section>;
}

export function SubmittedPublications({items, all}: {items: PublicationRecord[]; all: boolean}): ReactElement {
  const navigate = useNavigate();
  if (!items.length) return <p>Публикаций на проверке нет.</p>;
  return <>{items.map((post: PublicationRecord): ReactElement =>
    <Row key={post.publicationId} title={(post.botName || 'Бот недоступен') + ' · ' + post.draft.title}
      meta={'На проверке · ' + post.authorName + ' · ' + date.format(new Date(post.updatedAt))}
      onClick={(): void => {void navigate(queue + '/' + post.publicationId, {state: {fromAll: all}});}} />)}</>;
}

export function PublishedBotRows({items}: {items: NewsArticle[]}): ReactElement {
  const navigate = useNavigate();
  if (!items.length) return <p>Опубликованных записей пока нет.</p>;
  return <>{items.map((post: NewsArticle): ReactElement =>
    <Row key={post.publicationId} title={post.content.title}
      meta={(post.botName || 'Бот недоступен') + ' · Опубликовано · ' + date.format(new Date(post.publishedAt))}
      onClick={(): void => {void navigate(queue + '/published/' + post.publicationId);}} />)}</>;
}

export function PublishedBotPost({post}: {post: NewsArticle}): ReactElement {
  const navigate = useNavigate();
  if (post.source !== 'bot') return <p role="alert">Публикация бота недоступна.</p>;
  return <article className={styles.page}>
    <h1>{post.content.title}</h1>
    <Card className={styles.card ?? ''}>
      <strong>Публикация</strong>
      <Pair label="Бот" value={post.botName || 'Бот недоступен'} />
      <Pair label="Автор" value={post.authorName} />
      <Pair label="Статус" value="Опубликовано" />
      <Pair label="Дата" value={date.format(new Date(post.publishedAt))} />
    </Card>
    <ArticleText content={post.content} />
    <Row title="История изменений" onClick={(): void => {
      void navigate('/news/posts/' + post.publicationId + '/history', {state: {newsBack: true}});
    }} />
    <OpenArticle id={post.publicationId} />
  </article>;
}

export function ApprovedPublication({post, moderator, at, reason}: {
  post: PublicationRecord; moderator: string; at: string; reason: string;
}): ReactElement {
  return <>
    <div className={styles.info}>
      <strong>Опубликовано</strong>
      <p>{post.botName} · {post.draft.title}</p>
    </div>
    <Card className={styles.card ?? ''}>
      <strong>Решение</strong>
      <Pair label="Модератор" value={moderator} />
      <Pair label="Время" value={date.format(new Date(at))} />
      <Pair label="Причина" value={reason} />
    </Card>
    <OpenArticle id={post.publicationId} label="Открыть публикацию" />
  </>;
}

export function ConnectedPublicationReview({post, ...props}: DecisionProps & {post: PublicationRecord}): ReactElement {
  const navigate = useNavigate();
  const {state} = useLocation();
  return <section className={styles.page}>
    <ArticleByline post={post} />
    <h1>{post.draft.title}</h1>
    <div className={styles.info}>
      <strong>{publicationLabels[post.status]}</strong>
      <p>Редакция {post.latestRevision} · {date.format(new Date(post.updatedAt))}</p>
      {post.activeRevision && <p>Опубликована редакция {post.activeRevision}</p>}
    </div>
    <ArticleText content={post.draft} />
    <Row title="История модерации" onClick={(): void => {
      void navigate('/admin/publications/' + post.publicationId + '/history', {state});
    }} />
    {post.activeRevision && <OpenArticle id={post.publicationId} />}
    {post.status === 'in_review' && <DecisionForm {...props} labels={decisionHeading} />}
  </section>;
}
