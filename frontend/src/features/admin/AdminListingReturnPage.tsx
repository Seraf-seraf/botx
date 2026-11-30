import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, ListingApplication} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import styles from './AdminListingReturnPage.module.css';

type Step = 'edit' | 'confirm' | 'success';
interface Props {snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
function Pair({label, value}: {label: string; value: string}): ReactElement { return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>; }
function date(time: number | undefined): string { return time === undefined ? '—' : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(time).replace(' в ', ', '); }

export function AdminListingReturnPage({snapshot, source, backRef, onPendingChange}: Props): ReactElement {
  const {applicationId = ''} = useParams();
  const navigate = useNavigate();
  const item = snapshot.listings.find((entry) => entry.id === applicationId);
  const [baseline] = useState<ListingApplication | undefined>(item);
  const [initiallyAllowed] = useState(snapshot.admin.context.permissions.includes('listings'));
  const [step, setStep] = useState<Step>(item?.status === 'revision' ? 'success' : 'edit');
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const waiting = useRef(false);
  const request = useRef<string | undefined>(undefined);
  const continueButton = useRef<HTMLButtonElement>(null);
  const back = (): void => {
    if (waiting.current) return;
    if (step === 'confirm') { setDirection('back'); setStep('edit'); setError(''); }
    else void navigate(step === 'success' ? '/admin' : '/admin/listings', {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  useEffect(() => { if (step === 'edit' && direction === 'back') continueButton.current?.focus(); }, [step, direction]);
  const submit = async (): Promise<void> => {
    if (!baseline || waiting.current) return;
    waiting.current = true; setBusy(true); onPendingChange(true); setError('');
    request.current ??= crypto.randomUUID();
    const result = await source.returnListing(baseline.id, reason, baseline.revision ?? 0, request.current).catch(() => ({ok: false as const, reason: 'unknown' as const}));
    waiting.current = false; setBusy(false); onPendingChange(false);
    if (result.ok) {setDirection('forward'); setStep('success');}
    else setError(result.reason === 'conflict' ? 'Заявка изменилась. Вернитесь к списку и проверьте её статус.' : result.reason === 'denied' ? 'Недостаточно прав для возврата заявки.' : result.reason === 'invalid' ? 'Укажите причину возврата.' : result.reason === 'unknown' ? 'Результат пока неизвестен. Повторите проверку.' : 'Не удалось сохранить решение. Попробуйте ещё раз.');
  };
  if (!initiallyAllowed) return <section className={styles.page}><h1>Недостаточно прав</h1><p>Для модерации необходимо соответствующее полномочие.</p><Button onClick={() => void navigate('/admin')}>К администрированию</Button></section>;
  if (!baseline) return <section className={styles.page}><h1>Заявка не найдена</h1><Button onClick={back}>К заявкам</Button></section>;
  if (step !== 'success' && baseline.status !== 'pending') return <section className={styles.page}><h1>Заявка недоступна</h1><p>Вернуть можно заявку на рассмотрении.</p><Button onClick={back}>К заявкам</Button></section>;
  const current = step === 'success' ? item ?? baseline : baseline;
  const explanation = step === 'success' ? current.reason ?? reason : reason;
  const info = <Card className={styles.card ?? ''}><strong>Заявка {baseline.applicationNumber ?? baseline.id}</strong><Pair label="Бот" value={baseline.name} /><Pair label="Username" value={baseline.username} />{step === 'edit' ? <Pair label="Владелец" value={baseline.ownerName ?? baseline.ownerId ?? snapshot.owner.bots.find((bot) => bot.applicationId === baseline.id)?.ownerId ?? '—'} /> : <Pair label="Решение" value="На доработку" />}</Card>;
  return <section key={step} className={`${styles.page} ${direction === 'back' ? styles.back : styles.forward}`}>
    <h1>{step === 'edit' ? `Доработка ${baseline.name}` : step === 'confirm' ? 'Подтвердите возврат' : 'Заявка возвращена'}</h1>
    {step === 'success' ? <><div className={styles.success}><span><Icon name="check" size={24} /></span><h2>{current.name} на доработке</h2><p>Заявка {current.applicationNumber ?? current.id}</p></div><Card className={styles.card ?? ''}><strong>Решение</strong><Pair label="Модератор" value={current.moderator ?? '—'} /><Pair label="Время" value={date(current.decisionAt)} /></Card><p className={styles.caption}>{explanation}</p><Button onClick={() => void navigate('/admin')}>К администрированию</Button></> : <>{info}{step === 'edit' ? <><label className={styles.label}>Причина<textarea value={reason} onChange={(event) => {setReason(event.target.value); setError(''); request.current = undefined;}} /></label><Button ref={continueButton} disabled={!reason.trim()} onClick={() => {setDirection('forward'); setStep('confirm');}}>Продолжить</Button></> : <><p className={styles.caption}>{reason}</p>{error && <p role="alert" className={styles.error}>{error}</p>}<Button busy={busy} onClick={() => void submit()}>{busy ? 'Возвращаем...' : 'Вернуть заявку'}</Button></>}</>}
  </section>;
}
