import {useCallback, useEffect, useRef} from 'react';
import type {ReactElement} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {useLiveData} from '../../app/ServerPricingRoutes';
import type {DividendDay, DividendReport, MarketDividends, MyDividends} from '../../shared/data/dividends-client';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {Pagination} from '../../shared/ui/Pagination';
import styles from './DividendViews.module.css';

const status: Record<DividendDay['status'], string> = {
  paid: 'Выплачено',
  calculated: 'Ожидает выплаты',
  pending_reserve: 'Ожидает пополнения кошелька бота',
  no_payout: 'Без выплаты',
};

export function period(day: string): string {
  return day.split('-').reverse().join('.') + ' UTC';
}

export function DividendStart({day}: {day: string}): ReactElement {
  const start = day + 'T00:00:00Z';
  const local = new Date(start).toLocaleString('ru-RU', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  });
  return <time dateTime={start}>{local.replace(' в ', ', ')}</time>;
}

function percent(value: string): string {
  return value.replace('.', ',') + '%';
}

export function MarketYield({data}: {data: MarketDividends}): ReactElement {
  const {latest} = data;
  return <section className={styles.block} aria-label="Дивиденды">
    {latest && <>
      <div className={styles.line}><span>Дивидендная доходность</span><strong>{percent(latest.rate)}</strong></div>
      <small>База {percent(latest.baseRate)} · Бонус {percent(latest.bonusRate)}</small>
      <small>За {period(latest.day)} · {status[latest.status]}</small>
    </>}
    {!data.enabled ? <small>Начисление дивидендов отключено</small> :
      !latest && <small>Дивиденды ещё не рассчитаны</small>}
  </section>;
}

export function PersonalDividends({source}: {source: ServerSource}): ReactElement {
  const [params] = useSearchParams();
  const cursor = params.get('dividendsCursor') ?? '';
  const read = useCallback((signal: AbortSignal): Promise<MyDividends> =>
    source.dividends.personal(cursor, signal), [source, cursor]);
  const {data, notice} = useLiveData(read);
  const last = useRef<{source: ServerSource; paid: string} | undefined>(undefined);
  useEffect((): void => {
    if (!data) return;
    if (data.paidMinor !== '0' && (last.current?.source !== source || last.current.paid !== data.paidMinor)) {
      void source.refresh();
    }
    last.current = {source, paid: data.paidMinor};
  }, [source, data]);
  return <section className={styles.block} aria-label="Мои дивиденды">
    {notice}
    {data && <>
      <div className={styles.line}><span>Получено за всё время</span><strong>{bc(data.paidMinor)}</strong></div>
      <div className={styles.line}><span>Ожидает выплаты</span><strong>{bc(data.pendingMinor)}</strong></div>
      {data.pendingMinor !== '0' && <small>Ожидаемые выплаты не входят в доступный баланс.</small>}
      {!data.items.length && <p>Начислений пока нет</p>}
    </>}
    <Pagination param="dividendsCursor" next={data?.nextCursor} loading={!data} />
    {data?.items.map((item) => <div key={item.marketId + item.day} className={styles.row}>
      <div className={styles.line}><strong>{item.ticker}</strong><strong>{bc(item.amountMinor)}</strong></div>
      <small>За {period(item.day)} · {status[item.status]}</small>
      {item.operationId && <Link to={'/operations/' + item.operationId} state={{fromWallet: true}}>
        Чек №{item.operationId}
      </Link>}
    </div>)}
  </section>;
}

export function AdminDividends({source}: {source: ServerSource}): ReactElement {
  const [params] = useSearchParams();
  const cursor = params.get('dividendsCursor') ?? '';
  const read = useCallback((signal: AbortSignal): Promise<DividendReport> =>
    source.dividends.report(cursor, signal), [source, cursor]);
  const {data, notice} = useLiveData(read);
  return <section className={styles.block} aria-label="Дивиденды">
    <div className={styles.line}><h2>Дивиденды</h2><Link to="/admin/settings/dividends">Настроить</Link></div>
    {notice}
    {data && <>
      {[data.current, data.next].map((p) => <small key={p.day}>
        {period(p.day)} · {p.enabled ? 'База ' + percent(p.baseRate) + ', бонус до ' + percent(p.maxBonusRate) +
          ', доля издержек ' + percent(p.costShareRate) : 'Отключены'}
      </small>)}
      {!data.items.length && <p>Расчётов пока нет</p>}
    </>}
    <Pagination param="dividendsCursor" next={data?.nextCursor} loading={!data} />
    {data?.items.map((item) => <div key={item.marketId + item.day} className={styles.row}>
      <div className={styles.line}><strong>{item.ticker}</strong><span>{percent(item.rate)}</span></div>
      <small>За {period(item.day)} · {status[item.status]}</small>
      <span>База {bc(item.baseMinor)} · Бонус {bc(item.bonusMinor)}</span>
      {item.status === 'pending_reserve' && item.deficitMinor && <strong>Не хватает {bc(item.deficitMinor)}</strong>}
    </div>)}
  </section>;
}
