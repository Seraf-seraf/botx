import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate} from 'react-router-dom';
import type {AdminInitialBalance, AuditEvent} from '../../shared/data/admin-contracts';
import type {AppDataSource} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, formatBcInput} from '../../shared/ui/market';
import styles from './AdminInitialBalancePage.module.css';
import view from './AdminExchangeReview.module.css';

interface Props { source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void }
type Step = 'edit' | 'confirm' | 'conflict' | 'failure' | 'success';
const MINOR_PER_BC = 100n;

function parseAmount(value: string): number | undefined {
  const normalized = value.replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return undefined;
  const [whole = '', fraction = ''] = normalized.split('.');
  const amount = BigInt(whole) * MINOR_PER_BC + BigInt(fraction.padEnd(2, '0'));
  return amount > 0n && amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : undefined;
}

export function AdminGlobalLimitsPage({source, backRef, onPendingChange}: Props): ReactElement {
  const navigate = useNavigate();
  const [initial] = useState(() => source.getGlobalTradeLimit());
  const [baseline, setBaseline] = useState<AdminInitialBalance | null>(() => initial.ok ? initial.setting : null);
  const [amount, setAmount] = useState(() => initial.ok && initial.setting ? formatBcInput(initial.setting.amountMinor) : '');
  const [reason, setReason] = useState('');
  const [step, setStep] = useState<Step>('edit');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [savedEvent, setSavedEvent] = useState<AuditEvent | null>(null);
  const busy = useRef(false);
  const request = useRef<string | undefined>(undefined);
  const home = (): void => { void navigate('/admin/settings', {state: {transition: 'back'}}); };
  const back = (): void => { if (busy.current) return; if (step === 'confirm' || step === 'conflict' || step === 'failure') { setError(''); setStep('edit'); } else home(); };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const value = parseAmount(amount);
  const proceed = (): void => {
    if (value === undefined || !reason.trim() || value === baseline?.amountMinor) { setError('Укажите новый положительный лимит и причину.'); return; }
    request.current = undefined; setError(''); setStep('confirm');
  };
  const submit = async (): Promise<void> => {
    if (busy.current || value === undefined) return;
    busy.current = true; setPending(true); onPendingChange(true); request.current ??= crypto.randomUUID();
    const result = await source.setGlobalTradeLimit(value, reason, baseline?.revision ?? 0, request.current);
    busy.current = false; setPending(false); onPendingChange(false);
    if (result.ok) { setBaseline(result.setting); setSavedEvent(result.event); setStep('success'); }
    else if (result.reason === 'conflict') { request.current = undefined; setStep('conflict'); }
    else { setError(result.reason === 'denied' ? 'Недостаточно прав.' : result.reason === 'invalid' ? 'Проверьте лимит и причину.' : 'Не удалось подтвердить изменение лимита.'); setStep('failure'); }
  };
  const refresh = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true; setPending(true); onPendingChange(true);
    const result = await source.reloadAdmin('economy');
    const current = source.getGlobalTradeLimit();
    busy.current = false; setPending(false); onPendingChange(false);
    if (!result.ok || !current.ok) { setError('Не удалось обновить данные.'); return; }
    setBaseline(current.setting); setAmount(current.setting ? formatBcInput(current.setting.amountMinor) : ''); setError(''); setStep('edit');
  };
  if (!initial.ok) return <section className={styles.page}><h1>Лимиты биржи</h1><p role="alert">{initial.reason === 'denied' ? 'Недостаточно прав.' : 'Не удалось загрузить настройку.'}</p><Button onClick={home}>Назад</Button></section>;
  return <section className={`${styles.page} ${view.page}`}>
    {step === 'edit' && <><h1>Лимиты биржи</h1><label className={styles.label}>Максимум одной сделки<div className={styles.input}><input inputMode="decimal" value={amount} onChange={(event) => { setAmount(event.target.value); setError(''); }} /><span>BC</span></div></label><Link className={styles.row} to="/admin/economy/transfers" state={{fromGlobalLimits: true}}><span>Лимиты переводов <Icon name="chevron-right" /></span></Link><Link className={styles.row} to="/admin/bots" state={{fromGlobalLimits: true}}><span>Лимит наград <Icon name="chevron-right" /></span></Link><label className={styles.label}>Причина<textarea className={view.noResize} placeholder="Укажите причину" value={reason} onChange={(event) => { setReason(event.target.value); setError(''); }} /></label>{error && <p role="alert" className={styles.error}>{error}</p>}<div className={view.actions}><Button onClick={proceed}>Продолжить</Button><Button variant="secondary" onClick={home}>Отмена</Button></div></>}
    {step === 'confirm' && value !== undefined && <><h1>Изменить лимит</h1><Card className={styles.card ?? ''}><strong>Максимум сделки</strong><div className={styles.pair}><span>Было</span><strong>{baseline ? formatBc(baseline.amountMinor) : 'Не установлен'}</strong></div><div className={styles.pair}><span>Будет</span><strong>{formatBc(value)}</strong></div></Card><Card className={styles.card ?? ''}><strong>Причина</strong><span className={view.reason}>{reason.trim()}</span></Card><div className={view.actions}><Button busy={pending} onClick={() => { void submit(); }}>Сохранить</Button><Button variant="secondary" disabled={pending} onClick={back}>Назад</Button></div></>}
    {step === 'conflict' && <><h1>Данные изменились</h1><p>Обновите лимит и проверьте значения.</p>{error && <p role="alert">{error}</p>}<Button busy={pending} onClick={() => { void refresh(); }}>Обновить</Button><Button variant="secondary" disabled={pending} onClick={home}>Назад</Button></>}
    {step === 'failure' && <><h1>Не удалось сохранить</h1><p role="alert" className={styles.error}>{error}</p><Card className={styles.card ?? ''}><strong>Максимум сделки</strong><div className={styles.pair}><span>Текущее значение</span><strong>{baseline ? formatBc(baseline.amountMinor) : 'Не установлен'}</strong></div><div className={styles.pair}><span>Запрошено</span><strong>{value === undefined ? '—' : formatBc(value)}</strong></div></Card><div className={view.actions}><Button busy={pending} onClick={() => { void refresh(); }}>Проверить настройки</Button><Button variant="secondary" disabled={pending} onClick={back}>Назад</Button></div></>}
    {step === 'success' && <><h1>Лимит сохранён</h1><Card className={styles.card ?? ''}><strong>Максимум сделки</strong><div className={styles.pair}><span>Новое значение</span><strong>{baseline && formatBc(baseline.amountMinor)}</strong></div>{savedEvent && <div className={styles.pair}><span>Время</span><strong>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(savedEvent.time)}</strong></div>}</Card><Button onClick={home}>К настройкам</Button></>}
  </section>;
}

export const AdminGlobalLimitsPageFields = [
  ['tradeEnabled', 'Торговля', 'flag'],
  ['tradeLimitMinor', 'Максимум одной сделки, BC', 'bc'],
  ['transferEnabled', 'Переводы', 'flag'],
  ['paymentEnabled', 'Оплата услуг', 'flag'],
  ['transferLimitMinor', 'Лимит перевода, BC', 'bc'],
  ['transferBudgetMinor', 'Бюджет переводов, BC', 'bc'],
  ['transferPeriodSeconds', 'Период переводов, с', 'seconds'],
] as const;
