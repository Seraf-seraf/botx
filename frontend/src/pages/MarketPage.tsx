import {marketNotice, quoteTime} from '../features/market/MarketMetricsPage';
import {bc} from '../shared/data/economy-client';
import type {MarketPageData, PublishedMarket} from '../shared/data/contracts';
import {Icon} from '../shared/ui/Icon';
import rows from '../shared/ui/QuoteRow.module.css';
import {useLayoutEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Link, useLocation, useNavigationType, useSearchParams} from 'react-router-dom';
import {compareMarketEntries} from '../shared/data/demo-exchange';
import type {MarketDirection, MarketEntry, MarketSort} from '../shared/data/demo-exchange';
import type {AppSnapshot, Quote} from '../shared/data/contracts';
import {EmptyState} from '../shared/ui/EmptyState';
import {ErrorState} from '../shared/ui/ErrorState';
import {Button} from '../shared/ui/Button';
import {LoadingState} from '../shared/ui/LoadingState';
import {FilterChips} from '../shared/ui/FilterChips';
import {QuoteRow} from '../shared/ui/QuoteRow';
import {SearchField} from '../shared/ui/SearchField';
import {formatBc, pluralCount} from '../shared/ui/market';
import styles from './Pages.module.css';

const filters = [{value: 'price', label: 'Цена'}, {value: 'trades', label: 'Сделки'}, {value: 'votes', label: 'Голоса'}] as const;

function entry(quote: Quote): MarketEntry {
  return {symbol: quote.symbol, price: quote.price, trades: quote.metrics?.trades24h ?? 0,
    sum: (quote.votes?.scoreNumerator ?? 15) - 15, count: quote.votes?.count ?? 0, tieOrder: quote.votes?.tieOrder ?? 0};
}

export function MarketPage({snapshot, onRetry}: {snapshot: AppSnapshot; onRetry: () => void}): ReactElement {
  const [params, setParams] = useSearchParams();
  const navigationType = useNavigationType();
  const {key: locationKey} = useLocation();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQueryState] = useState(() => params.get('q') ?? '');
  const [lastPopKey, setLastPopKey] = useState(locationKey);
  const latestParams = useRef(new URLSearchParams(params));
  const sort: MarketSort = filters.find(({value}) => value === params.get('sort'))?.value ?? 'price';
  const direction: MarketDirection = params.get('direction') === 'asc' ? 'asc' : 'desc';
  if (navigationType === 'POP' && locationKey !== lastPopKey) { setLastPopKey(locationKey); setQueryState(params.get('q') ?? ''); }
  useLayoutEffect(() => { if (navigationType === 'POP') latestParams.current = new URLSearchParams(params); }, [locationKey, navigationType, params]);
  function updateParams(changes: Record<string, string>): void {
    const next = new URLSearchParams(latestParams.current);
    for (const [key, value] of Object.entries(changes)) { if (value) next.set(key, value); else next.delete(key); }
    latestParams.current = next;
    setParams(next, {replace: true});
  }
  const search = query.trim().toLocaleLowerCase('ru-RU');
  const quotes = snapshot.quotes.filter((quote) => quote.tradingStatus !== 'delisted' && `${quote.name} ${quote.symbol}`.toLocaleLowerCase('ru-RU').includes(search))
    .sort((a, b) => compareMarketEntries(entry(a), entry(b), sort, direction));
  const phase = snapshot.marketStatus;
  const votesError = sort === 'votes' && quotes.some((quote) => quote.votes?.status === 'error');
  const empty = phase === 'ready' && !quotes.length;
  function reset(): void { setQueryState(''); updateParams({q: ''}); input.current?.focus(); }
  return (
    <div className={`${styles.market} ${empty || phase === 'error' ? styles.marketState : ''}`} data-view={empty ? 'empty-search' : phase}>
      <div className={styles.heading}><h1>Биржа</h1><Link to="/balance" className={`${styles.balanceLink} ${styles.marketBalance}`} aria-label={`Баланс: ${formatBc(snapshot.balance)}`}>{formatBc(snapshot.balance)}</Link></div>
      {phase === 'error' ? <ErrorState onRetry={() => { updateParams({demo: ''}); onRetry(); }} /> : <>
        <SearchField value={query} onChange={(value) => { setQueryState(value); updateParams({q: value}); }} inputRef={input} />
        <FilterChips label="Рейтинг биржи" options={filters} value={sort} onChange={(value) => updateParams({sort: value === 'price' ? '' : value})} />
        {!votesError && <div className={styles.marketSort}><span>{sort === 'price' ? 'Цена акции' : sort === 'trades' ? 'Сделки за 24 ч' : 'Оценка'}</span>
          <button type="button" onClick={() => updateParams({direction: direction === 'desc' ? 'asc' : ''})} aria-label={`Сортировка: ${direction === 'desc' ? 'по убыванию' : 'по возрастанию'}`}>{direction === 'desc' ? 'По убыванию' : 'По возрастанию'}</button></div>}
        {phase === 'loading' ? <LoadingState /> : votesError ? <div className={styles.votesError}><h2>Не удалось загрузить оценки</h2><Button variant="secondary" onClick={onRetry}>Повторить</Button></div> : empty ? <EmptyState icon="search" title="Бот не найден" description="Попробуйте другое название"><Button variant="secondary" onClick={reset}>Сбросить поиск</Button></EmptyState> : <section aria-label="Акции ботов" data-sort={sort} className={styles.marketResults}>
          <ul className={styles.quoteList}>{quotes.map((quote) => <QuoteRow key={quote.symbol} quote={quote} from="/" {...(sort === 'price' ? {spark: true} : {detail: sort === 'trades' ? String(quote.metrics?.trades24h ?? 0) : quote.votes?.rank ? (quote.votes.scoreNumerator / quote.votes.scoreDenominator).toFixed(2).replace('.', ',') : '—', detailCaption: sort === 'trades' ? formatBc(quote.price) : pluralCount(quote.votes?.count ?? 0, ['оценка', 'оценки', 'оценок']), subtitle: sort === 'votes' && quote.votes?.rank ? `${quote.symbol} · #${quote.votes.rank}` : quote.symbol})} />)}</ul>
        </section>}
      </>}
    </div>
  );
}

