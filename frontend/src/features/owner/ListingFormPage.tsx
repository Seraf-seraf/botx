import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useBlocker, useLocation, useNavigate} from 'react-router-dom';
import type {OwnerApplication, OwnerListingSource} from '../../shared/data/listing-contracts';
import {draftLengthErrors} from '../../shared/data/listing-contracts';
import {listingMessage} from '../../shared/data/listing-client';
import type {ListingDraftErrors, ListingDraftInput, ListingDraftResult} from '../../shared/data/owner-contracts';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {EmptyState} from '../../shared/ui/EmptyState';
import {ListingFields} from './ListingFields';
import styles from './ListingForm.module.css';

const empty: ListingDraftInput = {username: '', name: '', description: '', category: '', links: '', contact: ''};
type View = 'form' | 'unsaved' | 'error' | 'saved' | 'duplicate';

export function ListingFormPage({source, application, applicationId, initialDraft, backRef, onHeaderChange}: {source: OwnerListingSource; initialDraft?: ListingDraftInput | undefined; application?: OwnerApplication | undefined; applicationId?: string | undefined; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
  const navigate = useNavigate();
  const {state} = useLocation();
  const initial = application?.draft ?? initialDraft ?? empty;
  const [input, setInput] = useState<ListingDraftInput>(initial);
  const [persisted, setPersisted] = useState<ListingDraftInput>(application?.draft ?? empty);
  const [id, setId] = useState<string | null>(applicationId ?? null);
  const [revision, setRevision] = useState(application?.revision);
  const [message, setMessage] = useState('');
  const [errors, setErrors] = useState<ListingDraftErrors>(initialDraft ? source.validate(initialDraft) : {});
  const [view, setView] = useState<View>('form');
  const [duplicate, setDuplicate] = useState<Extract<ListingDraftResult, {reason: 'duplicate'}>>();
  const [busy, setBusy] = useState(false);
  useScreenBackDisabled(busy);
  const requestId = useRef<string | undefined>(undefined);
  const pending = useRef(false);
  const allowExit = useRef(false);
  const changed = JSON.stringify(input) !== JSON.stringify(persisted);
  const blocker = useBlocker(() => !allowExit.current && (pending.current || changed));
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (!pending.current) setView('unsaved');
    blocker.reset();
  }, [blocker]);
  const goList = (): void => {
    if (pending.current) return;
    allowExit.current = true;
    if (state?.ownerBack) void navigate(-1);
    else void navigate('/owner/bots', {replace: true});
  };
  const refreshDraft = (): void => {
    if (id && !applicationId) {
      allowExit.current = true;
      void navigate('/owner/applications/' + encodeURIComponent(id) + '/edit', {replace: true});
    } else source.reloadOwner();
  };
  const back = (): void => {
    if (pending.current) return;
    if (view === 'form') { if (changed) setView('unsaved'); else goList(); }
    else if (view === 'saved') goList();
    else setView('form');
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  useEffect(() => { onHeaderChange(view === 'form' ? 'Мои боты' : 'BOTX'); }, [view, onHeaderChange]);
  const lengthErrors = draftLengthErrors(input);
  const firstLengthError = Object.values(lengthErrors)[0];
  const save = async (continueToVerification = false): Promise<void> => {
    if (pending.current || firstLengthError) return;
    pending.current = true;
    setBusy(true);
    requestId.current ??= crypto.randomUUID();
    let result: Awaited<ReturnType<OwnerListingSource['saveListingDraft']>>;
    try {
      result = await source.saveListingDraft(id, input, requestId.current, revision);
    } catch (error) {
      if (source.server) {
        setMessage(listingMessage(error));
        requestId.current = undefined;
      }
      result = {ok: false, reason: 'storage'};
    }
    pending.current = false;
    setBusy(false);
    if (result.ok) { setId(result.application.id); setRevision(result.application.revision); setPersisted(input); requestId.current = undefined; if (continueToVerification) { allowExit.current = true; void navigate(`/owner/applications/${encodeURIComponent(result.application.id)}/${result.application.managementVerification === 'verified' ? 'review' : 'verification'}`); } else setView('saved'); }
    else if (result.reason === 'duplicate') { setDuplicate(result); requestId.current = undefined; setView('duplicate'); }
    else if (result.reason === 'invalid') { setErrors(result.errors); requestId.current = undefined; setView('form'); }
    else setView('error');
  };
  const change = (field: keyof ListingDraftInput, value: string): void => {
    if (pending.current) return;
    const next = {...input, [field]: value};
    setInput(next); requestId.current = undefined;
    setErrors((previous) => {
      if (!previous[field]) return previous;
      const error = source.validate(next)[field];
      const updated = {...previous};
      if (error) updated[field] = error;
      else delete updated[field];
      return updated;
    });
  };
  const blur = (field: keyof ListingDraftInput): void => { const error = source.validate(input)[field]; setErrors((previous) => error ? {...previous, [field]: error} : previous); };
  if (applicationId && !application) return <section className={styles.page}><h1>Заявка не найдена</h1><Button onClick={goList}>К моим ботам</Button></section>;
  if (view === 'form') return <section className={styles.page}><h1>{id ? 'Заявка на листинг' : 'Добавить бота'}</h1><ListingFields disabled={busy} input={input} errors={{...errors, ...lengthErrors}} onChange={change} onBlur={blur} /><div className={styles.actions}><Button busy={busy} disabled={Object.keys(source.validate(input)).length > 0} onClick={() => { void save(true); }}>Продолжить</Button><Button variant="secondary" busy={busy} disabled={Boolean(firstLengthError)} onClick={() => { void save(); }}>Сохранить черновик</Button></div></section>;
  if (view === 'unsaved') return <section className={styles.page}><h1>Сохранить изменения?</h1><EmptyState icon="help-circle" description={firstLengthError ?? 'Сохрани заявку, чтобы продолжить позже.'}><Button busy={busy} disabled={Boolean(firstLengthError)} onClick={() => { void save(); }}>Сохранить и выйти</Button><Button disabled={busy} variant="secondary" onClick={() => setView('form')}>Продолжить</Button><Button disabled={busy} variant="secondary" onClick={goList}>Выйти без сохранения</Button></EmptyState></section>;
  if (view === 'error') return <section className={styles.page}><h1>Не удалось сохранить</h1><EmptyState icon="x" tone="negative" title={message || 'Проверь соединение'} description="Введённые данные остались в форме.">{source.server && id ? <Button onClick={refreshDraft}>Обновить заявку</Button> : <Button busy={busy} onClick={() => { void save(); }}>Повторить</Button>}<Button disabled={busy} variant="secondary" onClick={() => setView('form')}>Вернуться к заявке</Button></EmptyState></section>;
  if (view === 'duplicate' && duplicate) return <section className={styles.page}><h1>Бот уже размещён</h1><EmptyState icon="help-circle" title="Заявка не создана" description="Для этого бота уже есть действующий листинг."><div className={styles.details}><strong>{duplicate.bot.name}</strong><p>Username <span>{duplicate.bot.username}</span></p><p>Telegram ID <span>{duplicate.telegramId}</span></p><p>Тикер <span>{duplicate.bot.symbol}</span></p></div><p className={styles.duplicateHint}>Смена username не создаёт новый листинг.</p><Button disabled>Открыть своего бота</Button><Button disabled={busy} variant="secondary" onClick={() => setView('form')}>Вернуться к заявке</Button></EmptyState></section>;
  return <section className={`${styles.page} ${styles.saved}`}><h1>Черновик сохранён</h1><EmptyState icon="check" description={`${input.name || 'Бот'} в разделе «Мои боты».`}><Button onClick={goList}>К моим ботам</Button><Button variant="secondary" onClick={() => setView('form')}>Продолжить заполнение</Button></EmptyState></section>;
}
