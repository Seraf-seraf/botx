import {Fragment, useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {ListingApplication} from '../../shared/data/contracts';
import {ApiError, bc} from '../../shared/data/economy-client';
import {shareQuantity, tradingLabels} from '../../shared/ui/market';
import {listingMessage} from '../../shared/data/listing-client';
import type {AdminListingClient} from '../../shared/data/listing-client';
import {statusLabels, verificationLabels} from '../../shared/data/listing-contracts';
import type {ListingFilter, ListingRecord} from '../../shared/data/listing-contracts';
import {Button} from '../../shared/ui/Button';
import {FilterChips} from '../../shared/ui/FilterChips';
import {Icon} from '../../shared/ui/Icon';
import {Pagination} from '../../shared/ui/Pagination';
import styles from './Admin.module.css';

export function ListingsPage(props: {listings: readonly ListingApplication[]} | {client: AdminListingClient}): ReactElement {
  if ('client' in props) return <Queue client={props.client} />;
  return <DemoQueue listings={props.listings} />;
}

function DemoQueue({listings}: {listings: readonly ListingApplication[]}): ReactElement {
  const [all, setAll] = useState(false);
  const decided = !listings.some((item) => item.status === 'pending');
  const visible = listings.filter((item) => decided || all || item.status === 'pending' || item.status === 'revision');
  return <section className={styles.page}>
    <header><h1>{decided ? 'Заявки' : 'Листинг'}</h1><p>{decided ? 'Результат модерации' : 'Заявки владельцев на размещение акций.'}</p></header>
    {!decided && <FilterChips label="Заявки" value={all ? 'all' : 'pending'}
      options={[{value: 'pending', label: 'На проверке'}, {value: 'all', label: 'Все'}]}
      onChange={(value) => setAll(value === 'all')} />}
    {visible.map((item) => <Link to={`/admin/listings/${encodeURIComponent(item.id)}`} className={`${styles.card} ${!decided ? styles.listing : ''} ${styles.applicationLink}`} key={item.id}>
      <strong>{item.name}</strong>{<p>{item.username}</p>}<span className={item.status === 'listed' || item.status === 'approved' ? styles.success : item.status === 'rejected' ? styles.error : styles.muted}>{item.status === 'listed' ? `Размещён${item.symbol ? ` · ${item.symbol}` : ''}` : item.status === 'approved' ? 'Одобрен' : item.status === 'rejected' ? 'Отклонена' : item.status === 'revision' ? 'На доработке' : 'На проверке'}</span>
      {!decided && <span className={styles.chevron}><Icon name="chevron-right" /></span>}
      {item.status === 'listed' && item.input && <p>{(item.input.price / 100).toLocaleString('ru-RU')} BC / {item.input.quantity.toLocaleString('ru-RU')} акций</p>}
      {item.status === 'rejected' && <p>Причина доступна заявителю.</p>}
      {!decided && item.status === 'pending' && <p>{item.id === 'quest-bot' ? 'MAU: 1 240' : 'MAU: нет данных'}</p>}
      {!decided && item.status === 'revision' && <p>Данные проверены</p>}
    </Link>)}
    {!decided && listings.some((item) => item.id === 'study-bot' && item.status === 'pending') && <Link className={styles.link} to="/admin/listings/study-bot">Открыть заявку</Link>}
    {decided && <Link className={styles.secondaryLink} to="/admin/fees">Комиссии</Link>}
  </section>;
}

const filters = [
  {value: 'verification', label: 'Проверка управления'},
  {value: 'moderation', label: 'Модерация'},
  {value: 'all', label: 'Все'},
] as const;

function Queue({client}: {client: AdminListingClient}): ReactElement {
  const [filter, setFilter] = useState<ListingFilter>('all');
  return (
    <section className={styles.page}>
      <h1>Листинг</h1>
      <FilterChips label="Заявки" value={filter} options={filters} onChange={setFilter} />
      <QueueItems key={filter} client={client} filter={filter} />
    </section>
  );
}

function QueueItems({client, filter}: {client: AdminListingClient; filter: ListingFilter}): ReactElement {
  const [items, setItems] = useState<ListingRecord[]>([]);
  const [cursor, setCursor] = useState('');
  const [next, setNext] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    void client.list(cursor, controller.signal, filter).then((page) => {
      if (controller.signal.aborted) return;
      setItems(page.items);
      setNext(page.nextCursor ?? '');
      setError(undefined);
      setBusy(false);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      setError(failure);
      setBusy(false);
    });
    return () => controller.abort();
  }, [client, cursor, filter, attempt]);
  return (
    <>
      <Pagination local cursor={cursor} next={error ? undefined : next} onChange={(value) => {
        setBusy(true);
        setItems([]);
        setError(undefined);
        setCursor(value);
      }} loading={busy} scope={filter} />
      {error && <div className={styles.card}>
        {error instanceof ApiError && error.status === 403 && <strong>Нет доступа</strong>}
        <p role="alert">{listingMessage(error)}</p>
        <Button onClick={() => { setError(undefined); setBusy(true); setAttempt((value) => value + 1); }}>Повторить</Button>
      </div>}
      {items.map((item) => {
        const {id, draft, status, verification} = item;
        const label = verification.status === 'pending' || status === 'draft'
          ? verificationLabels[verification.status] : statusLabels[status];
        return (
          <Fragment key={id}>
          <Link className={styles.card + ' ' + styles.listing + ' ' + styles.applicationLink} to={'/admin/listings/' + id}>
            <strong>{draft.name || 'Новый бот'}</strong>
            <p>{draft.username && '@' + draft.username}</p>
            <span>{label}{item.trading && ' · ' + tradingLabels[item.trading.status]}</span>
            <span className={styles.chevron}><Icon name="chevron-right" /></span>
            <p>№{id}{item.market && ' · ' + item.market.ticker}
              {item.market && item.trading?.openingPriceMinor &&
                ' · Цена открытия ' + bc(item.trading.openingPriceMinor) + ' · ' + shareQuantity(item.market.issuedQuantity)}
            </p>
          </Link>
          {item.market && <Link to={'/admin/markets/' + item.market.id} state={{fromTrading: true}}>Торги · {item.market.ticker}</Link>}
          </Fragment>
        );
      })}
      {busy && <p role="status">Загрузка заявок…</p>}
      {!busy && !error && !items.length && <p role="status">Нет заявок</p>}
      {!busy && <Button variant="secondary" onClick={() => {
        setBusy(true);
        setCursor('');
        setAttempt((value) => value + 1);
      }}>Обновить список</Button>}
    </>
  );
}
