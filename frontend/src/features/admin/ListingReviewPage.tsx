import {useEffect, useRef, useState} from 'react';
import type {ReactElement, RefObject} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, ListingApplication} from '../../shared/data/contracts';
import {bc} from '../../shared/data/economy-client';
import {listingMessage} from '../../shared/data/listing-client';
import {reasonLengthError} from '../../shared/data/content-validation';
import {adminApplication, statusLabels, validateListingTerms, verificationLabels} from '../../shared/data/listing-contracts';
import type {AdminListingActions, ListingRecord} from '../../shared/data/listing-contracts';
import {demoApproval, demoListingDefaults} from '../../shared/data/listing-demo-adapter';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, tradingLabels} from '../../shared/ui/market';
import {ListingFacts, ListingHistory, ListingVerificationReview, MarketRows} from './ListingVerificationReview';
import styles from './Admin.module.css';

type Stage = 'edit' | 'confirm' | 'reject' | 'pending' | 'unknown' | 'result';
interface DemoReview {
  listings: readonly ListingApplication[];
  source: Pick<AppDataSource, 'getSnapshot' | 'getListingApplications' | 'approveListing' | 'rejectListing'>;
}
type Props = (DemoReview | AdminListingActions) & {
  backRef: RefObject<(() => void) | undefined>;
  onHeaderChange: (header: {title: string; brand: string}) => void;
};

function DecisionResult({record}: {record: ListingRecord}): ReactElement {
  const navigate = useNavigate();
  const {status, verification, moderation, draft, market, trading} = record;
  const rejected = status === 'rejected' || verification.status === 'failed';
  const heading = status === 'approved' ? 'Заявка одобрена'
    : status === 'rejected' ? 'Заявка отклонена'
    : status === 'revision' ? 'Заявка на доработке' : verificationLabels[verification.status];
  return (
    <section className={styles.page}>
      <div className={styles.result}>
        <span className={styles.resultIcon + ' ' + (rejected ? styles.resultIconRejected : '')}>
          <Icon name={rejected ? 'x' : 'check'} />
        </span>
        <h1>{heading}</h1>
        <p>{draft.name} · @{draft.username}</p>
        {market && <p>{trading && trading.status !== 'awaiting_open' ? tradingLabels[trading.status] :
          'Торги ещё не открыты.'}</p>}
        {moderation.reason && <p>{moderation.reason}</p>}
        {verification.reason && <p>{verification.reason}</p>}
      </div>
      <div className={styles.card}>
        {heading !== verificationLabels[verification.status] ?
          <div className={styles.row}><span>Управление</span><span>{verificationLabels[verification.status]}</span></div> :
          <div className={styles.row}><span>Заявка</span><span>{statusLabels[status]}</span></div>}
        {market && (
          <>
            <div className={styles.row}><span>ID рынка</span><span>{market.id}</span></div>
            <MarketRows terms={{...market, reserveQuantity: trading?.reserveQuantity ?? market.reserveQuantity}} />
            {trading?.openingPriceMinor && <div className={styles.row}>
              <span>Цена открытия</span><span>{bc(trading.openingPriceMinor)}</span>
            </div>}
          </>
        )}
      </div>
      <Button onClick={() => void navigate('/admin/listings')}>К заявкам</Button>
      <ListingFacts record={record} />
      <ListingHistory record={record} />
    </section>
  );
}

export function ListingReviewPage(props: Props): ReactElement {
  if ('record' in props) {
    if (props.record.verification.status === 'pending') return <ListingVerificationReview {...props} />;
    if (props.record.status !== 'pending') return <DecisionResult record={props.record} />;
  }
  return <Moderation {...props} />;
}