interface ConnectedMarketProps {
  admin: boolean;
  search: string;
  cursor: string;
  onSearch: (term: string) => void;
  data: MarketPageData | undefined;
  viewedAt: number;
  children: ReactElement | null;
}

export function ConnectedMarketPage({admin, search, cursor, onSearch, data, viewedAt, children}: ConnectedMarketProps): ReactElement {
  const base = admin ? '/admin/markets' : '/markets';
  const page = (next: string): string => {
    const params = new URLSearchParams();
    if (search) params.set('q', search);
    if (next) params.set('cursor', next);
    return base + (params.size ? '?' + params : '');
  };
  return <div className={styles.market} style={{overflowWrap: 'anywhere'}}>
    <h1>{admin ? 'Рынки' : 'Биржа'}</h1>
    <SearchField value={search} onChange={onSearch} />
    {children}
    {data && (data.items.length ? <>
      <div className={styles.marketSort}><span>Акции ботов</span><span>Цена по убыванию</span></div>
      <ul className={styles.quoteList} aria-label="Акции ботов">
        {data.items.map((quote: PublishedMarket): ReactElement => (
          <li key={quote.marketId} className={rows.row}>
            <Link to={admin ? '/admin/markets/' + quote.marketId + '/metrics' : '/asset/' + quote.marketId}
              state={{fromPricing: true}} className={rows.link} style={{gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 46%)', paddingBlock: 8}}>
              <span className={rows.asset}>
                <span className={rows.assetIcon}><Icon name="robot" /></span>
                <span className={rows.identity}>
                  <span className={rows.name}>{quote.ticker}</span>
                  <span className={rows.caption}>@{quote.username}</span>
                </span>
              </span>
              <span className={rows.value}>
                <strong className={rows.amount}>{bc(quote.priceMinor).replaceAll('\u00a0', ' ')}</strong>
                <time dateTime={quote.asOf}>{quoteTime(quote.asOf, viewedAt)}</time>
                {quote.dataStatus !== 'fresh' && <span style={{color: '#ffc55b'}}>{marketNotice[quote.dataStatus]}</span>}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </> : <EmptyState icon="search" title={search ? 'Бот не найден' : 'Нет опубликованных рынков'}
      description={search ? 'Проверьте имя бота или тикер' : 'Здесь появятся котировки открытых рынков.'}>
      {search && <Button variant="secondary" onClick={(): void => onSearch('')}>Сбросить поиск</Button>}
    </EmptyState>)}
    {data?.nextCursor && <Link className={styles.balanceLink} style={{paddingBlock: 12}} to={page(data.nextCursor)}>Следующая страница</Link>}
    {cursor && <Link style={{paddingBlock: 12}} to={page('')}>В начало списка</Link>}
  </div>;
}
