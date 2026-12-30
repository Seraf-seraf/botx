import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {listingMessage} from '../../shared/data/listing-client';
import {reasonLengthError} from '../../shared/data/content-validation';
import {adminApplication} from '../../shared/data/listing-contracts';
import type {AdminListingActions} from '../../shared/data/listing-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {ListingHistory} from './ListingVerificationReview';
import styles from './AdminListingReturnPage.module.css';

type Step = 'edit' | 'confirm' | 'success';
interface DemoReturn {
  snapshot: Pick<AppSnapshot, 'listings' | 'owner' | 'admin'>;
  source: Pick<AppDataSource, 'returnListing'>;
  onPendingChange: (pending: boolean) => void;
}
type Props = (DemoReturn | AdminListingActions) & {backRef: MutableRefObject<(() => void) | undefined>};

function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

function date(time: number | undefined, server: boolean): string {
  if (time === undefined) return '—';
  const display = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: server ? 'UTC' : 'Asia/Omsk',
  }).format(time).replace(' в ', ', ');
  return server ? display + ' UTC' : display;
}

export function AdminListingReturnPage(props: Props): ReactElement {
  const {backRef} = props;
  const {applicationId = ''} = useParams();
  const navigate = useNavigate();
  const server = 'record' in props;
  const item = server ? adminApplication(props.record) : props.snapshot.listings.find((entry) => entry.id === applicationId);
  const [baseline] = useState(item);
  const [initiallyAllowed] = useState(() => server || props.snapshot.admin.context.permissions.includes('listings'));
  const [step, setStep] = useState<Step>(item?.status === 'revision' ? 'success' : 'edit');
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');
  const [reason, setReason] = useState('');
  const reasonError = reasonLengthError(reason);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const waiting = useRef(false);
  const request = useRef<string | undefined>(undefined);
  const continueButton = useRef<HTMLButtonElement>(null);
  useScreenBackDisabled(server && busy);
  const back = (): void => {
    if (waiting.current) return;
    if (step === 'confirm') {
      setDirection('back');
      setStep('edit');
      setError('');
    } else {
      const previous = server && baseline ? '/admin/listings/' + baseline.id : '/admin/listings';
      void navigate(step === 'success' ? '/admin' : previous, {state: {transition: 'back'}});
    }
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  useEffect(() => { if (step === 'edit' && direction === 'back') continueButton.current?.focus(); }, [step, direction]);
  const submit = async (): Promise<void> => {
    if (!baseline || waiting.current) return;
    waiting.current = true;
    setBusy(true);
    setError('');
    request.current ??= crypto.randomUUID();
    if (server) {
      try {
        await props.send({decision: 'return', reason: reason.trim()}, request.current);
      } catch (failure) {
        setError(listingMessage(failure));
        waiting.current = false;
        request.current = undefined;
        setBusy(false);
      }
      return;
    }
    props.onPendingChange(true);
    const revision = typeof baseline.revision === 'number' ? baseline.revision : 0;
    const result = await props.source.returnListing(baseline.id, reason, revision, request.current)
      .catch(() => ({ok: false as const, reason: 'unknown' as const}));
    waiting.current = false;
    setBusy(false);
    props.onPendingChange(false);
    if (result.ok) {
      setDirection('forward');
      setStep('success');
    } else {
      setError(result.reason === 'conflict' ? 'Заявка изменилась. Вернитесь к списку и проверьте её статус.'
        : result.reason === 'denied' ? 'Недостаточно прав для возврата заявки.'
        : result.reason === 'invalid' ? 'Укажите причину возврата.'
        : result.reason === 'unknown' ? 'Результат пока неизвестен. Повторите проверку.'
        : 'Не удалось сохранить решение. Попробуйте ещё раз.');
    }
  };
  if (!initiallyAllowed) return (
    <section className={styles.page}>
      <h1>Недостаточно прав</h1><p>Для модерации необходимо соответствующее полномочие.</p>
      <Button onClick={() => void navigate('/admin')}>К администрированию</Button>
    </section>
  );
  if (!baseline) return <section className={styles.page}><h1>Заявка не найдена</h1><Button onClick={back}>К заявкам</Button></section>;
  if (step !== 'success' && baseline.status !== 'pending') return (
    <section className={styles.page}>
      <h1>Заявка недоступна</h1><p>Вернуть можно заявку на рассмотрении.</p>
      <Button onClick={back}>К заявкам</Button>
    </section>
  );
  const current = step === 'success' ? item ?? baseline : baseline;
  const explanation = step === 'success' ? current.reason ?? reason : reason;
  const fallbackOwner = !server ? props.snapshot.owner.bots.find((bot) => bot.applicationId === baseline.id)?.ownerId : undefined;
  const info = (
    <Card className={styles.card ?? ''}>
      <strong>Заявка {baseline.applicationNumber ?? baseline.id}</strong>
      <Pair label="Бот" value={baseline.name} />
      <Pair label="Username" value={baseline.username} />
      {step === 'edit' ? <Pair label="Владелец" value={baseline.ownerName ?? baseline.ownerId ?? fallbackOwner ?? '—'} />
        : <Pair label="Решение" value="На доработку" />}
    </Card>
  );
  return (
    <section key={step} className={styles.page + ' ' + (direction === 'back' ? styles.back : styles.forward)}>
      <h1>{step === 'edit' ? 'Доработка ' + baseline.name : step === 'confirm' ? 'Подтвердите возврат' : 'Заявка возвращена'}</h1>
      {step === 'success' ? (
        <>
          <div className={styles.success}>
            <span><Icon name="check" size={24} /></span>
            <h2>{current.name} на доработке</h2><p>Заявка {current.applicationNumber ?? current.id}</p>
          </div>
          <Card className={styles.card ?? ''}>
            <strong>Решение</strong>
            <Pair label="Модератор" value={current.moderator ?? '—'} />
            <Pair label="Время" value={date(current.decisionAt, server)} />
          </Card>
          <p className={styles.caption}>{explanation}</p>
          <Button onClick={() => void navigate('/admin')}>К администрированию</Button>
          {server && <ListingHistory record={props.record} />}
        </>
      ) : (
        <>
          {info}
          {step === 'edit' ? (
            <>
              <label className={styles.label}>Причина
                <textarea value={reason} aria-invalid={Boolean(reasonError)} onChange={(event) => {
                  setReason(event.target.value);
                  setError('');
                  request.current = undefined;
                }} />
              </label>
              {reasonError && <p role="alert" className={styles.error}>{reasonError}</p>}
              <Button ref={continueButton} disabled={!reason.trim() || Boolean(reasonError)}
                onClick={() => { setDirection('forward'); setStep('confirm'); }}>Продолжить</Button>
            </>
          ) : (
            <>
              <p className={styles.caption}>{reason}</p>
              {error && <p role="alert" className={styles.error}>{error}</p>}
              {server && error ? <Button onClick={props.reload}>Обновить заявку</Button> :
                <Button busy={busy} onClick={() => void submit()}>{busy ? 'Возвращаем...' : 'Вернуть заявку'}</Button>}
            </>
          )}
        </>
      )}
    </section>
  );
}
