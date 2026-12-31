import type {NewsAction} from '../../shared/data/news-client';
import {linkError} from '../../shared/data/content-validation';
import type {PublicationRecord} from '../../shared/data/news-contracts';
import form from '../owner/OwnerBotProfile.module.css';
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useBlocker, useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import type {PublicationDraft} from '../../shared/data/news-contracts';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {EmptyState} from '../../shared/ui/EmptyState';
import {Icon} from '../../shared/ui/Icon';
import styles from './PublicationCreate.module.css';

export const categories: Record<PublicationDraft['category'], string> = {update: 'Обновление', patchnote: 'Патчноут', announcement: 'Анонс', incident: 'Инцидент', maintenance: 'Технические работы', integration: 'Интеграция'};
const empty: PublicationDraft = {category: 'update', title: '', body: '', version: ''};
export function PublicationEditorPage({snapshot, source, backRef, onHeaderChange, draftCache, onDraftCacheChange}: {draftCache: Record<string, PublicationDraft>; onDraftCacheChange: (key: string, draft?: PublicationDraft) => void; snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
  const {botId = '', publicationId} = useParams(); const navigate = useNavigate(); const location = useLocation();
  const base = `/owner/bots/${encodeURIComponent(botId)}/publications`;
  const cacheKey = `${botId}:${publicationId ?? 'new'}`;
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const publication = snapshot.news.ownerPublications.find((item) => item.publicationId === publicationId && item.botId === botId);
  const revisionMode = publication?.status === 'published';
  const returnedMode = publication?.status === 'revision' || Boolean(publication?.decision && publication?.status === 'draft' && publicationId);
  const origin = revisionMode || returnedMode ? `${base}/${encodeURIComponent(publicationId!)}/decision` : base;
  const initialDraft = publication?.draftRevision?.draft ?? publication?.draft ?? empty;
  const [input, setInput] = useState<PublicationDraft>(() => (location.state as {draft?: PublicationDraft} | null)?.draft ?? draftCache[cacheKey] ?? initialDraft);
  const [view, setView] = useState<'form' | 'unsaved' | 'error'>('form'); const [sheet, setSheet] = useState(false); const [formMotion, setFormMotion] = useState<'forward' | 'back' | undefined>(); const [errors, setErrors] = useState(() => new URL(window.location.href).searchParams.get('scenario') === 'publication-validation'); const [busy, setBusy] = useState(false);
  useScreenBackDisabled(busy);
  const request = useRef<string | undefined>(undefined); const allowing = useRef(false); const pending = useRef(false);
  const changed = JSON.stringify(input) !== JSON.stringify(initialDraft);
  const blocker = useBlocker(() => !allowing.current && (changed || pending.current));
  useEffect(() => { if (blocker.state === 'blocked') { if (!pending.current) setView('unsaved'); blocker.reset(); } }, [blocker]);
  const go = (path: string, state?: object): void => { allowing.current = true; void navigate(path, {state}); };
  const back = (): void => { if (pending.current) return; if (sheet) { setFormMotion('back'); setSheet(false); } else if (view !== 'form') { setFormMotion('back'); setView('form'); } else if (changed) setView('unsaved'); else go(origin, {transition: 'back'}); };
  useEffect(() => { if (!sheet) return; const handler = (event: KeyboardEvent): void => { if (event.key === 'Escape') { event.preventDefault(); setFormMotion('back'); setSheet(false); } }; window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler); }, [sheet]);
  useEffect(() => { onHeaderChange(view === 'form' && !sheet ? 'Публикации' : 'BOTX'); }, [view, sheet, onHeaderChange]);
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const save = async (): Promise<void> => {
    if (pending.current) return; pending.current = true; setBusy(true); request.current ??= crypto.randomUUID();
    try { const result = await source.savePublicationDraft(botId, publicationId ?? null, input, request.current);
      if (result.ok) { request.current = undefined; onDraftCacheChange(cacheKey); go(base); } else setView('error');
    } catch { setView('error'); } finally { pending.current = false; setBusy(false); }
  };
  const update = (patch: Partial<PublicationDraft>): void => { const next = {...input, ...patch}; onDraftCacheChange(cacheKey, next); setInput(next); request.current = undefined; };
  if (!bot || publicationId && !publication) return <section className={styles.page}><h1>Публикация недоступна</h1><Button onClick={() => go(base)}>К публикациям</Button></section>;
  if (sheet) return <section className={`${styles.page} ${styles.forwardMotion}`}><h1>Категория</h1>{Object.entries(categories).map(([value, label]) => <button className={styles.row} type="button" key={value} onClick={() => { update({category: value as PublicationDraft['category']}); setSheet(false); }}><span>{label}<Icon name="chevron-right" /></span><small>{({update: 'Новые возможности бота', patchnote: 'Список изменений версии', announcement: 'События и будущие возможности', incident: 'Сбой и ход восстановления', maintenance: 'Когда сервис будет недоступен', integration: 'Новые подключения и партнёры'} as Record<string, string>)[value]}</small></button>)}</section>;
  if (view === 'unsaved') return <section className={`${styles.page} ${styles.neutral} ${styles.backMotion}`}><h1>{revisionMode || returnedMode ? 'Закрыть редактор?' : 'Сохранить изменения?'}</h1><EmptyState icon="help-circle" description={revisionMode ? 'Новый текст ещё не отправлен на проверку. Опубликованная версия остаётся доступной.' : returnedMode ? `Исправления в публикации «${publication?.draft.title}» ещё не отправлены.` : 'Сохрани черновик, чтобы продолжить позже.'}>{!revisionMode && !returnedMode && <Button busy={busy} onClick={() => void save()}>Сохранить и выйти</Button>}<Button disabled={busy} variant={revisionMode || returnedMode ? "primary" : "secondary"} onClick={() => { setFormMotion('forward'); setView('form'); }}>{revisionMode || returnedMode ? 'Продолжить редактирование' : 'Продолжить писать'}</Button><Button disabled={busy} variant="secondary" onClick={() => { onDraftCacheChange(cacheKey); go(origin, {transition: 'back'}); }}>Выйти без сохранения</Button></EmptyState></section>;
  if (view === 'error') return <section className={styles.page}><h1>Не удалось сохранить</h1><EmptyState icon="x" tone="negative" title="Попробуй ещё раз" description="Текст остался в редакторе."><Button busy={busy} onClick={() => void save()}>Повторить</Button><Button variant="secondary" onClick={() => setView('form')}>К редактору</Button></EmptyState></section>;
  return <section className={`${styles.page} ${formMotion === 'forward' ? styles.forwardMotion : formMotion === 'back' ? styles.backMotion : ''}`}><h1>{revisionMode ? 'Редактировать' : returnedMode ? 'Исправить публикацию' : 'Новая публикация'}</h1>{returnedMode && <div className={`${styles.notice} ${styles.warningNotice}`}><strong>Уточни время работ</strong><p>{publication?.decision?.reason}</p></div>}{revisionMode && <div className={styles.notice}><strong>Опубликованная версия доступна</strong><p>После проверки новая редакция заменит её в ленте.</p></div>}<label className={styles.field}>Бот<input value={`${bot.name} · ${bot.username}`} readOnly /></label><div className={styles.field}>Категория<button type="button" disabled={busy} onClick={() => setSheet(true)}>{categories[input.category]}</button></div>
    <label className={styles.field}>Заголовок<input disabled={busy} value={input.title} onChange={(event) => update({title: event.target.value})} aria-invalid={errors && !input.title.trim()} />{errors && !input.title.trim() && <span className={styles.error}>Укажи заголовок</span>}</label>
    <label className={styles.field}>Текст<textarea disabled={busy} aria-label="Текст" value={input.body} onChange={(event) => update({body: event.target.value})} aria-invalid={errors && !input.body.trim()} />{errors && !input.body.trim() && <span className={styles.error}>Добавь текст</span>}</label>
    {!returnedMode && <label className={styles.field}>Версия<input disabled={busy} value={input.version ?? ''} onChange={(event) => update({version: event.target.value})} /></label>}<p className={styles.muted}>Алексей Морозов · {bot.name}</p>
    <div className={styles.actions}><Button disabled={busy} onClick={() => { if (!input.title.trim() || !input.body.trim()) { setErrors(true); return; } go(`${base}/${encodeURIComponent(publicationId ?? 'new')}/preview`, {draft: input}); }}>{revisionMode ? 'Проверить изменения' : 'Предпросмотр'}</Button>{!revisionMode && !returnedMode && <Button variant="secondary" busy={busy} onClick={() => void save()}>Сохранить черновик</Button>}</div>
    </section>;
}

