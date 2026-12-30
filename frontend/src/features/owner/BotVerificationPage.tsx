import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useBlocker, useNavigate} from 'react-router-dom';
import type {OwnerApplication, OwnerListingSource} from '../../shared/data/listing-contracts';
import {verificationErrors} from '../../shared/data/listing-contracts';
import {listingMessage} from '../../shared/data/listing-client';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Icon} from '../../shared/ui/Icon';
import styles from './ListingVerification.module.css';

function date(value: number | undefined): string {
  return value === undefined ? '—' : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'}).format(value).replace(' г.', '').replace(' в ', ', ');
}

export function BotVerificationPage({source, application, backRef, onHeaderChange, botPath}: {botPath?: string | undefined; source: OwnerListingSource; application?: OwnerApplication | undefined; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
  const navigate = useNavigate();
  const verification = application?.verification;
  const [editing, setEditing] = useState(false);
  const [editedContact, setContact] = useState<string>();
  const [editedComment, setComment] = useState<string>();
  const contact = editedContact ?? application?.draft?.contact ?? verification?.contact ?? '';
  const comment = editedComment ?? application?.draft?.verificationComment ?? '';
  const [busy, setBusy] = useState(false);
  useScreenBackDisabled(busy);
  const [confirmExit, setConfirmExit] = useState(false);
  const pending = useRef(false);
  const allowExit = useRef(false);
  const destination = useRef<'list' | 'edit'>('list');
  const [error, setError] = useState('');
  const requestId = useRef<string | undefined>(undefined);
  const draftRequestId = useRef<string | undefined>(undefined);
  const changed = contact !== (application?.draft?.contact ?? verification?.contact ?? '') || comment !== (application?.draft?.verificationComment ?? '');
  const blocker = useBlocker(() => !allowExit.current && (pending.current || changed));
  useEffect(() => { if (blocker.state === 'blocked') { if (!pending.current) { destination.current = !verification || editing ? 'edit' : 'list'; setConfirmExit(true); } blocker.reset(); } }, [blocker, verification, editing]);
  const goDestination = (): void => { if (!pending.current) { allowExit.current = true; void navigate(destination.current === 'edit' && application ? `/owner/applications/${encodeURIComponent(application.id)}/edit` : '/owner/bots'); } };
  const goList = (): void => { destination.current = 'list'; goDestination(); };
  const goEdit = (): void => { destination.current = 'edit'; if (changed) setConfirmExit(true); else goDestination(); };
  const back = (): void => {
    if (pending.current) return;
    if (confirmExit) setConfirmExit(false);
    else if (!verification || editing) goEdit();
    else if (verification.status === 'verified') setEditing(true);
    else goList();
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  useEffect(() => { onHeaderChange('BOTX'); }, [onHeaderChange]);
  if (!application) return <section className={styles.page}><h1>Заявка не найдена</h1><Button onClick={goList}>К моим ботам</Button></section>;
  const item = application;
  const showForm = !verification || editing;
  const errors = verificationErrors(contact, comment);
  const lengthError = errors.contact ?? errors.verificationComment;
  const save = async (request: boolean): Promise<void> => {
    if (pending.current || !item.draft || lengthError) return;
    pending.current = true; setBusy(true); setError('');
    draftRequestId.current ??= crypto.randomUUID();
    try {
      let revision = item.revision;
      if (!source.server || changed) {
        const saved = await source.saveListingDraft(
          item.id, {...item.draft, contact, verificationComment: comment}, draftRequestId.current, revision,
        );
        if (!saved.ok) { setError('Не удалось сохранить данные. Попробуй ещё раз.'); return; }
        revision = saved.application.revision;
        if (source.server) {
          setContact(undefined);
          setComment(undefined);
        }
      }
      draftRequestId.current = undefined;
      if (!request) { allowExit.current = true; void navigate(destination.current === 'edit' ? `/owner/applications/${encodeURIComponent(item.id)}/edit` : '/owner/bots'); return; }
      requestId.current ??= crypto.randomUUID();
      const result = await source.requestBotVerification(item.id, contact, requestId.current, revision);
      if (!result.ok) { setError('Не удалось запросить проверку. Попробуй ещё раз.'); return; }
      requestId.current = undefined;
      if (source.server) {
        setContact(undefined);
        setComment(undefined);
      }
      setEditing(false);
    } catch (error) {
      if (source.server) {
        draftRequestId.current = undefined;
        requestId.current = undefined;
      }
      setError(source.server ? listingMessage(error) : 'Не удалось сохранить данные. Попробуй ещё раз.');
    }
    finally { pending.current = false; setBusy(false); }
  };
  const check = async (): Promise<void> => {
    if (!verification || pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { const result = await source.checkBotVerification(item.id, verification.requestId); if (!result.ok) setError('Не удалось проверить статус. Попробуй ещё раз.'); }
    catch (error) { setError(source.server ? listingMessage(error) : 'Не удалось проверить статус. Попробуй ещё раз.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const row = (label: string, value: string): ReactElement => <div className={styles.row}><span>{label}</span><strong>{value}</strong></div>;
  if (confirmExit) return <section className={styles.page}><h1>Сохранить изменения?</h1><p>{lengthError ?? 'Сохрани контакт и комментарий, чтобы продолжить позже.'}</p>{error && <><p className={styles.error} role="alert">{error}</p>{source.server && <Button variant="secondary" onClick={source.reloadOwner}>Обновить заявку</Button>}</>}<div className={styles.actions}><Button busy={busy} disabled={Boolean(lengthError)} onClick={() => { void save(false); }}>Сохранить и выйти</Button><Button disabled={busy} variant="secondary" onClick={() => setConfirmExit(false)}>Продолжить</Button><Button disabled={busy} variant="secondary" onClick={goDestination}>Выйти без сохранения</Button></div></section>;
  if (showForm) return <section key="form" className={`${styles.page} ${verification?.status === 'verified' ? styles.back : styles.forward}`}><h1>Подтверди управление</h1>
    <button type="button" className={`${styles.card} ${styles.botCard}`} onClick={goEdit}>
      <div className={styles.identity}>
        <span className={styles.robot}><Icon name="robot" size={32} /></span>
        <div><strong>{item.name}</strong><small>{item.username}</small></div>
      </div>
      {verification?.status === 'verified' && <strong className={styles.status}>Управление подтверждено</strong>}
      {verification?.status === 'failed' && <strong className={styles.failed}>Управление не подтверждено</strong>}
      <small>Владелец · {item.ownerName ?? '№' + item.ownerId}</small>
    </button>
    <div className={styles.notice}><span>{source.server ? 'Модератор BOTX проверит управление ботом в личных сообщениях Telegram.' : 'Модератор свяжется с тобой и проверит, что ты управляешь ботом.'}</span></div>
    <label className={styles.field}>Контакт в Telegram<input aria-invalid={Boolean(errors.contact)} value={contact} disabled={busy} onChange={(event) => { setContact(event.target.value); draftRequestId.current = undefined; }} /></label>
    {errors.contact && <p role="alert" className={styles.error}>{errors.contact}</p>}
    <label className={styles.field}>Комментарий<textarea aria-invalid={Boolean(errors.verificationComment)} value={comment} disabled={busy} onChange={(event) => { setComment(event.target.value); draftRequestId.current = undefined; }} /></label>
    {errors.verificationComment && <p role="alert" className={styles.error}>{errors.verificationComment}</p>}
    {error && <><p className={styles.error} role="alert">{error}</p>{source.server && <Button variant="secondary" onClick={source.reloadOwner}>Обновить заявку</Button>}</>}
    <div className={styles.actions}><Button busy={busy} disabled={Boolean(lengthError) || !contact.trim() || verification?.status === 'verified'} onClick={() => { void save(true); }}>Запросить проверку</Button><Button variant="secondary" disabled={busy || Boolean(lengthError)} onClick={() => { destination.current = 'list'; void save(false); }}>Сохранить и выйти</Button></div>
  </section>;
  if (verification.status === 'failed') return <section key="failed" className={`${styles.page} ${styles.forward}`}><h1>Нужно подтверждение</h1><div className={styles.warning}><strong>Управление не подтверждено</strong><span>{verification.reason}</span></div><div className={styles.card}><strong>{item.name}</strong>{row('Заявка', item.applicationNumber ?? '—')}{row('Проверено', date(verification.checkedAt))}</div><div className={styles.actions}><Button onClick={() => setEditing(true)}>Дополнить данные</Button></div></section>;
  const verified = verification.status === 'verified';
  return <section key={verification.status} className={`${styles.page} ${styles.forward}`}>
    <h1>{verified ? 'Управление подтверждено' : 'Проверяем управление'}</h1>
    <div className={styles.state}>
      <span className={`${styles.symbol} ${verified ? styles.success : ''}`}>
        <Icon name={verified ? 'check' : 'history'} size={28} />
      </span>
      <p>{verified ? botPath ? 'Кошелёк бота доступен без листинга.' : 'Можно отправить заявку на листинг.' :
        'Результат проверки появится здесь.'}</p>
    </div>
    <div className={styles.card}><strong>{verified ? 'Проверка' : 'Запрос'}</strong>{!verified && row('Номер', item.applicationNumber ?? '—')}{row('Бот', item.username)}{verified ? <>{!source.server && row('Модератор', verification.moderator ?? '—')}{row('Подтверждено', date(verification.checkedAt))}</> : <>{row('Отправлен', date(verification.requestedAt))}{row('Контакт', verification.contact)}</>}</div>
    {error && <><p className={styles.error} role="alert">{error}</p>{source.server && <Button variant="secondary" onClick={source.reloadOwner}>Обновить заявку</Button>}</>}<div className={styles.actions}>
      {verified ? <>
        {botPath && <Button variant="secondary" onClick={(): void => void navigate(botPath + '/wallet')}>
          Открыть кошелёк бота
        </Button>}
        <Button onClick={(): void => void navigate(`/owner/applications/${encodeURIComponent(item.id)}/review`)}>
          Проверить заявку
        </Button>
        {botPath && <Button variant="secondary" onClick={(): void => void navigate(botPath)}>В кабинет бота</Button>}
      </> : <>
        <Button busy={busy} onClick={(): void => void check()}>Проверить статус</Button>
        <Button disabled={busy} variant="secondary" onClick={goList}>К моим ботам</Button>
        {source.server && <Button disabled={busy} variant="secondary" onClick={goEdit}>Изменить данные</Button>}
      </>}
    </div>
  </section>;
}
