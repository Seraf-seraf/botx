import {bc} from '../../shared/data/economy-client';
import type {Entry} from '../../shared/data/economy-client';
import type {ReactElement} from 'react';
import {Link, useLocation, useNavigate, useSearchParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import {formatTransferBc as formatBc} from './TransferConfirmation';
import styles from './TransferHistoryWallet.module.css';

export function WalletHistoryPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const filter = params.get('filter') === 'transfers' || params.get('filter') === 'rewards' ? params.get('filter') : 'all';
  const history = snapshot.walletHistory ?? [];
  const items = history.filter((item) => filter === 'all' || (filter === 'transfers' ? item.kind === 'transfer' : item.kind === 'reward'));
  const select = (value: string): void => { const next = new URLSearchParams(params); if (value === 'all') next.delete('filter'); else next.set('filter', value); setParams(next, {replace: true, state: location.state}); };
  return <div className={styles.page}>
    <h1>История операций</h1>
    {history.length > 0 && <div className={styles.filters} aria-label="Фильтр операций">{[['all', 'Все'], ['transfers', 'Переводы'], ['rewards', 'Награды']].map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => select(value!)}>{label}</button>)}</div>}
    {history.length === 0 ? <div className={styles.empty}><span className={styles.emptyIcon}><Icon name="briefcase" /></span><h2>Сегодня операций нет</h2><p>Новые переводы и награды появятся здесь.</p><Button onClick={() => void navigate('/wallet', {state: {origin: location.state?.walletOrigin ?? (location.state?.origin === 'balance' ? 'balance' : undefined)}})}>К балансу</Button></div> : items.length === 0 ? <div className={styles.empty}><span className={styles.emptyIcon}><Icon name="briefcase" /></span><h2>{filter === 'rewards' ? 'Наград пока нет' : 'Переводов пока нет'}</h2><p>{filter === 'rewards' ? 'За выбранный период награды не поступали.' : 'За выбранный период переводов не было.'}</p><Button onClick={() => select('all')}>Показать все операции</Button></div> : <>
      {items.map((item, index) => { const date = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'}).format(item.createdAt); const prior = items[index - 1]; const priorDate = prior ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'}).format(prior.createdAt) : ''; const time = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(item.createdAt); const title = item.kind === 'transfer' ? `${item.label === 'maria' ? 'Марии' : item.label} · ${item.status === 'confirmed' ? '−' : ''}${formatBc(item.amountMinor)}` : `Награда от ${item.label} · +${formatBc(item.amountMinor)}`; return <div key={item.id} className={styles.group}>{date !== priorDate && item.status === 'confirmed' && <p className={styles.caption}>{date}</p>}<button type="button" className={styles.row} onClick={() => void navigate(item.kind === 'transfer' ? `/transfers/${encodeURIComponent(item.id)}` : `/operations/${encodeURIComponent(item.id)}`, {state: {historySearch: location.search, historyOrigin: location.state?.origin, walletOrigin: location.state?.walletOrigin ?? (location.state?.origin === 'balance' ? 'balance' : undefined), fromHistory: true}})}><span>{title}<Icon name="chevron-right" /></span><span className={styles.caption}>{item.status === 'unknown' ? `Проверяем результат · ${item.number}` : item.kind === 'transfer' ? `Перевод · Выполнен · ${time}` : `${item.description} · ${time}`}</span></button></div>; })}
      {history.length === 1 && history[0]?.status === 'confirmed' && <p className={styles.caption}>Показаны операции за сегодня</p>}
    </>}
  </div>;
}

export function ConnectedHistory({
  items,
  more,
  end,
}: {
  items: Entry[];
  more: () => void;
  end: boolean;
}): ReactElement {
  return (
    <div className={styles.page}>
      <h1>История операций</h1>
      {!items.length && <p>Операций пока нет</p>}
      {items.map((item) => (
        <div key={item.operationId}>
          <h2>
            {item.kind === 'grant' ? 'Стартовое начисление' : item.kind === 'adjust' ? 'Корректировка' :
              item.kind === 'buy' ? 'Покупка акций' : item.kind === 'sell' ? 'Продажа или выкуп акций' : 'Эмиссия'}{' '}
            · №{item.operationId}
          </h2>
          <p>
            {bc(item.amountMinor)} · Остаток {bc(item.afterMinor)}
          </p>
          <small>{new Date(item.createdAt).toLocaleString('ru-RU')}</small>
          {(item.kind === 'buy' || item.kind === 'sell') && <p>
            <Link to={'/trades?operationId=' + item.operationId} state={{fromTrading: true}}>Мой чек по операции №{item.operationId}</Link>
          </p>}
        </div>
      ))}
      {!end && !!items.length && <Button onClick={more}>Показать ещё</Button>}
    </div>
  );
}
