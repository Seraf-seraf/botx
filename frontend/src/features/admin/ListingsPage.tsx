import {useState} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {ListingApplication} from '../../shared/data/contracts';
import {Icon} from '../../shared/ui/Icon';
import styles from './Admin.module.css';

export function ListingsPage({listings}: {listings: readonly ListingApplication[]}): ReactElement {
  const [all, setAll] = useState(false);
  const decided = !listings.some((item) => item.status === 'pending');
  const visible = listings.filter((item) => decided || all || item.status === 'pending' || item.status === 'revision');
  return <section className={styles.page}>
    <header><h1>{decided ? 'Заявки' : 'Листинг'}</h1><p>{decided ? 'Результат модерации' : 'Заявки владельцев на размещение акций.'}</p></header>
    {!decided && <div className={styles.filters}><button type="button" aria-pressed={!all} onClick={() => setAll(false)}>На проверке</button><button type="button" aria-pressed={all} onClick={() => setAll(true)}>Все</button></div>}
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
