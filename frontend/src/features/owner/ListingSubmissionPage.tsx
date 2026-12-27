import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Navigate, useNavigate} from 'react-router-dom';
import type {OwnerApplication, OwnerListingSource} from '../../shared/data/listing-contracts';
import {listingMessage} from '../../shared/data/listing-client';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import styles from './ListingSubmission.module.css';

export function ListingSubmissionPage({source, application, backRef, onHeaderChange}: {source: Pick<OwnerListingSource, 'submitListing' | 'checkListingStatus' | 'server' | 'reloadOwner'>; application?: OwnerApplication | undefined; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  useScreenBackDisabled(Boolean(source.server && busy));
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const requestId = useRef<string | undefined>(undefined);
  const edit = (): void => { if (application && !pending.current && !unknown) void navigate(`/owner/applications/${encodeURIComponent(application.id)}/edit`); };
  useEffect(() => { backRef.current = () => { if (!application || pending.current || application.processing || unknown) void navigate('/owner/bots'); else edit(); }; return () => { backRef.current = undefined; }; });
  useEffect(() => { onHeaderChange('BOTX'); }, [onHeaderChange]);
  if (!application) return <section className={styles.page}><h1>Заявка не найдена</h1><Button onClick={() => { void navigate('/owner/bots'); }}>К моим ботам</Button></section>;
  const item = application;
  const statusPath = `/owner/applications/${encodeURIComponent(item.id)}/status`;
  const submit = async (): Promise<void> => {
    if (pending.current || unknown) return;
    pending.current = true; setBusy(true); setError('');
    requestId.current ??= crypto.randomUUID();
    try {
      const result = await source.submitListing(item.id, item.revision ?? 0, requestId.current);
      if (!mounted.current) return;
      if (result.ok) void navigate(statusPath, {replace: true});
      else if (result.reason === 'unknown') setUnknown(true);
      else setError('Не удалось отправить заявку. Проверь данные и попробуй ещё раз.');
    } catch (error) {
      if (!mounted.current) return;
      if (source.server) {
        setError(listingMessage(error));
        requestId.current = undefined;
      } else setUnknown(true);
    }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  const check = async (): Promise<void> => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try {
      const result = await source.checkListingStatus(item.id);
      if (!mounted.current) return;
      if (!result.ok) setError('Не удалось проверить статус. Попробуй ещё раз.');
      else if (result.application.status === 'draft' || result.application.status === 'revision') {
        if (!source.server) {
          setUnknown(false);
          requestId.current = undefined;
        }
      } else void navigate(statusPath, {replace: true});
    } catch { setError('Не удалось проверить статус. Попробуй ещё раз.'); }
    finally { pending.current = false; setBusy(false); }
  };
  if (busy || item.processing) return <section className={`${styles.page} ${styles.forward}`}><h1>Отправляем заявку</h1><div className={`${styles.state} ${styles.processing}`} role="status"><span className={styles.symbol}><Icon name="history" size={28} /></span><h2>Отправляем…</h2><p>Сохраняем данные {item.name} и передаём их модератору.</p></div><div className={styles.actions}><Button busy>Отправляем…</Button></div></section>;
  if (item.status !== 'draft' && item.status !== 'revision' && !unknown) return <Navigate to={statusPath} replace />;
  const draft = item.draft;
  const row = (label: string, value: string): ReactElement => <div className={styles.row}><span>{label}</span><strong>{value || '—'}</strong></div>;
  return <section className={`${styles.page} ${styles.forward}`}><h1>Проверь заявку</h1><button type="button" className={`${styles.cardButton} ${styles.card} ${styles.linkRow}`} onClick={edit}><div className={styles.identity}><span className={styles.robot}><Icon name="robot" size={32} /></span><div><strong>{item.name}</strong><small>{item.username}</small></div></div><strong className={styles.verified}>{item.managementVerification === 'verified' ? 'Управление подтверждено' : 'Управление не подтверждено'}</strong><small>Категория · {draft?.category}</small></button>
    <p className={styles.muted}>{draft?.description}</p><Card className={styles.card ?? ''}><strong>Контакты</strong>{row('Ссылка', draft?.links ?? '')}{row('Владелец', item.ownerName ?? '№' + item.ownerId)}{row('Для связи', draft?.contact ?? '')}</Card><div className={styles.notice}><strong>Следующий шаг — модерация</strong><span>Администратор проверит заявку и назначит параметры размещения.</span></div>
    {unknown && <p role="alert" className={styles.error}>Не удалось узнать результат отправки. Проверь статус заявки.</p>}{error && <p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.actions}>{source.server && error ? <Button onClick={source.reloadOwner}>Обновить заявку</Button> : unknown ? <Button onClick={() => { void check(); }}>Проверить статус</Button> : <><Button disabled={item.managementVerification !== 'verified'} onClick={() => { void submit(); }}>Отправить заявку</Button><Button variant="secondary" onClick={edit}>Изменить данные</Button></>}</div></section>;
}
