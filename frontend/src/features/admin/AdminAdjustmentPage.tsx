
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AdminAdjustmentReceipt} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot, PendingFinancialOperation} from '../../shared/data/contracts';
import {parseTransferAmount} from '../../shared/data/wallet-operations';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import styles from './AdminAdjustmentPage.module.css';
import form from './AdminInitialBalancePage.module.css';

interface Props {snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
type Step = 'edit' | 'confirm' | 'processing' | 'funds';
const RESPONSE_DISPLAY_MS = 350;
function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}
function time(value: number): string {
  return new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(value).replace(' в ', ', ');
}
export function AdminAdjustmentPage({snapshot, source, backRef, onPendingChange}: Props): ReactElement {
  const {userId, operationId} = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('edit');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [validated, setValidated] = useState(false);
  const [message, setMessage] = useState('');
  const [blocker, setBlocker] = useState<PendingFinancialOperation>();
  const [pending, setPending] = useState(false);
  const [revealing, setRevealing] = useState(Boolean(location.state?.processing));
  const [revision, setRevision] = useState(snapshot.accountRevision ?? 0);
  const [shortage, setShortage] = useState(0);
  const busy = useRef(false);
  const active = useRef(true);
  const request = useRef<string | undefined>(undefined);
  const amountRef = useRef<HTMLInputElement>(null);
  const economy = source.getEconomyView();
  const identity = userId ? source.getAdminIdentity('user', userId) : undefined;
  const value = parseTransferAmount(amount.replace(/\s/g, ''));
  const result = operationId ? source.getAdminFinancialOperation(operationId) : undefined;
  const receipt = result && (result.status === 'confirmed' || result.status === 'unknown') && 'recipientBeforeMinor' in result.receipt ? result.receipt as AdminAdjustmentReceipt : undefined;
  const audit = Boolean(receipt && result?.status === 'confirmed' && new URLSearchParams(location.search).get('view') === 'audit');
  const event = receipt ? snapshot.admin.auditEvents.find((item) => item.id === receipt.number && item.requestId === receipt.requestId && item.action === 'adjustment') : undefined;
  const missing = value !== null && economy.ok ? Math.max(0, value - economy.view.systemWalletMinor) : 0;
  useEffect(() => {
    if (!operationId || !location.state?.processing) return;
    onPendingChange(true);
    const timer = window.setTimeout(() => { setRevealing(false); onPendingChange(false); }, RESPONSE_DISPLAY_MS);
    return () => { window.clearTimeout(timer); onPendingChange(false); };
  }, [operationId, location.state?.processing, onPendingChange]);
  useEffect(() => { active.current = true; return () => { active.current = false; onPendingChange(false); }; }, [onPendingChange]);
  const home = (): void => { void navigate('/admin', {state: {transition: 'back'}}); };
  const edit = (): void => { setStep('edit'); setMessage(''); };
  const back = (): void => {
    if (busy.current || revealing) return;
    if (audit && operationId) { void navigate(`/admin/adjustments/${encodeURIComponent(operationId)}`, {replace: true, state: {transition: 'back'}}); return; }
    if (operationId) { home(); return; }
    if (step === 'confirm' || step === 'funds') { edit(); return; }
    void navigate(`/admin/users/${encodeURIComponent(userId ?? '')}`, {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const proceed = (): void => {
    setValidated(true);
    if (value === null || !reason.trim() || !economy.ok || !identity?.ok || missing) return;
    if (!Number.isSafeInteger((identity.identity.availableMinor ?? 0) + value)) { setMessage('Сумма слишком велика.'); return; }
    setRevision(snapshot.accountRevision ?? 0); setMessage(''); request.current = undefined; setStep('confirm');
  };
  const submit = async (): Promise<void> => {
    if (busy.current || value === null || !userId) return;
    busy.current = true; setPending(true); onPendingChange(true); setStep('processing');
    request.current ??= crypto.randomUUID();
    let outcome: Awaited<ReturnType<AppDataSource['adjustUserBalance']>>;
    try { outcome = await source.adjustUserBalance({recipientId: userId, amountMinor: value, reason, expectedRevision: revision, requestId: request.current}); }
    catch {
      if (active.current) { busy.current = false; setPending(false); onPendingChange(false); setMessage('Не удалось сохранить операцию. Попробуйте снова.'); setStep('edit'); }
      return;
    }
    if (!active.current) return;
    busy.current = false; setPending(false);
    if ('receipt' in outcome) { setRevealing(true); void navigate(`/admin/adjustments/${encodeURIComponent(outcome.receipt.requestId)}`, {replace: true, state: {processing: true}}); return; }
    onPendingChange(false);
    if (outcome.status === 'blocked') { setBlocker(outcome.blocker); setMessage('Сначала проверьте результат предыдущей операции.'); setStep('edit'); request.current = undefined; return; }
    if (outcome.reason === 'funds') { setShortage(outcome.shortageMinor); setStep('funds'); request.current = undefined; return; }
    setMessage(outcome.reason === 'denied' ? 'Недостаточно прав для корректировки.' : outcome.reason === 'conflict' ? 'Данные изменились. Проверьте сумму и повторите.' : outcome.reason === 'invalid' ? 'Проверьте сумму и причину.' : 'Не удалось сохранить операцию. Попробуйте снова.');
    request.current = undefined; setStep('edit');
  };
  const check = async (): Promise<void> => {
    if (!operationId || busy.current) return;
    busy.current = true; setPending(true); onPendingChange(true);
    try {
      const outcome = await source.checkAdminFinancialOperation(operationId);
      if (active.current && outcome.status !== 'confirmed') setMessage(outcome.status === 'rejected' && outcome.reason === 'denied' ? 'Недостаточно прав для проверки.' : 'Не удалось проверить статус. Попробуйте снова.');
    } catch { if (active.current) setMessage('Не удалось проверить статус. Попробуйте снова.'); }
    finally { if (active.current) { busy.current = false; setPending(false); onPendingChange(false); } }
  };
  const openBlocker = async (): Promise<void> => {
    if (!blocker || busy.current) return;
    if (blocker.kind === 'adjustment' || blocker.kind === 'emission') {
      const found = source.getAdminFinancialOperation(blocker.id);
      if ('receipt' in found) { void navigate(blocker.kind === 'adjustment' ? `/admin/adjustments/${encodeURIComponent(blocker.id)}` : `/admin/economy/mint/${encodeURIComponent(blocker.id)}`); return; }
    }
    if (blocker.kind === 'transfer') {
      const found = await source.getTransfer(blocker.id);
      if (found && 'receipt' in found) { void navigate(`/transfers/${encodeURIComponent(blocker.id)}`); return; }
    }
    if (blocker.kind === 'reward') {
      const found = await source.getReward(blocker.id);
      if (found && 'receipt' in found) { void navigate(`/owner/bots/${encodeURIComponent(found.receipt.input.botId)}/rewards/${encodeURIComponent(blocker.id)}`); return; }
    }
    setMessage('Не удалось открыть предыдущую операцию.');
  };
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1><Button onClick={home}>К администрированию</Button></section>;
  if (operationId && !receipt) return <section className={styles.page}><h1>Операция недоступна</h1><p role="alert">{result?.status === 'rejected' && result.reason === 'storage' ? 'Не удалось загрузить операцию.' : 'Не удалось найти операцию.'}</p><Button onClick={home}>К администрированию</Button></section>;
  if (!operationId && (!identity?.ok || !identity.identity.walletId || identity.identity.availableMinor === undefined)) return <section className={styles.page}><h1>Получатель недоступен</h1><Button onClick={home}>К администрированию</Button></section>;
  const receiptIdentity = receipt ? source.getAdminIdentity('user', receipt.input.recipientId) : undefined;
  const recipient = identity?.ok ? identity.identity.name : receiptIdentity?.ok ? receiptIdentity.identity.name : receipt?.input.recipientId ?? '';
  const editFields = <><label className={styles.label}>Получатель<input value={recipient} readOnly /></label><label className={`${styles.label} ${styles.amountLabel}`}>Сумма<div className={styles.input}><input ref={amountRef} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={validated && value === null || missing > 0} /><span>BC</span></div></label>{missing > 0 && <p className={styles.error}>Не хватает {formatBc(missing)}</p>}{validated && value === null && <p className={styles.error}>Сумма должна быть больше нуля</p>}<label className={styles.label}>Причина<textarea value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={validated && !reason.trim()} /></label>{validated && !reason.trim() && <p className={styles.error}>Укажи причину корректировки</p>}</>;
  return <section key={operationId ? audit ? 'audit' : result?.status : step} className={`${styles.page} ${styles.forward}`}>
    {receipt && !revealing && audit && <><h1>Событие корректировки</h1>{event ? <Card className={styles.card ?? ''}><strong>{event.id}</strong><Pair label="Инициатор" value={event.actorName} /><Pair label="Время" value={time(event.time)} /><Pair label="Причина" value={event.reason} /><Pair label="Отправитель" value="Системный кошелёк" /><Pair label="Получатель" value={recipient} /><Pair label="Сумма" value={formatBc(receipt.input.amountMinor)} /><Pair label="Комиссия" value="0 BC" /><Pair label="Результат" value="Выполнено" /></Card> : <p role="alert">Событие аудита недоступно.</p>}<Button onClick={back}>К квитанции</Button></>}
    {receipt && !revealing && !audit && result?.status === 'confirmed' && <><h1>Корректировка выполнена</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.success}`}><Icon name="check" size={28} /></span><h2>Переведено {formatBc(receipt.input.amountMinor)}</h2><p>Получатель: {recipient}.</p></div><Card className={styles.card ?? ''}><strong>Квитанция</strong><Pair label="Операция" value={receipt.number} /><Pair label="Комиссия" value="0 BC" /><Pair label="Системный кошелёк" value={formatBc(receipt.walletAfterMinor)} /><Pair label={recipient} value={formatBc(receipt.recipientAfterMinor)} /><Pair label="BC в обращении" value={formatBc(receipt.supplyAfterMinor)} /><Pair label="Инициатор" value="Мария Иванова" /><Pair label="Причина" value={receipt.input.reason} /><Pair label="Время" value={time(receipt.createdAt)} /></Card><div className={styles.actions}><Button onClick={() => { void navigate('?view=audit'); }}>Событие аудита</Button><Button variant="secondary" onClick={home}>К администрированию</Button></div></>}
    {receipt && !revealing && result?.status === 'unknown' && <><h1>Проверяем корректировку</h1><div className={styles.state}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Ответ задерживается</h2><p>Сначала проверь результат уже отправленной операции.</p></div><Card className={styles.card ?? ''}><strong>Операция</strong><Pair label="Номер" value={receipt.number} /><Pair label="Сумма" value={formatBc(receipt.input.amountMinor)} /><Pair label="Отправитель" value="Системный кошелёк" /><Pair label="Получатель" value={recipient} /></Card>{message && <p role="alert" className={styles.error}>{message}</p>}<div className={styles.actions}><Button busy={pending} onClick={() => { void check(); }}>Проверить статус</Button><Button variant="secondary" onClick={home}>К администрированию</Button></div></>}
    {!operationId && step === 'edit' && <><h1>Корректировка баланса</h1>{economy.ok ? <Card className={styles.card ?? ''}><strong>{missing ? 'Отправитель' : `Перевод на счёт ${recipient}`}</strong><Pair label={missing ? 'Счёт' : 'Откуда'} value="Системный кошелёк" /><Pair label={missing ? 'Доступно' : 'Доступно отправителю'} value={formatBc(economy.view.systemWalletMinor)} />{!missing && <Pair label="Баланс получателя" value={formatBc(identity?.ok ? identity.identity.availableMinor ?? 0 : 0)} />}</Card> : <p role="alert">Не удалось загрузить данные экономики.</p>}{editFields}{message && <p role="alert" className={styles.error}>{message}</p>}{blocker && <Button variant="secondary" onClick={() => { void openBlocker(); }}>Проверить статус</Button>}<Button disabled={missing > 0 || !economy.ok} onClick={proceed}>Продолжить</Button>{missing > 0 && <Button variant="secondary" onClick={() => amountRef.current?.focus()}>Изменить сумму</Button>}{!economy.ok && <Button variant="secondary" onClick={() => { void source.reloadAdmin('economy'); }}>Повторить загрузку</Button>}</>}
    {!operationId && step === 'confirm' && economy.ok && value !== null && <><h1>Подтвердите перевод</h1><Card className={styles.card ?? ''}><strong>Корректировка</strong><Pair label="Откуда" value="Системный кошелёк" /><Pair label="Получатель" value={recipient} /><Pair label="Сумма" value={formatBc(value)} /><Pair label="Комиссия" value="0 BC" /><Pair label="Причина" value={reason.trim()} /><Pair label="Инициатор" value="Мария Иванова" /></Card><div className={styles.notice}><strong>После исполнения</strong><span>Системный кошелёк: {formatBc(economy.view.systemWalletMinor - value)}; {recipient}: {formatBc((identity?.ok ? identity.identity.availableMinor ?? 0 : 0) + value)}. Обращение не изменится.</span></div><div className={styles.actions}><Button onClick={() => { void submit(); }}>Перевести</Button><Button variant="secondary" onClick={edit}>Отменить</Button></div></>}
    {((!operationId && step === 'processing' && value !== null) || (operationId && receipt && revealing)) && <><h1>Выполняем перевод</h1><div role="status" className={styles.state}><span className={`${styles.symbol} ${styles.processing}`}><Icon name="history" size={28} /></span><h2>Переводим {formatBc(receipt?.input.amountMinor ?? value!)}</h2><p>{recipient}{receipt ? ` · ${receipt.number}` : ''}</p></div><Button busy>Выполняем…</Button></>}
    {!operationId && step === 'funds' && value !== null && <><h1>Недостаточно средств</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.negative}`}><Icon name="x" size={28} /></span><h2>Перевод не выполнен</h2><p>На системном счёте не хватает {formatBc(shortage)}.</p></div><Card className={styles.card ?? ''}><strong>Расчёт</strong><Pair label="Запрошено" value={formatBc(value)} /><Pair label="Доступно" value={formatBc(value - shortage)} /><Pair label="Списано" value="0 BC" /><Pair label="Комиссия" value="0 BC" /></Card><div className={styles.actions}><Button onClick={edit}>Изменить сумму</Button><Button variant="secondary" onClick={home}>К администрированию</Button></div></>}
  </section>;
}

export function AdjustmentDirection({
  debit,
  onChange,
}: {
  debit: boolean;
  onChange: (value: boolean) => void;
}): ReactElement {
  return (
    <label className={form.label}>
      Направление
      <select
        className={form.row}
        value={debit ? 'debit' : 'credit'}
        onChange={(event) => onChange(event.target.value === 'debit')}
      >
        <option value="credit">Из резерва на счёт</option>
        <option value="debit">Со счёта в резерв</option>
      </select>
    </label>
  );
}
