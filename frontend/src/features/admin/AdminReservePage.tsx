import type {Preview, Receipt} from '../../shared/data/economy-client';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {useAdminCommand} from './useAdminCommand';
import {AuditDetail, operationAuditPath} from './AdminAuditPage';
import {MintTarget} from './AdminMintPage';
import {AdjustmentDirection} from './AdminAdjustmentPage';
import {parseSetting} from './EconomySettingsForm';
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, Navigate, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import type {AdminMintReceipt} from '../../shared/data/admin-contracts';
import {parseTransferAmount} from '../../shared/data/wallet-operations';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {formatBc} from '../../shared/ui/market';
import {Icon} from '../../shared/ui/Icon';
import styles from './AdminInitialBalancePage.module.css';
import view from './AdminExchangeReview.module.css';

interface Props {source: AppDataSource; snapshot: AppSnapshot; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
type Step = 'overview' | 'edit' | 'confirm' | 'success' | 'failure';
const PROCESSING_DISPLAY_MS = 350;
export function AdminReservePage({source, snapshot, backRef, onPendingChange}: Props): ReactElement {
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('overview');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [receipt, setReceipt] = useState<AdminMintReceipt | null>(null);
  const [revision, setRevision] = useState(0);
  const busy = useRef(false);
  const request = useRef<string | undefined>(undefined);
  const setup = source.getReserveSetup();
  const economy = source.getEconomyView();
  const latestReserveEvent = snapshot.admin.auditStatus === 'ready' ? snapshot.admin.auditEvents.filter((event) => ['reserve-setup', 'emission', 'adjustment'].includes(event.action)).reduce<typeof snapshot.admin.auditEvents[number] | undefined>((latest, event) => !latest || event.time > latest.time ? event : latest, undefined) : undefined;
  const operation = setup.ok && setup.setup ? source.getAdminFinancialOperation(setup.setup.requestId) : undefined;
  const value = parseTransferAmount(amount.replace(/\s/g, ''));
  const home = (): void => { void navigate('/admin/settings', {state: {transition: 'back'}}); };
  const back = (): void => { if (busy.current) return; if (step === 'confirm') setStep('edit'); else if (step === 'edit' || step === 'success' || step === 'failure') setStep('overview'); else home(); };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const proceed = (): void => {
    if (value === null || !reason.trim() || !economy.ok || snapshot.accountRevision === undefined || !Number.isSafeInteger(economy.view.systemWalletMinor + value) || !Number.isSafeInteger(economy.view.totalSupplyMinor + value)) { setError('Укажите допустимую сумму и причину.'); return; }
    setRevision(snapshot.accountRevision); setError(''); request.current = undefined; setStep('confirm');
  };
  const submit = async (): Promise<void> => {
    if (busy.current || value === null) return;
    busy.current = true; setPending(true); onPendingChange(true); request.current ??= crypto.randomUUID();
    const [result] = await Promise.all([source.setupReserve({amountMinor: value, reason, expectedRevision: revision, requestId: request.current}), new Promise<void>((resolve) => window.setTimeout(resolve, PROCESSING_DISPLAY_MS))]);
    busy.current = false; setPending(false); onPendingChange(false);
    if (result.status === 'confirmed') { setReceipt(result.receipt); setStep('success'); }
    else if (result.status === 'unknown') setStep('overview');
    else if ('reason' in result && result.reason === 'rejected') { request.current = undefined; setStep('failure'); }
    else { setError(result.status === 'blocked' ? 'Сначала проверьте предыдущую операцию.' : 'reason' in result && result.reason === 'conflict' ? 'Данные изменились. Проверьте сумму и повторите.' : 'Не удалось создать резерв. Проверьте данные и повторите.'); request.current = undefined; setStep('edit'); }
  };
  const check = async (): Promise<void> => {
    if (!setup.ok || !setup.setup || busy.current) return;
    busy.current = true; setChecking(true); setPending(true); onPendingChange(true);
    const result = await source.checkAdminFinancialOperation(setup.setup.requestId);
    busy.current = false; setChecking(false); setPending(false); onPendingChange(false);
    if (result.status === 'confirmed') { setReceipt(result.receipt); setError(''); setStep('success'); } else setError('Не удалось проверить статус операции.');
  };
  if (!setup.ok && setup.reason === 'unknown' && economy.ok) return <section className={styles.page}><h1>Системный резерв</h1><p className={styles.caption}>Доступно</p><h2>{formatBc(economy.view.systemWalletMinor)}</h2><p role="status">Начальный резерв неизвестен. Проверьте историю операций.</p><Link className={styles.row} to="/admin/economy/mint" state={{fromReserve: true}}><span>Пополнить резерв <Icon name="chevron-right" /></span></Link><Link className={styles.row} to="/admin/users" state={{fromReserve: true}}><span>Корректировка <Icon name="chevron-right" /></span></Link><Link className={styles.row} to="/admin/audit" state={{fromReserve: true}}><span>История резерва <Icon name="chevron-right" /></span>{latestReserveEvent && <small>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'}).format(latestReserveEvent.time)}</small>}</Link></section>;
  if (!setup.ok || !economy.ok || operation?.status === 'rejected' || operation?.status === 'blocked') return <section className={styles.page}><h1>Резерв BC</h1><p role="alert">Не удалось загрузить резерв или операцию.</p><Button onClick={home}>Назад</Button></section>;
  return <section className={`${styles.page} ${view.page}`}>
    {pending ? <><h1>{checking ? 'Проверяем статус' : 'Создаём резерв'}</h1>{checking ? <p role="status">Проверяем результат операции…</p> : <Card className={styles.card ?? ''}><strong>Начальный резерв</strong><div className={styles.pair}><span>Сумма</span><strong>{value === null ? '—' : formatBc(value)}</strong></div><div className={styles.pair}><span>Получатель</span><strong>BOTX</strong></div></Card>}<Button busy>{checking ? 'Проверяем…' : 'Создаём…'}</Button></> : operation?.status === 'unknown' ? <><h1>Проверяем резерв</h1><p>Результат ещё не известен. Проверьте статус перед повтором.</p><Card className={styles.card ?? ''}><strong>Создание резерва</strong><div className={styles.pair}><span>Сумма</span><strong>{formatBc(operation.receipt.input.amountMinor)}</strong></div><div className={styles.pair}><span>Получатель</span><strong>BOTX</strong></div></Card>{error && <p role="alert">{error}</p>}<div className={view.actions}><Button busy={pending} onClick={() => { void check(); }}>Проверить статус</Button><Button variant="secondary" onClick={home}>К настройкам</Button></div></> : <>
      {step === 'overview' && setup.setup && <><h1>Системный резерв</h1><p className={styles.caption}>Доступно</p><h2>{formatBc(economy.view.systemWalletMinor)}</h2>{snapshot.admin.initialBalance && economy.view.systemWalletMinor < snapshot.admin.initialBalance.amountMinor && <p role="status" className={styles.error}>Не хватает {formatBc(snapshot.admin.initialBalance.amountMinor - economy.view.systemWalletMinor)} для стартового начисления.</p>}<Card className={styles.card ?? ''}><strong>{snapshot.admin.initialBalance && economy.view.systemWalletMinor < snapshot.admin.initialBalance.amountMinor ? 'Начисление' : 'Резерв BC'}</strong>{snapshot.admin.initialBalance && economy.view.systemWalletMinor < snapshot.admin.initialBalance.amountMinor ? <><div className={styles.pair}><span>Стартовый баланс</span><strong>{formatBc(snapshot.admin.initialBalance.amountMinor)}</strong></div><div className={styles.pair}><span>Не хватает</span><strong>{formatBc(snapshot.admin.initialBalance.amountMinor - economy.view.systemWalletMinor)}</strong></div></> : <><div className={styles.pair}><span>Начальный резерв</span><strong>{formatBc(setup.setup.initialReserveMinor)}</strong></div><div className={styles.pair}><span>Состояние</span><strong>Настроен</strong></div>{snapshot.admin.initialBalance && <div className={styles.pair}><span>Стартовое начисление</span><strong>{formatBc(snapshot.admin.initialBalance.amountMinor)}</strong></div>}</>}</Card>{snapshot.admin.initialBalance && economy.view.systemWalletMinor < snapshot.admin.initialBalance.amountMinor ? <><div className={view.actions}><Link className={view.primaryLink} to="/admin/economy/mint" state={{fromReserve: true}}>Пополнить резерв</Link><Link className={view.secondaryLink} to="/admin/audit" state={{fromReserve: true}}>История резерва</Link></div><Link className={styles.row} to="/admin/users" state={{fromReserve: true}}><span>Корректировка <Icon name="chevron-right" /></span></Link></> : <><Link className={styles.row} to="/admin/economy/mint" state={{fromReserve: true}}><span>Пополнить резерв <Icon name="chevron-right" /></span></Link><Link className={styles.row} to="/admin/users" state={{fromReserve: true}}><span>Корректировка <Icon name="chevron-right" /></span></Link><Link className={styles.row} to="/admin/audit" state={{fromReserve: true}}><span>История резерва <Icon name="chevron-right" /></span>{latestReserveEvent && <small>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'}).format(latestReserveEvent.time)}</small>}</Link><Card className={styles.card ?? ''}><div className={styles.pair}><span>BC в обращении</span><strong>{formatBc(economy.view.totalSupplyMinor)}</strong></div></Card></>}</>}
      {(step === 'edit' || step === 'overview' && !setup.setup) && <><h1>Системный резерв</h1><p className={view.warning}>Не настроен</p>{!amount && !reason && <p>Укажите сумму для запуска денежных операций.</p>}<label className={styles.label}>Начальный резерв<div className={styles.input}><input aria-label="Сумма" inputMode="decimal" placeholder="0" value={amount} onChange={(event) => { setAmount(event.target.value); setError(''); }} /><span>BC</span></div></label><label className={styles.label}>Причина<textarea className={view.noResize} placeholder="Укажите причину" value={reason} onChange={(event) => { setReason(event.target.value); setError(''); }} /></label>{error && <p role="alert">{error}</p>}<div className={view.actions}><Button disabled={value === null || !reason.trim()} onClick={proceed}>{value === null || !reason.trim() ? 'Создать резерв' : 'Продолжить'}</Button><Button variant="secondary" onClick={back}>Назад</Button></div></>}
      {step === 'confirm' && value !== null && <><h1>Создать резерв</h1><Card className={styles.card ?? ''}><strong>Начальный резерв</strong><div className={styles.pair}><span>Сумма</span><strong>{formatBc(value)}</strong></div><div className={styles.pair}><span>Получатель</span><strong>BOTX</strong></div><div className={styles.pair}><span>Причина</span><strong>{reason.trim()}</strong></div></Card><p>Будут выпущены {formatBc(value)}.</p><div className={view.actions}><Button busy={pending} onClick={() => { void submit(); }}>Создать резерв</Button><Button variant="secondary" disabled={pending} onClick={back}>Изменить сумму</Button></div></>}
      {step === 'failure' && <><h1>Резерв не создан</h1><p role="alert" className={styles.error}>Не удалось выпустить BC.</p><Card className={styles.card ?? ''}><strong>Начальный резерв</strong><div className={styles.pair}><span>Сумма</span><strong>{value === null ? '—' : formatBc(value)}</strong></div><div className={styles.pair}><span>Статус</span><strong>Не выполнено</strong></div></Card><div className={view.actions}><Button onClick={() => setStep('edit')}>Повторить</Button><Button variant="secondary" onClick={home}>К настройкам</Button></div></>}
      {step === 'success' && <><h1>Резерв создан</h1><p className={styles.caption}>Доступно</p><h2>{formatBc(economy.view.systemWalletMinor)}</h2>{receipt && <Card className={styles.card ?? ''}><strong>Операция</strong><div className={styles.pair}><span>Выпуск</span><strong>{formatBc(receipt.input.amountMinor)}</strong></div><div className={styles.pair}><span>Время</span><strong>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(receipt.createdAt)}</strong></div>{snapshot.admin.auditEvents.find((event) => event.requestId === receipt.requestId) && <div className={styles.pair}><span>Администратор</span><strong>{snapshot.admin.auditEvents.find((event) => event.requestId === receipt.requestId)?.actorName}</strong></div>}</Card>}<div className={view.actions}><Button onClick={() => setStep('overview')}>К резерву</Button><Button variant="secondary" onClick={() => { void navigate('/admin/audit', {state: {fromReserve: true}}); }}>История изменений</Button></div></>}
    </>}
  </section>;
}

const refusals: Record<string, string> = {
  stale: 'Условия изменились. Проверьте расчёт заново.',
  not_configured: 'Сначала настройте резерв.',
  issuance_disabled: 'Выпуск на этот тип счёта не разрешён.',
  invalid_target: 'Счёт не найден.',
  insufficient_funds: 'Недостаточно доступных BC.',
  already_configured: 'Начальный резерв уже создан.',
  overflow: 'Превышен допустимый размер суммы.',
};
const financeTitles = {reserve: 'Начальный резерв', issuance: 'Эмиссия BC', adjust: 'Корректировка'};
export function TreasuryForm({
  source,
  kind,
}: {
  source: ServerSource;
  kind: keyof typeof financeTitles;
}): ReactElement {
  const {userId} = useParams();
  const [params] = useSearchParams();
  const [target, setTarget] = useState(kind === 'adjust' ? 'user' : 'system');
  const [owner, setOwner] = useState(userId ?? '');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [debit, setDebit] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState<Receipt>();
  const {busy, pending, send} = useAdminCommand(source, (result): void => {
    if (result.status === 'confirmed') {
      setDone(result);
    } else {
      setPreview(undefined);
      setError(refusals[result.code ?? ''] ?? 'Операция отклонена.');
    }
  });
  const navigate = useNavigate();
  const value = parseSetting('bc', amount);
  const valid =
    value &&
    reason.trim() &&
    (target === 'system' || /^[1-9]\d*$/.test(owner)) &&
    (kind === 'reserve' || value !== '0');
  const order = {
    kind,
    target,
    ownerId: target === 'system' ? '0' : owner,
    amountMinor: (debit ? '-' : '') + value,
  };
  async function submit(): Promise<void> {
    if (!valid || busy || pending || loading) return;
    setError('');
    setLoading(true);
    try {
      if (!preview) {
        const result = await source.api.request<Preview>('/admin/economy/preview', 'POST', order);
        if (result.code) setError(refusals[result.code] ?? 'Операция недоступна.');
        else setPreview(result);
        return;
      }
      const path = kind === 'adjust' ? 'adjustments' : kind;
      await send('/admin/economy/' + path, {
        ...order,
        confirmed: true,
        reason,
        confirmation: preview.confirmation,
      });
    } catch {
      if (!source.snapshot().pending) setPreview(undefined);
      setError(
        source.snapshot().pending
          ? 'Проверьте результат перед новой операцией.'
          : 'Проверьте сумму, счёт и доступность сервера.',
      );
    } finally {
      setLoading(false);
    }
  }
  // An audit opened from this receipt keeps the original confirmed amounts in memory.
  const audit = params.get('audit');
  if (audit) {
    if (audit === done?.operationId && preview) {
      return <AuditDetail source={source} operationId={audit} fromReceipt={{
        reserveAfterMinor: preview.reserveAfterMinor, supplyAfterMinor: preview.supplyAfterMinor,
      }} />;
    }
    return <Navigate replace to={operationAuditPath(kind, audit)} />;
  }
  if (done?.operationId && preview)
    return (
      <section className={styles.page}>
        <h1>Операция №{done.operationId} выполнена</h1>
        <div className={styles.state}>
          <span className={`${styles.symbol} ${styles.success}`}><Icon name="check" /></span>
          <h2>{financeTitles[kind]} · {bc(order.amountMinor)}</h2>
        </div>
        <Card className={styles.card ?? ''}>
          <strong>Квитанция</strong>
          {done.feeMinor && <p>Комиссия · {bc(done.feeMinor)}</p>}
          <p>Системный кошелёк · {bc(preview.reserveAfterMinor)}</p>
          {target !== 'system' && <p>{target === 'bot' ? 'Бот' : 'Игрок'} №{owner} · {bc(preview.targetAfterMinor)}</p>}
          <p>BC в обращении · {bc(preview.supplyAfterMinor)}</p>
          <p>Администратор №{source.snapshot().user?.id}</p>
          <p>Причина · {reason}</p>
          {done.createdAt && <p>Время · {new Date(done.createdAt).toLocaleString('ru-RU')}</p>}
        </Card>
        <Link className={view.primaryLink} to={'?audit=' + done.operationId} state={{fromReceipt: true}}>Событие аудита</Link>
        <Button variant="secondary" onClick={() => void navigate('/admin/economy')}>К обзору экономики</Button>
        <Button variant="secondary" onClick={() => void navigate('/admin/audit')}>
          Журнал аудита
        </Button>
      </section>
    );
  return (
    <div className={styles.page}>
      <h1>{financeTitles[kind]}</h1>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {preview ? (
        <Card className={styles.card ?? ''}>
          <strong>
            {target === 'system' ? 'Системный резерв' : (target === 'user' ? 'Игрок №' : 'Бот №') + owner} ·{' '}
            {bc(order.amountMinor)}
          </strong>
          {target !== 'system' && (
            <p>
              Счёт · {bc(preview.targetBeforeMinor)} → {bc(preview.targetAfterMinor)}
            </p>
          )}
          <p>
            Резерв · {bc(preview.reserveMinor)} → {bc(preview.reserveAfterMinor)}
          </p>
          <p>
            Выпуск · {bc(preview.supplyMinor)} → {bc(preview.supplyAfterMinor)}
          </p>
          <p>Причина · {reason}</p>
          <Button variant="secondary" disabled={loading || busy || pending} onClick={() => setPreview(undefined)}>
            Отмена
          </Button>
        </Card>
      ) : (
        <fieldset
          disabled={loading || busy}
          style={{display: 'grid', gap: 16, border: 0, padding: 0, minWidth: 0}}
        >
          {kind === 'issuance' && <MintTarget value={target} onChange={setTarget} />}
          {kind === 'adjust' && (
            <>
              <AdjustmentDirection debit={debit} onChange={setDebit} />
              <label className={styles.label}>
                Счёт
                <select
                  className={styles.row}
                  value={target}
                  onChange={(e) => {
                    setTarget(e.target.value);
                    setOwner('');
                  }}
                >
                  <option value="user">Игрок</option>
                  <option value="bot">Бот</option>
                </select>
              </label>
            </>
          )}
          {target !== 'system' && (
            <label className={styles.label}>
              ID в BOTX
              <input inputMode="numeric" value={owner} onChange={(e) => setOwner(e.target.value)} />
            </label>
          )}
          <label className={styles.label}>
            Сумма, BC
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className={styles.label}>
            Причина
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </fieldset>
      )}
      <Button disabled={!valid || pending} busy={loading || busy} onClick={() => void submit()}>
        {preview ? 'Подтвердить' : 'Проверить операцию'}
      </Button>
    </div>
  );
}
