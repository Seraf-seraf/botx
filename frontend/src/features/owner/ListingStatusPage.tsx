import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate} from 'react-router-dom';
import type {OwnerApplication, OwnerListingSource} from '../../shared/data/listing-contracts';
import {bc} from '../../shared/data/economy-client';
import {listingMessage} from '../../shared/data/listing-client';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {marketAvailable, shareQuantity, tradingLabels} from '../../shared/ui/market';
import styles from './ListingSubmission.module.css';

function date(value: number | undefined): string {
  return value === undefined ? '—' : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'}).format(value).replace(' г.', '').replace(' в ', ', ');
}
function quantity(value: string | undefined): string {
  return value === undefined ? '—' : shareQuantity(value);
}

export function ListingStatusPage({source, application, backRef, onHeaderChange}: {source: OwnerListingSource; application?: OwnerApplication | undefined; backRef: MutableRefObject<(() => void) | undefined>; onHeaderChange: (title: string) => void}): ReactElement {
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
    catch (error) { setError(source.server ? listingMessage(error) : 'Не удалось проверить статус. Попробуй ещё раз.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const row = (label: string, value: string): ReactElement => <div className={styles.row}><span>{label}</span><strong>{value}</strong></div>;
  const state = (title: string, body: string): ReactElement => <div className={styles.state}><span className={styles.symbol}><Icon name="check" size={28} /></span><h2>{title}</h2><p>{body}</p></div>;
  const decision = <Card className={styles.card ?? ''}><strong>Решение по {item.applicationNumber ?? item.id}</strong>{item.status === 'revision' && row('Бот', item.name)}{!source.server && row('Модератор', item.moderator ?? '—')}{row('Дата', date(item.decisionAt))}</Card>;
  if (item.status === 'revision' || item.status === 'rejected') {
    const returned = item.status === 'revision';
    return <section className={`${styles.page} ${styles.forward}`}><h1>{returned ? 'Заявку нужно дополнить' : 'Заявка отклонена'}</h1>{returned ? <div className={`${styles.notice} ${styles.warning}`}><strong>{source.server ? 'Комментарий модератора' : 'Уточни описание'}</strong><span>{item.reason ?? '—'}</span></div> : <div className={`${styles.state} ${styles.rejected}`}><span className={styles.symbol}><Icon name="x" size={28} /></span><h2>Размещение отклонено</h2><p>{item.reason ?? '—'}</p></div>}{decision}{returned && <button type="button" className={styles.linkRow} onClick={edit}><span>Данные заявки<Icon name="chevron-right" /></span></button>}<div className={styles.actions}><Button onClick={returned ? edit : goList}>{returned ? 'Исправить заявку' : 'К моим ботам'}</Button>
      {source.server && returned && item.verification && item.verification.status !== 'verified' && (
        <Button variant="secondary" onClick={() => void navigate('/owner/applications/' + item.id + '/verification')}>
          Проверка управления
        </Button>
      )}
    </div></section>;
  }
  if (item.status === 'approved' || item.status === 'listed') {
    const approved = item.status === 'approved';
    const terms = item.terms;
    const money = (minor: string | undefined): string => {
      if (!minor) return '—';
      return source.server ? bc(minor) : bc(minor).replace(',00 BC', ' BC');
    };
    const ticker = terms?.ticker ?? item.symbol;
    const live = item.trading;
    const waiting = approved && (!live || live.status === 'awaiting_open');
    const onMarket = marketAvailable(live?.status);
    const reserve = live?.reserveQuantity ?? terms?.reserveQuantity;
    const label = waiting ? 'Заявка одобрена' : live ? tradingLabels[live.status] : 'Торги открыты';
    const note = waiting ? (source.server ? 'Торги ещё не открыты. Администратор откроет их отдельно.' :
      'Параметры размещения сохранены. Торги ещё не открыты.') : item.name + ' · ' + item.username;
    return <section className={`${styles.page} ${styles.forward}`}>
      <h1>{item.name}{waiting ? ' одобрен' : !live || onMarket ? ' размещён' : ''}</h1>
      {state(label, note)}
      <Card className={styles.card ?? ''}>
        <strong>{waiting ? 'Параметры' : ticker ?? '—'}</strong>
        {waiting && row('Тикер', ticker ?? '—')}
        {row(source.server ? 'Базовая цена' : approved ? 'Начальная цена' : 'Цена при открытии', money(terms?.basePriceMinor))}
        {live?.openingPriceMinor && row('Цена при открытии', money(live.openingPriceMinor))}
        {row('Выпуск', quantity(terms?.issuedQuantity))}
        {reserve && row('В резерве', quantity(reserve))}
        {row(source.server ? 'Базовая капитализация' : 'Капитализация', money(terms?.baseCapitalizationMinor))}
      </Card>
      {source.server && item.botId &&
        <Link className={styles.linkRow} to={'/owner/bots/' + item.botId + '/publications'}>
          <span>Публикации {item.name}<Icon name="chevron-right" /></span>
          {waiting && <small>Доступны до открытия торгов</small>}
        </Link>}
      {onMarket && item.marketId &&
        <Link className={styles.linkRow} to={'/asset/' + item.marketId} state={{fromPricing: true}}>
          Текущий статус на бирже
        </Link>}
      {!waiting && <p className={styles.muted}>Параметры размещения сохранены в истории.</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.actions}>
        {waiting && <Button busy={busy} onClick={() => { void check(); }}>Проверить статус</Button>}
        <Button variant={waiting ? 'secondary' : 'primary'} disabled={busy} onClick={goList}>К моим ботам</Button>
      </div>
    </section>;
  }
  if (item.status === 'pending') return <section className={`${styles.page} ${styles.forward}`}><h1>Заявка отправлена</h1>{state('На рассмотрении', `${item.name} · ${item.username}`)}<Card className={styles.card ?? ''}><strong>Заявка {item.applicationNumber ?? item.id}</strong>{row('Отправлена', date(item.submittedAt))}{row('Управление', item.managementVerification === 'verified' ? 'Подтверждено' : '—')}{row('Категория', item.draft?.category ?? '—')}</Card><p className={styles.muted}>Результат проверки появится здесь. Повторно отправлять заявку не нужно.</p>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.actions}>{source.server && <Button busy={busy} onClick={() => void check()}>Проверить статус</Button>}<Button onClick={goList}>К моим ботам</Button></div></section>;
  return <section className={styles.page}><h1>Заявка не отправлена</h1><div className={styles.actions}><Button onClick={() => { void navigate(`/owner/applications/${encodeURIComponent(item.id)}/review`); }}>Проверить заявку</Button><Button variant="secondary" onClick={goList}>К моим ботам</Button></div></section>;
}
