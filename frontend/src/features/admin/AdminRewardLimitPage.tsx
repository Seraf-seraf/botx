import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AuditEvent} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, formatBcInput} from '../../shared/ui/market';
import styles from './AdminRewardLimitPage.module.css';

interface Props {snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
type Step = 'edit' | 'confirm' | 'conflict' | 'success';
const MINOR_PER_BC = 100n;

function parseAmount(value: string): number | undefined {
  const normalized = value.replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return undefined;
  const [whole = '', fraction = ''] = normalized.split('.');
  const amount = BigInt(whole) * MINOR_PER_BC + BigInt(fraction.padEnd(2, '0'));
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : undefined;
}
function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}
export function AdminRewardLimitPage({snapshot, source, backRef, onPendingChange}: Props): ReactElement {
  const {botId = ''} = useParams();
  const navigate = useNavigate();
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const [baseline, setBaseline] = useState(() => snapshot.reward.budgets[botId]);
  const [amount, setAmount] = useState(() => baseline ? formatBcInput(baseline.dailyLimitMinor) : '');
  const [reason, setReason] = useState('');
  const [step, setStep] = useState<Step>('edit');
  const [backwards, setBackwards] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [event, setEvent] = useState<AuditEvent>();
  const request = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const move = (next: Step, back = false): void => { setBackwards(back); setStep(next); };
  const home = (): void => { void navigate('/admin', {state: {transition: 'back'}}); };
  const back = (): void => {
    if (busy.current) return;
    if (step === 'confirm' || step === 'conflict') { setError(''); move('edit', true); }
    else if (step === 'success') home();
    else void navigate(`/admin/bots/${encodeURIComponent(botId)}`, {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const value = parseAmount(amount);
  const proceed = (): void => {
    if (value === undefined || !reason.trim()) { setError('Укажите дневной лимит и причину изменения.'); return; }
    if (value === snapshot.reward.budgets[botId]?.dailyLimitMinor && snapshot.reward.budgets[botId]?.revision === baseline?.revision) { setError('Укажите новое значение лимита.'); return; }
    setError(''); request.current = undefined; move('confirm');
  };
  const submit = async (): Promise<void> => {
    if (busy.current || value === undefined || !baseline) return;
    busy.current = true; setPending(true); onPendingChange(true);
    request.current ??= crypto.randomUUID();
    const result = await source.setRewardDailyLimit(botId, value, reason, baseline.revision, request.current);
    busy.current = false; setPending(false); onPendingChange(false);
    if (result.ok) { setEvent(result.event); move('success'); }
    else if (result.reason === 'conflict') { request.current = undefined; move('conflict'); }
    else { setError(result.reason === 'denied' ? 'Недостаточно прав для изменения лимита.' : result.reason === 'invalid' ? 'Проверьте лимит и причину.' : 'Не удалось сохранить изменение. Попробуйте снова.'); move('edit', true); }
  };
  const refresh = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true; setPending(true); onPendingChange(true);
    const result = await source.reloadAdmin('economy');
    busy.current = false; setPending(false); onPendingChange(false);
    const current = source.getSnapshot().reward.budgets[botId];
    if (!result.ok || !current) { setError(!result.ok && result.reason === 'denied' ? 'Недостаточно прав для изменения лимита.' : 'Не удалось обновить данные. Попробуйте снова.'); return; }
    setBaseline(current); setError(''); request.current = undefined; move('edit');
  };
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1><Button onClick={home}>К администрированию</Button></section>;
  const current = snapshot.reward.budgets[botId];
  if (!baseline || !bot || !current) return <section className={styles.page}><h1>Лимит наград</h1><p role="alert">Не удалось загрузить настройку.</p><Button onClick={home}>К администрированию</Button></section>;
  const savedTime = event ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(event.time).replace(' в ', ', ') : '';
  return <section key={step} className={`${styles.page} ${backwards ? styles.back : styles.forward}`}>
    {step === 'edit' && <><h1>Лимит наград {bot.name}</h1><Card className={styles.card ?? ''}><strong>Сегодня</strong><Pair label="Кошелёк" value={formatBc(current.walletAvailableMinor)} /><Pair label="Лимит" value={formatBc(current.dailyLimitMinor)} /><Pair label="Уже выдано" value={formatBc(current.usedTodayMinor)} /><Pair label="Осталось" value={formatBc(current.remainingLimitMinor)} /></Card>
      <label className={`${styles.label} ${styles.amountLabel}`}>Новый дневной лимит<div className={styles.input}><input inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setError(''); }} /><span>BC</span></div></label>
      <label className={styles.label}>Причина<textarea value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }} /></label>{error && <p role="alert" className={styles.error}>{error}</p>}<Button className={styles.action} onClick={proceed}>Проверить изменение</Button></>}
    {step === 'confirm' && value !== undefined && <><h1>Подтверди лимит</h1><Card className={styles.card ?? ''}><strong>{bot.name}</strong><Pair label="Кошелёк" value={formatBc(current.walletAvailableMinor)} /><Pair label="Лимит сейчас" value={formatBc(current.dailyLimitMinor)} /><Pair label="Новый лимит" value={formatBc(value)} /><Pair label="Уже выдано" value={formatBc(current.usedTodayMinor)} /><Pair label="Останется в лимите" value={formatBc(Math.max(0, value - current.usedTodayMinor))} /></Card><p className={styles.caption}>Причина: {reason.trim()}</p><div className={styles.actions}><Button busy={pending} onClick={() => { void submit(); }}>Сохранить лимит</Button><Button variant="secondary" disabled={pending} onClick={() => move('edit', true)}>Отменить</Button></div></>}
    {step === 'conflict' && <><h1>Данные изменились</h1><div className={styles.state}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Не удалось сохранить</h2><p>Лимит изменился после открытия формы. Обновите данные и проверьте значения.</p></div>{error && <p role="alert" className={styles.error}>{error}</p>}<div className={styles.actions}><Button busy={pending} onClick={() => { void refresh(); }}>Обновить</Button><Button variant="secondary" disabled={pending} onClick={home}>К администрированию</Button></div></>}
    {step === 'success' && event && <><h1>Лимит обновлён</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.success}`}><Icon name="check" size={28} /></span><h2>{formatBc(Number(event.after.amountMinor))} в день</h2><p>Награды {bot.name}</p></div><Card className={styles.card ?? ''}><strong>Сегодня</strong><Pair label="Кошелёк" value={formatBc(current.walletAvailableMinor)} /><Pair label="Уже выдано" value={formatBc(current.usedTodayMinor)} /><Pair label="Можно выдать ещё" value={formatBc(current.remainingLimitMinor)} /></Card><Card className={styles.card ?? ''}><strong>Событие {event.id}</strong><Pair label="Администратор" value={event.actorName} /><Pair label="Время" value={savedTime} /><Pair label="Причина" value={event.reason} /></Card><Button className={styles.action} onClick={home}>К администрированию</Button></>}
  </section>;
}

export const AdminRewardLimitPageFields = [
  ['rewardEnabled', 'Награды', 'flag'],
  ['rewardLimitMinor', 'Лимит награды, BC', 'bc'],
  ['rewardBudgetMinor', 'Бюджет наград, BC', 'bc'],
  ['rewardPeriodSeconds', 'Период наград, с', 'seconds'],
] as const;