function Moderation(props: Props): ReactElement {
  const {backRef, onHeaderChange} = props;
  const {applicationId} = useParams();
  const navigate = useNavigate();
  const server = 'record' in props;
  const application = server ? adminApplication(props.record) : props.listings.find((item) => item.id === applicationId);
  const [initiallyAllowed] = useState(() => server || props.source.getSnapshot().admin.context.permissions.includes('listings'));
  const [ticker, setTicker] = useState(server ? '' : demoListingDefaults.ticker);
  const [price, setPrice] = useState(server ? '' : demoListingDefaults.price);
  const [quantity, setQuantity] = useState(server ? '' : demoListingDefaults.quantity);
  const [reason, setReason] = useState('');
  const reasonError = reasonLengthError(reason);
  const [stage, setStage] = useState<Stage>('edit');
  const [error, setError] = useState('');
  const [decision, setDecision] = useState<'approved' | 'rejected'>('approved');
  const inFlight = useRef(false);
  const request = useRef('');
  const reviewRevision = useRef(0);
  const approveButton = useRef<HTMLButtonElement>(null);
  const rejectButton = useRef<HTMLButtonElement>(null);
  const previousStage = useRef<Stage>('edit');
  const {terms, errors} = validateListingTerms(ticker, price, quantity);
  const demoInput = !server && terms && application ? demoApproval(application.id, terms) : undefined;
  const valid = server ? terms !== undefined && application?.managementVerification === 'verified' : Boolean(demoInput);
  const done = (): void => { void navigate('/admin/listings'); };
  const backDisabled = stage === 'pending' || stage === 'unknown' || Boolean(application?.processing);
  useScreenBackDisabled(initiallyAllowed && backDisabled);
  useEffect(() => {
    const rejected = stage === 'reject' || stage === 'result' && decision === 'rejected' || stage === 'edit' && application?.status === 'rejected';
    const initial = stage === 'edit' && application?.status === 'pending' && !application.processing;
    onHeaderChange(initial ? {title: 'BOTX', brand: 'Заявка на листинг'} : {title: rejected ? 'Модерация' : 'Листинг', brand: 'BOTX'});
  }, [stage, decision, application?.status, application?.processing, onHeaderChange]);
  useEffect(() => {
    if (stage === 'edit' && previousStage.current === 'confirm') approveButton.current?.focus();
    if (stage === 'edit' && previousStage.current === 'reject') rejectButton.current?.focus();
    previousStage.current = stage;
  }, [stage]);
  useEffect(() => {
    backRef.current = (): void => {
      if (backDisabled) return;
      if (stage === 'confirm' || stage === 'reject') { setError(''); setStage('edit'); }
      else void navigate('/admin/listings', {replace: true});
    };
    return () => { backRef.current = undefined; };
  }, [stage, navigate, backRef, backDisabled]);
  async function submit(kind: 'approved' | 'rejected'): Promise<void> {
    if (!application || inFlight.current || (kind === 'approved' && !valid)) return;
    inFlight.current = true;
    setDecision(kind);
    setError('');
    setStage('pending');
    const requestId = crypto.randomUUID();
    request.current = requestId;
    if (server) {
      try {
        if (kind === 'approved' && terms) {
          const {ticker, basePriceMinor, issuedQuantity} = terms;
          await props.send({decision: 'approve', ticker, basePriceMinor, issuedQuantity}, requestId);
        } else {
          await props.send({decision: 'reject', reason: reason.trim()}, requestId);
        }
      } catch (failure) {
        inFlight.current = false;
        setError(listingMessage(failure));
        setStage(kind === 'approved' ? 'confirm' : 'reject');
      }
      return;
    }
    const result = await (kind === 'approved' && demoInput
      ? props.source.approveListing(application.id, demoInput, requestId, reviewRevision.current)
      : props.source.rejectListing(application.id, reason, requestId, reviewRevision.current))
      .catch(() => ({ok: false as const, reason: 'unknown' as const}));
    inFlight.current = false;
    if (result.ok) setStage('result');
    else if (result.reason === 'unknown') setStage('unknown');
    else {
      setError(result.reason === 'conflict' ? 'Заявка изменилась. Вернитесь к списку и проверьте актуальные данные.'
        : result.reason === 'denied' ? 'Недостаточно прав для решения.' : 'Не удалось сохранить решение. Попробуйте ещё раз.');
      setStage(kind === 'approved' ? 'confirm' : 'reject');
    }
  }
  if (!initiallyAllowed) return <section className={styles.page}><h1>Недостаточно прав</h1><Button onClick={() => void navigate('/admin')}>К администрированию</Button></section>;
  if (!application) return <section key={stage} className={styles.page}><h1>Заявка не найдена</h1><Button onClick={done}>К заявкам</Button></section>;
  if (!server && (stage === 'result' || application.status !== 'pending' && stage === 'edit')) {
    const actual = application.status === 'pending' ? decision : application.status === 'listed' ? 'approved'
      : application.status === 'approved' ? 'awaiting-market' : application.status;
    return (
      <section key={stage} className={styles.page}>
        <div className={styles.result}>
          <span className={styles.resultIcon + ' ' + (actual === 'rejected' ? styles.resultIconRejected : '')}>
            <Icon name={actual === 'rejected' ? 'x' : 'check'} />
          </span>
          <h1>{actual === 'approved' ? 'Бот размещён' : actual === 'awaiting-market' ? 'Заявка одобрена' : actual === 'revision' ? 'Заявка на доработке' : 'Заявка отклонена'}</h1>
          <p>{actual === 'approved' ? application.name + ' доступен на бирже.' : actual === 'awaiting-market' ? 'Торги ещё не открыты.' : actual === 'revision' ? application.reason : 'Причина сохранена. Акции не выпущены.'}</p>
        </div>
        <div className={styles.card}>
          <div className={styles.row}>
            <span>Статус</span><span className={actual === 'approved' || actual === 'awaiting-market' ? styles.success : actual === 'revision' ? styles.muted : styles.error}>
              {actual === 'approved' ? 'Размещён' : actual === 'awaiting-market' ? 'Одобрена' : actual === 'revision' ? 'На доработке' : 'Отклонена'}
            </span>
          </div>
          {actual === 'approved' && application.input && <>
            <div className={styles.row}><span>Начальная цена</span><span>{formatBc(application.input.price)}</span></div>
            <div className={styles.row}><span>Выпущено</span><span>{application.input.quantity.toLocaleString('ru-RU')} шт.</span></div>
          </>}
        </div>
        <Button onClick={done}>К заявкам</Button>
      </section>
    );
  }
  if (stage === 'pending' || application.processing && stage === 'edit') return (
    <section key={stage} className={styles.page} aria-live="polite">
      <header><h1>{server ? 'Сохраняем решение' : 'Размещаем акции'}</h1><p>{application.name}</p></header>
      <div className={styles.card}><strong>Операция выполняется</strong><p>Дождитесь завершения операции.</p></div>
      <Button busy>{server ? 'Сохраняем…' : 'Размещаем...'}</Button>
    </section>
  );
  if (!server && stage === 'unknown') return (
    <section key={stage} className={styles.page} aria-live="polite">
      <header><h1>Проверяем решение</h1><p>Результат пока неизвестен.</p></header>
      <Button onClick={() => {
        const current = props.source.getListingApplications().find((item) => item.id === application.id && item.requestId === request.current);
        if (current && current.status !== 'pending') setStage('result');
        else setError('Результат пока неизвестен. Проверьте статус позже.');
      }}>Проверить статус</Button>
      {error && <p role="status">{error}</p>}
    </section>
  );
  const failure = error && <p role="alert">{error}</p>;
  const refresh = server && error && <Button onClick={props.reload}>Обновить заявку</Button>;
  if (stage === 'confirm' && terms) return (
    <section key={stage} className={styles.page}>
      <header><h1>Подтвердить листинг</h1><p>{application.name} / {application.username}</p></header>
      <div className={styles.card}>
        {server ? <MarketRows terms={terms} /> : demoInput && <>
          <div className={styles.row}><span>Тикер</span><span>{terms.ticker}</span></div>
          <div className={styles.row}><span>Начальная цена</span><span>{formatBc(demoInput.price)}</span></div>
          <div className={styles.row}><span>Выпуск</span><span>{demoInput.quantity.toLocaleString('ru-RU')} шт.</span></div>
          <div className={styles.row}><span>Капитализация</span><span>{formatBc(demoInput.price * demoInput.quantity)}</span></div>
        </>}
      </div>
      <div className={styles.card}>
        <strong className={styles.warning}>Проверьте параметры</strong>
        <p>{server ? 'Весь выпуск поступит в резерв. Торги останутся закрыты.' : 'После размещения откроются торги.'}</p>
      </div>
      {failure}
      {refresh || <Button onClick={() => void submit('approved')}>{server ? 'Выпустить акции в резерв' : 'Разместить акции'}</Button>}
      <Button variant="secondary" onClick={() => backRef.current?.()}>Назад к заявке</Button>
    </section>
  );
  if (stage === 'reject') return (
    <section key={stage} className={styles.page}>
      <header><h1>Отклонить заявку</h1><p>{application.name}</p></header>
      <div className={styles.card}>
        <label htmlFor="reason">Причина отказа</label>
        <input id="reason" aria-invalid={Boolean(reasonError)} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Не удалось подтвердить управление ботом." />
        {!reason.trim() && <p>Укажите причину отказа.</p>}
        {reasonError && <span role="alert" className={styles.error}>{reasonError}</span>}
      </div>
      <div className={styles.card}>
        <strong className={styles.warning}>Заявитель увидит причину</strong>
        <p>{server ? 'После отказа владелец сможет создать новую заявку.' : 'После исправления замечаний заявку можно отправить повторно.'}</p>
      </div>
      {failure}
      {refresh || <Button disabled={!reason.trim() || Boolean(reasonError)} onClick={() => void submit('rejected')}>Отклонить заявку</Button>}
      <Button variant="secondary" onClick={() => backRef.current?.()}>Отмена</Button>
    </section>
  );
  const begin = (next: Stage): void => {
    if (typeof application.revision === 'number') reviewRevision.current = application.revision;
    setStage(next);
  };
  return (
    <section key={stage} className={styles.page}>
      <header><h1>{application.name}</h1><p>{application.username}</p></header>
      <div className={styles.card}>
        <div className={styles.row}><span>Управление ботом</span><span className={styles.success}>Подтверждено</span></div>
      </div>
      {server && <details className={styles.history}><summary>Данные заявки</summary><ListingFacts record={props.record} /></details>}
      <label>Тикер<span className={styles.input}>
        <input value={ticker} onChange={(event) => setTicker(server ? event.target.value : event.target.value.toUpperCase())}
          aria-invalid={Boolean(errors.ticker)} />
      </span></label>
      {errors.ticker && <span role="alert" className={styles.error}>{errors.ticker}</span>}
      <label>{server ? 'Базовая цена акции' : 'Начальная цена акции'}<span className={styles.input}>
        <input inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} aria-invalid={Boolean(errors.price)} />
        <span className={styles.unit}>BC</span>
      </span></label>
      {errors.price && <span role="alert" className={styles.error}>{errors.price}</span>}
      <label>Количество акций<span className={styles.input}>
        <input inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value)} aria-invalid={Boolean(errors.quantity)} />
        <span className={styles.unit}>шт.</span>
      </span></label>
      {errors.quantity && <span role="alert" className={styles.error}>{errors.quantity}</span>}
      {errors.capital && <span role="alert" className={styles.error}>{errors.capital}</span>}
      {!server && terms && !demoInput && <p role="alert">{terms.ticker !== demoListingDefaults.ticker
        ? `Для этой заявки доступен тикер ${demoListingDefaults.ticker}.` : 'Уменьшите цену или количество акций.'}</p>}
      <div className={styles.card}>
        <span>{server ? 'Базовая капитализация' : 'Начальная капитализация'}</span>
        <h1>{server && terms ? bc(terms.baseCapitalizationMinor) : demoInput ? formatBc(demoInput.price * demoInput.quantity) : '— BC'}</h1>
      </div>
      <Button ref={approveButton} disabled={!valid} onClick={() => begin('confirm')}>Одобрить листинг</Button>
      <Button ref={rejectButton} variant="secondary" onClick={() => begin('reject')}>Отклонить заявку</Button>
      <Button variant="secondary" onClick={() => void navigate('/admin/listings/' + encodeURIComponent(application.id) + '/return')}>Вернуть на доработку</Button>
      {server && <ListingHistory record={props.record} />}
    </section>
  );
}
