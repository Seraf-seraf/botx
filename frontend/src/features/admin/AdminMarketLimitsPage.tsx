import {bc} from '../../shared/data/economy-client';
import {validMarketId} from '../../shared/data/pricing-client';
import {parseSetting} from './EconomySettingsForm';
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate, useParams} from 'react-router-dom';
import type {AuditEvent} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, formatBcInput} from '../../shared/ui/market';
import styles from './AdminMarketLimitsPage.module.css';

interface Props {snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
type Step = 'edit' | 'confirm' | 'conflict' | 'success';
const MINOR_PER_BC = 100;

function parseLimit(value: string): number | undefined {
  const normalized = value.replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return undefined;
  const [whole = '', fraction = ''] = normalized.split('.');
  const amount = BigInt(whole) * BigInt(MINOR_PER_BC) + BigInt(fraction.padEnd(2, '0'));
  return amount > 0n && amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : undefined;
}
function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}
export function AdminMarketLimitsPage({snapshot, source, backRef, onPendingChange}: Props): ReactElement {
  const {symbol = ''} = useParams();
  const navigate = useNavigate();
  const market = snapshot.admin.markets.find((item) => item.symbol === symbol);
  const quote = snapshot.quotes.find((item) => item.symbol === symbol);
  const [baseline, setBaseline] = useState(() => market);
  const [amount, setAmount] = useState(() => market?.maxOrderGrossMinor === undefined ? '' : formatBcInput(market.maxOrderGrossMinor));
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
    if (step === 'confirm' || step === 'conflict') move('edit', true);
    else if (step === 'success') home();
    else void navigate(`/admin/markets/${encodeURIComponent(symbol)}`, {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const limit = parseLimit(amount);
  const proceed = (): void => {
    if (limit === undefined || !reason.trim()) { setError('Укажите положительный лимит и причину изменения.'); return; }
    if (limit === baseline?.maxOrderGrossMinor) { setError('Укажите новое значение лимита.'); return; }
    setError(''); request.current = undefined; move('confirm');
  };
  const submit = async (): Promise<void> => {
    if (busy.current || limit === undefined || !baseline || !quote) return;
    busy.current = true; setPending(true); onPendingChange(true);
    request.current ??= crypto.randomUUID();
    const result = await source.setMarketLimit(quote.symbol, limit, reason, baseline.revision, request.current);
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
    if (!result.ok) { setError(result.reason === 'denied' ? 'Недостаточно прав для изменения лимита.' : 'Не удалось обновить данные. Попробуйте снова.'); return; }
    const current = source.getSnapshot().admin.markets.find((item) => item.symbol === symbol);
    if (!current) { setError('Рынок не найден.'); return; }
    setBaseline(current); setError(''); request.current = undefined; move('edit');
  };
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1><Button onClick={home}>К администрированию</Button></section>;
  if (!market || !quote || !baseline) return <section className={styles.page}><h1>Рынок не найден</h1><Button onClick={home}>К администрированию</Button></section>;
  const oldValue = baseline.maxOrderGrossMinor === undefined ? 'Не установлен' : formatBc(baseline.maxOrderGrossMinor);
  const savedTime = event ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(event.time).replace(' в ', ', ') : '';
  return <section key={step} className={`${styles.page} ${backwards ? styles.back : styles.forward}`}>
    {step === 'edit' && <><h1>Торговые ограничения</h1><Card className={styles.card ?? ''}><strong>Сейчас</strong><Pair label="Максимум сделки" value={oldValue} /></Card>
      <label className={`${styles.label} ${styles.amountLabel}`}>Максимум сделки<div className={styles.input}><input inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setError(''); }} /><span>BC</span></div></label>
      <label className={styles.label}>Причина<textarea value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }} /></label>{error && <p role="alert" className={styles.error}>{error}</p>}<Button className={styles.action} onClick={proceed}>Продолжить</Button></>}
    {step === 'confirm' && limit !== undefined && <><h1>Подтвердите ограничения</h1><Card className={styles.card ?? ''}><strong>{quote.name} · {symbol}</strong><Pair label="Было" value={oldValue} /><Pair label="Будет" value={formatBc(limit)} /><Pair label="Причина" value={reason} /></Card>{error && <p role="alert" className={styles.error}>{error}</p>}<div className={styles.actions}><Button busy={pending} onClick={() => { void submit(); }}>Сохранить</Button><Button variant="secondary" disabled={pending} onClick={() => move('edit', true)}>Назад</Button></div></>}
    {step === 'conflict' && <><h1>Данные изменились</h1><div className={styles.state}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Не удалось сохранить</h2><p>Ограничения изменились после открытия формы. Обновите данные и проверьте значения.</p></div>{error && <p role="alert" className={styles.error}>{error}</p>}<div className={styles.actions}><Button busy={pending} onClick={() => { void refresh(); }}>Обновить</Button><Button variant="secondary" disabled={pending} onClick={home}>К администрированию</Button></div></>}
    {step === 'success' && event && <><h1>Ограничения сохранены</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.success}`}><Icon name="check" size={28} /></span><h2>Готово</h2><p>Максимум сделки — {formatBc(Number(event.after.limitMinor))}. Изменение записано в аудит.</p></div><Card className={styles.card ?? ''}><strong>Событие {event.id}</strong><Pair label="Администратор" value={event.actorName} /><Pair label="Сохранено" value={savedTime} /><Pair label="Было" value={oldValue} /><Pair label="Стало" value={formatBc(Number(event.after.limitMinor))} /></Card><Button className={styles.action} onClick={home}>К администрированию</Button></>}
  </section>;
}

export function parseMarketLimit(value: string): string | undefined {
  const minor = parseSetting('bc', value);
  return validMarketId(minor) ? minor : undefined;
}

export function ConnectedLimitFields({value, clear, current, change, toggle}: {
  value: string;
  clear: boolean;
  current: string | undefined;
  change: (value: string) => void;
  toggle: (clear: boolean) => void;
}): ReactElement {
  return <>
    <p>Текущий лимит · {current ? bc(current) : 'Не задан'}</p>
    <label className={styles.label}>Максимум одной сделки, BC
      <input inputMode="decimal" disabled={clear} value={value} maxLength={24}
        onChange={(event): void => change(event.currentTarget.value)} />
    </label>
    {!clear && value && !parseMarketLimit(value) && <p role="alert">Введите положительную сумму до сотых BC.</p>}
    {current && <label><input type="checkbox" checked={clear}
      onChange={(event): void => toggle(event.currentTarget.checked)} /> Снять лимит рынка</label>}
  </>;
}