export function canSubmit(draft: PublicationDraft): boolean {
  return Boolean(draft.title.trim() && draft.body.trim() && (draft.category !== 'patchnote' || draft.version?.trim()))
    && !linkError(draft.link ?? '');
}

export function PublicationFields({draft, update, disabled}: {
  draft: PublicationDraft; update: (next: PublicationDraft) => void; disabled: boolean;
}): ReactElement {
  const invalidLink = linkError(draft.link ?? '');
  const detail = {update: 'Что изменилось', patchnote: 'Список изменений', announcement: 'Когда и где',
    incident: 'Последствия и решение', maintenance: 'Сроки работ', integration: 'Как подключить'}[draft.category];
  return <>
    <label className={form.field}>Категория
      <select value={draft.category} disabled={disabled}
        onChange={(event): void => update({...draft, category: event.target.value as PublicationDraft['category']})}>
        {Object.entries(categories).map(([key, title]): ReactElement => <option key={key} value={key}>{title}</option>)}
      </select>
    </label>
    <label className={styles.field}>Заголовок
      <input value={draft.title} disabled={disabled} onChange={(event): void => update({...draft, title: event.target.value})} />
    </label>
    <label className={styles.field}>Текст
      <textarea value={draft.body} disabled={disabled} onChange={(event): void => update({...draft, body: event.target.value})} />
    </label>
    <label className={styles.field}>Версия
      <input value={draft.version ?? ''} disabled={disabled} required={draft.category === 'patchnote'}
        onChange={(event): void => update({...draft, version: event.target.value})} />
    </label>
    <label className={styles.field}>{detail}
      <textarea value={draft.details ?? ''} disabled={disabled}
        onChange={(event): void => update({...draft, details: event.target.value})} />
    </label>
    <label className={styles.field}>Ссылка
      <input value={draft.link ?? ''} disabled={disabled} aria-invalid={Boolean(invalidLink)}
        onChange={(event): void => update({...draft, link: event.target.value})} />
    </label>
    {invalidLink && <p role="alert" className={styles.error}>{invalidLink}</p>}
  </>;
}

