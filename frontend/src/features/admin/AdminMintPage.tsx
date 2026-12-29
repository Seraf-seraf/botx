
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AdminMintReceipt} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot, PendingFinancialOperation} from '../../shared/data/contracts';
import {parseTransferAmount} from '../../shared/data/wallet-operations';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import processingIcon from './mint-processing-history.svg';
import form from './AdminInitialBalancePage.module.css';
import styles from './AdminMintPage.module.css';

interface Props {snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
type Step = 'edit' | 'confirm' | 'processing' | 'failure';
const RESPONSE_DISPLAY_MS = 350;
function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}
function time(value: number): string {
  return new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(value).replace(' в ', ', ');
}
export function AdminMintPage({snapshot, source, backRef, onPendingChange}: Props): ReactElement {
  const {operationId} = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('edit');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [validated, setValidated] = useState(false);
  const [message, setMessage] = useState('');
  const [blocker, setBlocker] = useState<PendingFinancialOperation>();
  const [revealing, setRevealing] = useState(Boolean(location.state?.processing));
  const [pending, setPending] = useState(false);
  const [backwards, setBackwards] = useState(false);
  const [revision, setRevision] = useState(snapshot.accountRevision ?? 0);
  const busy = useRef(false);
  const active = useRef(true);
  const request = useRef<string | undefined>(undefined);
  const economy = source.getEconomyView();
  const value = parseTransferAmount(amount.replace(/\s/g, ''));
  const showErrors = validated && (value === null || !reason.trim());
  const result = operationId ? source.getAdminFinancialOperation(operationId) : undefined;
  const receipt = result && (result.status === 'confirmed' || result.status === 'unknown') ? result.receipt : undefined;
  const auditEvent = receipt ? snapshot.admin.auditEvents.find((event) => event.id === receipt.number && event.requestId === receipt.requestId) : undefined;
  const audit = Boolean(receipt && result?.status === 'confirmed' && new URLSearchParams(location.search).get('view') === 'audit');
  useEffect(() => {
    if (!operationId || !location.state?.processing) return;
    onPendingChange(true);
    const timer = window.setTimeout(() => { setRevealing(false); onPendingChange(false); }, RESPONSE_DISPLAY_MS);
    return () => { window.clearTimeout(timer); onPendingChange(false); };
  }, [operationId, location.state?.processing, onPendingChange]);
  const home = (): void => { void navigate('/admin', {state: {transition: 'back'}}); };
  const edit = (): void => { setBackwards(true); setStep('edit'); setMessage(''); };
  const back = (): void => {
    if (busy.current || revealing) return;
    if (audit && operationId) { void navigate(`/admin/economy/mint/${encodeURIComponent(operationId)}`, {replace: true, state: {transition: 'back'}}); return; }
    if (operationId) { home(); return; }
    if (step === 'confirm' || step === 'failure') { edit(); return; }
    void navigate(location.state?.fromReserve ? '/admin/settings/reserve' : '/admin/economy', {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  useEffect(() => { active.current = true; return () => { active.current = false; onPendingChange(false); }; }, [onPendingChange]);
  const proceed = (): void => {
    setValidated(true);
    if (value === null || !reason.trim() || !economy.ok) return;
    if (!Number.isSafeInteger(economy.view.systemWalletMinor + value) || !Number.isSafeInteger(economy.view.totalSupplyMinor + value)) { setMessage('Сумма слишком велика.'); return; }
    setMessage(''); setRevision(snapshot.accountRevision ?? 0); request.current = undefined; setBackwards(false); setStep('confirm');
  };
  const submit = async (): Promise<void> => {
    if (busy.current || value === null) return;
    busy.current = true; setPending(true); onPendingChange(true); setStep('processing');
    request.current ??= crypto.randomUUID();
    const outcome = await source.mintBc({amountMinor: value, reason, expectedRevision: revision, requestId: request.current});
    if (!active.current) return;
    busy.current = false; setPending(false);
    if ('receipt' in outcome) { setRevealing(true); void navigate(`/admin/economy/mint/${encodeURIComponent(outcome.receipt.requestId)}`, {replace: true, state: {processing: true}}); return; }
    onPendingChange(false);
    if (outcome.status === 'blocked') { setMessage('Сначала проверьте результат предыдущей операции.'); setBlocker(outcome.blocker); request.current = undefined; setStep('edit'); return; }
    if (outcome.reason === 'rejected') { setStep('failure'); return; }
    setMessage(outcome.reason === 'denied' ? 'Недостаточно прав для эмиссии.' : outcome.reason === 'conflict' ? 'Данные изменились. Проверьте сумму и повторите.' : outcome.reason === 'invalid' ? 'Проверьте сумму и причину.' : 'Не удалось сохранить операцию. Попробуйте снова.');
    request.current = undefined; setStep('edit');
  };
  const check = async (): Promise<void> => {
    if (!operationId || busy.current) return;
    busy.current = true; setPending(true); onPendingChange(true);
    const outcome = await source.checkAdminFinancialOperation(operationId);
    if (!active.current) return;
    busy.current = false; setPending(false); onPendingChange(false);
    if (outcome.status !== 'confirmed') setMessage(outcome.status === 'rejected' && outcome.reason === 'denied' ? 'Недостаточно прав для проверки.' : 'Не удалось проверить статус. Попробуйте снова.');
  };
  const retryEconomy = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true; setPending(true); onPendingChange(true);
    try {
      const result = await source.reloadAdmin('economy');
      if (active.current && result.ok) setMessage('');
    } catch {
      if (active.current) setMessage('Не удалось загрузить данные экономики.');
    } finally {
      if (active.current) { busy.current = false; setPending(false); onPendingChange(false); }
    }
  };
  const checkBlocker = async (): Promise<void> => {
    if (!blocker || busy.current) return;
    busy.current = true; setPending(true);
    try {
      if (blocker.kind === 'emission') {
        const found = source.getAdminFinancialOperation(blocker.id);
        if ('receipt' in found) { void navigate(`/admin/economy/mint/${encodeURIComponent(blocker.id)}`); return; }
        if ('reason' in found && (found.reason === 'storage' || found.reason === 'denied')) { setMessage('Не удалось загрузить предыдущую операцию.'); return; }
      }
      if (blocker.kind === 'transfer') {
        const found = await source.getTransfer(blocker.id);
        if (found && ('receipt' in found)) { void navigate(`/transfers/${encodeURIComponent(blocker.id)}`); return; }
        if (found?.status === 'rejected' && found.reason === 'storage') { setMessage('Не удалось загрузить предыдущую операцию.'); return; }
      }
      if (blocker.kind === 'reward') {
        const found = await source.getReward(blocker.id);
        if (found && ('receipt' in found)) { void navigate(`/owner/bots/${encodeURIComponent(found.receipt.input.botId)}/rewards/${encodeURIComponent(blocker.id)}`); return; }
        if (found?.status === 'rejected' && found.reason === 'storage') { setMessage('Не удалось загрузить предыдущую операцию.'); return; }
      }
      const checked = await source.checkWalletOperation(blocker.id);
      if (checked.ok) { setBlocker(undefined); setMessage('Статус предыдущей операции подтверждён.'); }
      else setMessage('Не удалось проверить предыдущую операцию.');
    } catch { setMessage('Не удалось проверить предыдущую операцию.'); }
    finally { busy.current = false; setPending(false); }
  };
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1><Button onClick={home}>К администрированию</Button></section>;
  if (operationId && !receipt) return <section className={styles.page}><h1>Операция недоступна</h1><p role="alert">{result?.status === 'rejected' && result.reason === 'storage' ? 'Не удалось загрузить операцию.' : 'Не удалось найти операцию.'}</p><Button onClick={home}>К администрированию</Button></section>;
  if (!operationId && !economy.ok) return <section className={styles.page}><h1>Эмиссия BC</h1><p role="alert">Не удалось загрузить данные экономики.</p><label className={`${styles.label} ${styles.amountLabel}`}>Сумма<div className={styles.input}><input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /><span>BC</span></div></label><label className={styles.label}>Причина<textarea value={reason} onChange={(event) => setReason(event.target.value)} /></label><div className={styles.actions}><Button busy={pending} onClick={() => { void retryEconomy(); }}>Повторить загрузку</Button><Button variant="secondary" onClick={home}>К администрированию</Button></div></section>;
  const actionReceipt = (data: AdminMintReceipt): ReactElement => <Card className={styles.card ?? ''}><strong>Квитанция</strong><Pair label="Операция" value={data.number} /><Pair label="Комиссия" value="0 BC" /><Pair label="Системный кошелёк" value={formatBc(data.walletAfterMinor)} /><Pair label="BC в обращении" value={formatBc(data.supplyAfterMinor)} /><Pair label="Инициатор" value="Мария Иванова" /><Pair label="Причина" value={data.input.reason} /><Pair label="Время" value={time(data.createdAt)} /></Card>;
  return <section key={operationId ? audit ? 'audit' : result?.status : step} className={`${styles.page} ${operationId ? location.state?.transition === 'back' ? styles.back : styles.forward : backwards ? styles.back : styles.forward}`}>
    {receipt && !revealing && audit && auditEvent && <><h1>Событие эмиссии</h1><Card className={styles.card ?? ''}><strong>{auditEvent.id}</strong><Pair label="Инициатор" value={auditEvent.actorName} /><Pair label="Время" value={time(auditEvent.time)} /><Pair label="Причина" value={auditEvent.reason} /><Pair label="Получатель" value={auditEvent.subject} /><Pair label="Выпущено" value={formatBc(Number(auditEvent.after.amountMinor))} /><Pair label="Комиссия" value="0 BC" /><Pair label="Кошелёк после" value={formatBc(Number(auditEvent.after.walletBalanceMinor))} /><Pair label="BC в обращении" value={formatBc(Number(auditEvent.after.totalSupplyMinor))} /><Pair label="Результат" value="Выполнено" /></Card><Button className={styles.action} onClick={() => { void navigate(`/admin/economy/mint/${encodeURIComponent(operationId!)}`, {replace: true, state: {transition: 'forward'}}); }}>К квитанции</Button></>}
    {receipt && !revealing && audit && !auditEvent && <><h1>Событие эмиссии</h1><p role="alert">Событие аудита недоступно.</p><Button onClick={back}>К квитанции</Button></>}
    {receipt && !revealing && !audit && result?.status === 'confirmed' && <><h1>Эмиссия выполнена</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.success}`}><Icon name="check" size={28} /></span><h2>Выпущено {formatBc(receipt.input.amountMinor)}</h2><p>Средства зачислены на системный кошелёк.</p></div>{actionReceipt(receipt)}<div className={styles.actions}><Button onClick={() => { void navigate(`?view=audit`); }}>Событие аудита</Button><Button variant="secondary" onClick={home}>К администрированию</Button></div></>}
    {receipt && !revealing && result?.status === 'unknown' && <><h1>Проверяем выпуск BC</h1><div className={styles.state}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Ответ задерживается</h2><p>Сначала проверь результат уже отправленной операции.</p></div><Card className={styles.card ?? ''}><strong>Операция</strong><Pair label="Номер" value={receipt.number} /><Pair label="Сумма" value={formatBc(receipt.input.amountMinor)} /><Pair label="Получатель" value="Системный кошелёк" /></Card>{message && <p className={styles.error} role="alert">{message}</p>}<div className={styles.actions}><Button busy={pending} onClick={() => { void check(); }}>Проверить статус</Button><Button variant="secondary" onClick={home}>К администрированию</Button></div></>}
    {!operationId && step === 'edit' && economy.ok && <><h1>Эмиссия BC</h1><label className={`${styles.label} ${styles.amountLabel}`}>Сумма<div className={styles.input}><input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={validated && value === null} /><span>BC</span></div></label>{validated && value === null && <p className={styles.error}>Сумма должна быть больше нуля</p>}{!showErrors && <Card className={styles.card ?? ''}><strong>Получатель</strong><Pair label="Счёт" value="Системный кошелёк" /><Pair label="До операции" value={formatBc(economy.view.systemWalletMinor)} /></Card>}<label className={styles.label}>Причина<textarea className={showErrors ? styles.short : undefined} value={reason} onChange={(event) => setReason(event.target.value)} aria-invalid={validated && !reason.trim()} /></label>{validated && !reason.trim() && <p className={styles.error}>Укажи причину выпуска</p>}{showErrors && <Card className={styles.card ?? ''}><strong>Получатель</strong><Pair label="Счёт" value="Системный кошелёк" /></Card>}{message && <p role="alert" className={styles.error}>{message}</p>}{blocker && <Button variant="secondary" busy={pending} onClick={() => { void checkBlocker(); }}>Проверить статус</Button>}<Button className={styles.action} disabled={showErrors} onClick={proceed}>Продолжить</Button></>}
    {!operationId && step === 'confirm' && economy.ok && value !== null && <><h1>Подтвердите эмиссию</h1><Card className={styles.card ?? ''}><strong>Эмиссия</strong><Pair label="Сумма" value={formatBc(value)} /><Pair label="Получатель" value="Системный кошелёк" /><Pair label="Комиссия" value="0 BC" /><Pair label="Причина" value={reason.trim()} /><Pair label="Инициатор" value="Мария Иванова" /></Card><div className={styles.notice}><strong>После исполнения</strong><span>Системный кошелёк: {formatBc(economy.view.systemWalletMinor + value)}. В обращении: {formatBc(economy.view.totalSupplyMinor + value)}.</span></div><p className={styles.caption}>Будут выпущены новые BC.</p><div className={styles.actions}><Button onClick={() => { void submit(); }}>Выпустить BC</Button><Button variant="secondary" onClick={edit}>Отменить</Button></div></>}
    {((!operationId && step === 'processing' && value !== null) || (operationId && receipt && revealing)) && <><h1>Выпускаем BC</h1><div role="status" className={styles.state}><span className={`${styles.symbol} ${styles.processing}`}><Icon name="history" size={28} /></span><h2>Выпускаем {formatBc(receipt?.input.amountMinor ?? value!)}</h2><p>Системный кошелёк{receipt ? ` · ${receipt.number}` : ''}</p></div><Button busy busyIcon={<img src={processingIcon} alt="" />}>Выпускаем…</Button></>}
    {!operationId && step === 'failure' && <><h1>Эмиссия не выполнена</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.negative}`}><Icon name="x" size={28} /></span><h2>Не удалось выпустить BC</h2><p>Средства не зачислены. Проверьте данные и попробуйте ещё раз.</p></div><Button className={styles.action} onClick={edit}>Вернуться к форме</Button></>}
  </section>;
}

export function MintTarget({value, onChange}: {value: string; onChange: (target: string) => void}): ReactElement {
  return (
    <label className={form.label}>
      Счёт выпуска
      <select
        className={form.row}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="system">Общий резерв</option>
        <option value="user">Игрок</option>
        <option value="bot">Бот</option>
      </select>
    </label>
  );
}
