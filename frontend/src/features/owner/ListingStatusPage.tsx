import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import type {AppDataSource, ListingApplication} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import styles from './ListingSubmission.module.css';

function date(value: number | undefined): string {
  return value === undefined ? '—' : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'}).format(value).replace(' г.', '').replace(' в ', ', ');
}
function number(value: number | undefined): string { return value === undefined ? '—' : value.toLocaleString('ru-RU'); }

export function ListingStatusPage({source, application, backRef, onHeaderChange}: {source: AppDataSource; application?: ListingApplication | undefined; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const goList = (): void => { void navigate('/owner/bots'); };
  useEffect(() => { backRef.current = goList; return () => { backRef.current = undefined; }; });
  useEffect(() => { onHeaderChange('BOTX'); }, [onHeaderChange]);
  if (!application) return <section className={styles.page}><h1>Заявка не найдена</h1><Button onClick={goList}>К моим ботам</Button></section>;
  const item = application;
  const edit = (): void => { void navigate(`/owner/applications/${encodeURIComponent(item.id)}/edit`); };
  const check = async (): Promise<void> => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { const result = await source.checkListingStatus(item.id); if (!result.ok) setError('Не удалось проверить статус. Попробуй ещё раз.'); }
    catch { setError('Не удалось проверить статус. Попробуй ещё раз.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const row = (label: string, value: string): ReactElement => <div className={styles.row}><span>{label}</span><strong>{value}</strong></div>;
  const state = (title: string, body: string): ReactElement => <div className={styles.state}><span className={styles.symbol}><Icon name="check" size={28} /></span><h2>{title}</h2><p>{body}</p></div>;
  const decision = <Card className={styles.card ?? ''}><strong>Решение по {item.applicationNumber ?? item.id}</strong>{item.status === 'revision' && row('Бот', item.name)}{row('Модератор', item.moderator ?? '—')}{row('Дата', date(item.decisionAt))}</Card>;
  if (item.status === 'revision' || item.status === 'rejected') {
    const returned = item.status === 'revision';
    return <section className={`${styles.page} ${styles.forward}`}><h1>{returned ? 'Заявку нужно дополнить' : 'Заявка отклонена'}</h1>{returned ? <div className={`${styles.notice} ${styles.warning}`}><strong>Уточни описание</strong><span>{item.reason ?? '—'}</span></div> : <div className={`${styles.state} ${styles.rejected}`}><span className={styles.symbol}><Icon name="x" size={28} /></span><h2>Размещение отклонено</h2><p>{item.reason ?? '—'}</p></div>}{decision}{returned && <button type="button" className={styles.linkRow} onClick={edit}><span>Данные заявки<Icon name="chevron-right" /></span><small>Описание, категория и ссылки</small></button>}<div className={styles.actions}><Button onClick={returned ? edit : goList}>{returned ? 'Исправить заявку' : 'К моим ботам'}</Button></div></section>;
  }
  if (item.status === 'approved' || item.status === 'listed') {
    const approved = item.status === 'approved';
    const price = item.initialPriceMinor ?? item.input?.price;
    const quantity = item.issuedQuantity ?? item.input?.quantity;
    const ticker = item.ticker ?? item.symbol;
    return <section className={`${styles.page} ${styles.forward}`}><h1>{item.name} {approved ? 'одобрен' : 'размещён'}</h1>{state(approved ? 'Заявка одобрена' : 'Торги открыты', approved ? 'Параметры размещения сохранены. Торги ещё не открыты.' : `${item.name} · ${item.username}`)}<Card className={styles.card ?? ''}><strong>{approved ? 'Параметры' : ticker ?? '—'}</strong>{approved && row('Тикер', ticker ?? '—')}{row(approved ? 'Начальная цена' : 'Цена при открытии', price === undefined ? '—' : `${number(price / 100)} BC`)}{row('Выпуск', quantity === undefined ? '—' : `${number(quantity)} акций`)}{row('Капитализация', price === undefined || quantity === undefined ? '—' : `${number(price * quantity / 100)} BC`)}</Card>{!approved && <p className={styles.muted}>Параметры размещения сохранены в истории.</p>}{error && <p className={styles.error} role="alert">{error}</p>}<div className={styles.actions}>{approved && <Button busy={busy} onClick={() => { void check(); }}>Проверить статус</Button>}<Button variant={approved ? 'secondary' : 'primary'} disabled={busy} onClick={goList}>К моим ботам</Button></div></section>;
  }
  if (item.status === 'pending') return <section className={`${styles.page} ${styles.forward}`}><h1>Заявка отправлена</h1>{state('На рассмотрении', `${item.name} · ${item.username}`)}<Card className={styles.card ?? ''}><strong>Заявка {item.applicationNumber ?? item.id}</strong>{row('Отправлена', date(item.submittedAt))}{row('Управление', item.managementVerification === 'verified' ? 'Подтверждено' : '—')}{row('Категория', item.draft?.category ?? '—')}</Card><p className={styles.muted}>Результат проверки появится здесь. Повторно отправлять заявку не нужно.</p><div className={styles.actions}><Button onClick={goList}>К моим ботам</Button></div></section>;
  return <section className={styles.page}><h1>Заявка не отправлена</h1><div className={styles.actions}><Button onClick={() => { void navigate(`/owner/applications/${encodeURIComponent(item.id)}/review`); }}>Проверить заявку</Button><Button variant="secondary" onClick={goList}>К моим ботам</Button></div></section>;
}