interface EditorProps {
  botId: string;
  name: string;
  username: string;
  author: string;
  post?: PublicationRecord;
  action: NewsAction;
}

export function ConnectedEditor({botId, name, username, author, post, action}: EditorProps): ReactElement {
  const navigate = useNavigate();
  const base = '/owner/bots/' + botId + '/publications';
  const initial = post?.draft ?? {category: 'update', title: '', body: ''};
  const [draft, setDraft] = useState<PublicationDraft>(initial);
  const allow = useRef(false);
  const changed = JSON.stringify(draft) !== JSON.stringify(initial);
  const unchangedDraft = post?.status === 'draft' && !changed ? post : undefined;
  const blocker = useBlocker((): boolean => !allow.current && (action.busy || changed));
  const invalidLink = linkError(draft.link ?? '');
  const canSave = !invalidLink && Boolean(draft.title.trim() || draft.body.trim());
  const save = (destination: 'preview' | 'status' | 'list'): void => {
    const open = (id: string): void => {
      allow.current = true;
      const path = destination === 'list' ? base : base + '/' + id + (destination === 'preview' ? '/preview' : '');
      void navigate(path, {replace: true});
    };
    if (unchangedDraft) open(unchangedDraft.publicationId);
    else action.run(() => action.client.save(botId, draft, post), (result): void => {
      if (result.publication) open(result.publication.publicationId);
    });
  };
  if (blocker.state === 'blocked') {
    const draftOnly = !post || post.status === 'draft' && !post.activeRevision;
    return <section className={`${styles.page} ${styles.neutral}`}>
      <h1>{draftOnly ? 'Сохранить черновик?' : 'Закрыть редактор?'}</h1>
      <EmptyState icon="help-circle" description={invalidLink ?? 'Ты ещё не сохранил текст публикации.'}>
        {draftOnly && <Button busy={action.busy} disabled={!canSave} onClick={(): void => save('list')}>Сохранить и выйти</Button>}
        <Button variant="secondary" disabled={action.busy} onClick={blocker.reset}>Продолжить редактирование</Button>
        <Button variant="secondary" disabled={action.busy} onClick={blocker.proceed}>Выйти без сохранения</Button>
      </EmptyState>
    </section>;
  }
  const editable = !post || ['draft', 'changes_requested', 'published'].includes(post.status);
  if (!editable) return <p role="alert">Эту редакцию нельзя изменить. Вернитесь к статусу публикации.</p>;
  const complete = canSubmit(draft);
  const reason = post?.history?.items[0]?.reason;
  return <section className={styles.page}>
    <strong>{name}</strong>
    <p className={styles.muted}>@{username}</p>
    <h1>{post?.status === 'published' ? 'Новая редакция' : post ? 'Редактировать публикацию' : 'Новая публикация'}</h1>
    {post?.status === 'changes_requested' && reason && <p className={styles.notice}>{reason}</p>}
    <PublicationFields draft={draft} update={setDraft} disabled={action.busy} />
    <p className={styles.muted}>Автор · {author}</p>
    {!complete && !invalidLink && <p className={styles.muted}>
      {!draft.title.trim() || !draft.body.trim() ? 'Заполните заголовок и текст.' : 'Укажите версию патчноута.'}
    </p>}
    <div className={styles.actions}>
      <Button busy={action.busy} disabled={!complete} onClick={(): void => save('preview')}>
        {unchangedDraft ? 'Предпросмотр' : 'Сохранить и посмотреть'}
      </Button>
      <Button variant="secondary" disabled={action.busy || !canSave}
        onClick={(): void => save('status')}>Сохранить черновик</Button>
    </div>
  </section>;
}
