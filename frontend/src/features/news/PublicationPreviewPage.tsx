import type {NewsAction} from '../../shared/data/news-client';
import type {PublicationRecord} from '../../shared/data/news-contracts';
import {ArticleByline, ArticleText} from './PublicationPage';
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useBlocker, useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import type {OwnerPublication, PublicationDraft} from '../../shared/data/news-contracts';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {EmptyState} from '../../shared/ui/EmptyState';
import {Icon} from '../../shared/ui/Icon';
import {categories, canSubmit} from './PublicationEditorPage';
import {publicationDate} from './OwnerPublicationsPage';
import styles from './PublicationCreate.module.css';

const SUBMISSION_DISPLAY_MS = 300;

export function PublicationPreviewPage({snapshot, source, backRef, onHeaderChange, onDraftCacheChange}: {onDraftCacheChange: (key: string, draft?: PublicationDraft) => void; snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
  const {botId = '', publicationId = ''} = useParams(); const navigate = useNavigate(); const location = useLocation();
  const base = `/owner/bots/${encodeURIComponent(botId)}/publications`;
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const initial = snapshot.news.ownerPublications.find((item) => item.publicationId === publicationId && item.botId === botId);
  const revisionMode = initial?.status === 'published';
  const initialDraft = initial?.draftRevision?.draft ?? initial?.draft;
  const draft = (location.state as {draft?: PublicationDraft} | null)?.draft ?? initialDraft;
  const [saved, setSaved] = useState<OwnerPublication | undefined>(initial);
  const [textSaved, setTextSaved] = useState(Boolean(initial && JSON.stringify(initialDraft) === JSON.stringify(draft)));
  const [view, setView] = useState<'preview' | 'error' | 'denied' | 'done'>('preview'); const [busy, setBusy] = useState(false);
  useScreenBackDisabled(busy);
  const pending = useRef(false);
  const blocker = useBlocker(() => pending.current);
  useEffect(() => { if (blocker.state === 'blocked') blocker.reset(); }, [blocker]);
  const saveId = useRef(crypto.randomUUID()); const submitId = useRef(crypto.randomUUID());
  const edit = (): void => { const id = saved?.publicationId ?? (publicationId === 'new' ? undefined : publicationId); void navigate(id ? `${base}/${encodeURIComponent(id)}/${revisionMode ? 'revision' : 'edit'}` : `${base}/new`, {state: {draft, transition: 'back'}}); };
  const back = (): void => { if (pending.current) return; if (view === 'done' || !draft || !bot) void navigate(base, {state: {transition: 'back'}}); else edit(); };
  useEffect(() => { onHeaderChange(view === 'preview' && !busy ? 'Публикации' : 'BOTX'); }, [view, busy, onHeaderChange]);
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const submit = async (): Promise<void> => {
    if (!draft || pending.current) return; pending.current = true; setBusy(true);
    try {
      await new Promise<void>((resolve) => window.setTimeout(resolve, SUBMISSION_DISPLAY_MS));
      let item = saved;
      if (!item || (item.status === 'published' ? !item.draftRevision || JSON.stringify(item.draftRevision.draft) !== JSON.stringify(draft) : JSON.stringify(item.draft) !== JSON.stringify(draft))) {
        const result = await source.savePublicationDraft(botId, item?.publicationId ?? null, draft, saveId.current);
        if (!result.ok) { setView(result.reason === 'denied' ? 'denied' : 'error'); return; }
        item = result.publication; setSaved(item); setTextSaved(true); onDraftCacheChange(`${botId}:${item.publicationId}`, draft);
      }
      const result = await source.submitPublication(item.publicationId, item.revision, submitId.current);
      if (result.ok) { setSaved(result.publication); onDraftCacheChange(`${botId}:${publicationId}`); onDraftCacheChange(`${botId}:${item.publicationId}`); setView('done'); }
      else setView(result.reason === 'denied' ? 'denied' : 'error');
    } catch { setView('error'); } finally { pending.current = false; setBusy(false); }
  };
  if (!draft || !bot) return <section className={styles.page}><h1>Публикация недоступна</h1><Button onClick={() => void navigate(base)}>К публикациям</Button></section>;
  if (busy) return <section className={styles.page}><h1>Отправляем публикацию</h1><EmptyState icon="history" title="Отправляем…" description="Сохраняем текст и передаём публикацию на проверку."><Button busy>Отправляем…</Button></EmptyState></section>;
  if (view === 'done') return <section className={`${styles.page} ${styles.success}`}><h1>{revisionMode ? 'Изменения отправлены' : 'Публикация отправлена'}</h1><EmptyState icon="check" title="На проверке" description={draft.title}>{revisionMode ? <div className={styles.notice}><strong>Публикация доступна</strong><p>До проверки читатели видят прежний текст.</p></div> : <div className={styles.details}><strong>Публикация</strong><p><span>Бот</span><b>{bot.name}</b></p><p><span>Категория</span><b>{categories[draft.category]}</b></p><p><span>Автор</span><b>Алексей Морозов</b></p><p><span>Отправлена</span><b>{saved && publicationDate(saved.updatedAt)}</b></p></div>}<Button onClick={() => void navigate(base)}>К публикациям</Button>{revisionMode && <Button variant="secondary" onClick={() => void navigate(`/news/posts/${encodeURIComponent(saved!.publicationId)}`, {state: {newsBack: true}})}>Открыть текущую версию</Button>}</EmptyState></section>;
  if (view === 'denied') return <section className={`${styles.page} ${styles.neutral}`}><h1>Доступ изменился</h1><EmptyState icon="help-circle" title="Нет права публикации" description={`Твои полномочия для ${bot.name} изменились. Отправка недоступна.`}><div className={styles.notice}><strong>{textSaved ? 'Черновик сохранён' : 'Текст остался в редакторе'}</strong><p>Текст останется доступным при возвращении к редактору.</p></div><Button onClick={() => void navigate('/owner/bots')}>К своим ботам</Button></EmptyState></section>;
  if (view === 'error') return <section className={styles.page}><h1>Не удалось отправить</h1><EmptyState icon="x" tone="negative" title={textSaved ? 'Текст сохранён' : 'Текст не сохранён'} description={textSaved ? 'Соединение прервалось. Попробуй отправить публикацию ещё раз.' : 'Текст остался в редакторе. Попробуй сохранить и отправить его снова.'}><button type="button" className={styles.row} onClick={edit}><span>{draft.title} <Icon name="chevron-right" /></span><small>Черновик · {bot.name}</small></button><Button busy={busy} onClick={() => void submit()}>Повторить отправку</Button><Button variant="secondary" onClick={edit}>К редактору</Button></EmptyState></section>;
  return <section className={styles.page}><h1>{draft.title}</h1><p className={styles.muted}>{bot.name} · {categories[draft.category]}{draft.version ? ` · Версия ${draft.version}` : ''}</p><p className={styles.muted}>Алексей Морозов · {bot.name}</p><p className={styles.article}>{draft.body}</p>{revisionMode && <div className={styles.notice}><strong>Новая редакция</strong><p>Текущий текст останется в ленте до завершения проверки.</p></div>}<div className={styles.actions}><Button busy={busy} onClick={() => void submit()}>{busy ? 'Отправляем…' : revisionMode ? 'Отправить изменения' : 'Отправить на проверку'}</Button><Button variant="secondary" disabled={busy} onClick={edit}>Продолжить редактирование</Button></div></section>;
}

export function ConnectedPreview({post, action}: {post: PublicationRecord; action: NewsAction}): ReactElement {
  const navigate = useNavigate();
  const path = '/owner/bots/' + post.botId + '/publications/' + post.publicationId;
  const submit = (): void => {
    action.run(() => action.client.submit(post), (): void => {void navigate(path, {replace: true});});
  };
  if (post.status !== 'draft') return <section className={styles.page}>
    <p role="alert">Статус изменился. Эта редакция недоступна для отправки.</p>
    <Button onClick={(): void => {void navigate(path, {replace: true});}}>К публикации</Button>
  </section>;
  return <section className={styles.page}>
    <p className={styles.muted}>Предпросмотр · редакция {post.latestRevision}</p>
    <ArticleByline post={post} />
    <h1>{post.draft.title}</h1>
    <ArticleText content={post.draft} />
    {post.activeRevision && <div className={styles.notice}>
      <strong>Новая редакция</strong><p>Текущий текст останется в ленте до завершения проверки.</p>
    </div>}
    <Button busy={action.busy} disabled={!canSubmit(post.draft)} onClick={submit}>
      {post.activeRevision ? 'Отправить изменения' : 'Отправить на проверку'}
    </Button>
    <Button disabled={action.busy} variant="secondary" onClick={(): void => {
      void navigate(path + '/edit', {replace: true});
    }}>{post.activeRevision ? 'Продолжить редактирование' : 'Вернуться к тексту'}</Button>
  </section>;
}
