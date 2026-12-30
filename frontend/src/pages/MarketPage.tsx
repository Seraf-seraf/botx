import {marketNotice, priceTime, quoteTime} from '../features/market/MarketMetricsPage';
import {PriceChart} from '../features/market/PriceChart';
import {bc} from '../shared/data/economy-client';
import {exceedsLength} from '../shared/data/content-validation';
import type {MarketOrder, MarketPageData, PublishedMarket, RankedMarket} from '../shared/data/contracts';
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
import {formatBc, pluralCount, weekTrend} from '../shared/ui/market';
import styles from './Pages.module.css';

const filters = [{value: 'price', label: 'Цена'}, {value: 'trades', label: 'Сделки'}, {value: 'votes', label: 'Голоса'}] as const;

const maxMarketSearchCodePoints = 65;

export function marketSearchError(value: string): string | undefined {
  if (exceedsLength(value, maxMarketSearchCodePoints)) return `Введите не больше ${maxMarketSearchCodePoints} символов.`;
}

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
  const searchError = marketSearchError(query);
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
        <SearchField value={query} invalid={Boolean(searchError)} onChange={(value) => { setQueryState(value); updateParams({q: value}); }} inputRef={input} />
        {searchError && <p role="alert">{searchError}</p>}
        <FilterChips label="Рейтинг биржи" options={filters} value={sort} onChange={(value) => updateParams({sort: value === 'price' ? '' : value})} />
        {!votesError && <div className={styles.marketSort}><span>{sort === 'price' ? 'Цена акции' : sort === 'trades' ? 'Сделки за 24 ч' : 'Оценка'}</span>
          <button type="button" onClick={() => updateParams({direction: direction === 'desc' ? 'asc' : ''})} aria-label={`Сортировка: ${direction === 'desc' ? 'по убыванию' : 'по возрастанию'}`}>{direction === 'desc' ? 'По убыванию' : 'По возрастанию'}</button></div>}
        {searchError ? null : phase === 'loading' ? <LoadingState /> : votesError ? <div className={styles.votesError}><h2>Не удалось загрузить оценки</h2><Button variant="secondary" onClick={onRetry}>Повторить</Button></div> : empty ? <EmptyState icon="search" title="Бот не найден" description="Попробуйте другое название"><Button variant="secondary" onClick={reset}>Сбросить поиск</Button></EmptyState> : <section aria-label="Акции ботов" data-sort={sort} className={styles.marketResults}>
          <ul className={styles.quoteList}>{quotes.map((quote) => <QuoteRow key={quote.symbol} quote={quote} from="/" {...(sort === 'price' ? {spark: true} : {detail: sort === 'trades' ? String(quote.metrics?.trades24h ?? 0) : quote.votes?.rank ? (quote.votes.scoreNumerator / quote.votes.scoreDenominator).toFixed(2).replace('.', ',') : '—', detailCaption: sort === 'trades' ? formatBc(quote.price) : pluralCount(quote.votes?.count ?? 0, ['оценка', 'оценки', 'оценок']), subtitle: sort === 'votes' && quote.votes?.rank ? `${quote.symbol} · #${quote.votes.rank}` : quote.symbol})} />)}</ul>
        </section>}
      </>}
    </div>
  );
}

interface ConnectedMarketProps {
  balance: string | undefined;
  order: MarketOrder | undefined;
  onOrder: (order: MarketOrder | undefined) => void;
  admin: boolean;
  search: string;
  searchError: string | undefined;
  cursor: string;
  onSearch: (term: string) => void;
  data: MarketPageData | undefined;
  viewedAt: number;
  children: ReactElement | null;
}

function QuoteDetail({quote, top, viewedAt}: {
  quote: PublishedMarket | RankedMarket;
  top: MarketOrder['top'];
  viewedAt: number;
}): ReactElement {
  const price = bc(quote.priceMinor).replaceAll('\u00a0', ' ');
  if (top === 'votes' && quote.voteSummary) {
    const {score, rank, n} = quote.voteSummary;
    return <span className={rows.value}>
      <strong className={rows.amount}>{rank ? score.replace('.', ',') + ' из 5' : 'Без места'}</strong>
      <span>{pluralCount(Number(n), ['оценка', 'оценки', 'оценок'])}</span>
      {rank && <span>Место #{rank}</span>}
    </span>;
  }
  if (top === 'trades') return <span className={rows.value}>
    <strong className={rows.amount}>{BigInt(quote.T24h).toLocaleString('ru-RU')}</strong><span>{price}</span>
  </span>;
  const trend = weekTrend(quote);
  return <span className={`${rows.serverValue} ${trend ? rows.withSpark : ''}`}>
    {trend && <PriceChart variant="spark" tone={trend.tone} points={trend.points} />}
    <span className={rows.value}>
      <strong className={rows.amount}>{price}</strong>
      {trend && <span className={rows[trend.tone]}>{trend.label} за 7 дней</span>}
      {'asOf' in quote && <>
        <time dateTime={quote.asOf}>{priceTime(quote, viewedAt)}</time>
        {quote.dataStatus !== 'fresh' && <span className={rows.notice}>{marketNotice[quote.dataStatus]}</span>}
      </>}
    </span>
  </span>;
}

export function ConnectedMarketPage({admin, balance, search, searchError, cursor, onSearch, order, onOrder, data, viewedAt, children}: ConnectedMarketProps): ReactElement {
  const base = admin ? '/admin/markets' : '/markets';
  const top = order?.top ?? 'price';
  const ascending = order?.direction === 'asc';
  const page = (next: string): string => {
    const params = new URLSearchParams();
    if (order) {
      params.set('top', top);
      params.set('direction', order.direction);
    }
    if (search) params.set('q', search);
    if (next) params.set('cursor', next);
    return base + (params.size ? '?' + params : '');
  };
  return <div className={styles.market}>
    <div className={styles.heading}>
      <h1>{admin ? 'Рынки' : 'Биржа'}</h1>
      {!admin && <Link to="/balance" className={`${styles.balanceLink} ${styles.marketBalance}`}
        aria-label={balance === undefined ? 'Баланс' : 'Баланс · ' + bc(balance)}>
        {balance === undefined ? 'Баланс' : bc(balance)}
      </Link>}
    </div>
    <SearchField value={search} invalid={Boolean(searchError)} onChange={onSearch} />
    {searchError && <p role="alert">{searchError}</p>}
    <FilterChips label="Рейтинг биржи" options={filters} value={top}
      onChange={(value: MarketOrder['top']): void => onOrder({top: value, direction: 'desc'})} />
    <div className={styles.marketSort}>
      <span>{top === 'trades' ? 'Сделки за 24 ч' : top === 'votes' ? 'Оценка' : order ? 'Цена акции' : 'Текущая цена'}</span>
      <button type="button" onClick={(): void => onOrder({top, direction: ascending ? 'desc' : 'asc'})}>
        {ascending ? 'По возрастанию' : 'По убыванию'}
      </button>
    </div>
    {data?.publishedAt && <time className={styles.caption} dateTime={data.publishedAt}>
      Срез на {quoteTime(data.publishedAt, viewedAt)}
    </time>}
    {children}
    {data && (data.publishedAt === null ?
      <EmptyState icon="search" title="Топ ещё не опубликован" description="Топ обновляется каждые 15 минут.">
        <Button variant="secondary" onClick={(): void => onOrder(undefined)}>К текущим ценам</Button>
      </EmptyState> :
      data.items.length ?
      <ul className={styles.quoteList} aria-label="Акции ботов">
        {data.items.map((quote: PublishedMarket | RankedMarket): ReactElement => (
          <li key={quote.marketId} className={rows.row}>
            <Link to={admin ? '/admin/markets/' + quote.marketId + '/metrics' : '/asset/' + quote.marketId}
              state={{fromPricing: true}} className={`${rows.link} ${rows.serverLink}`}>
              <span className={rows.asset}>
                <span className={rows.assetIcon}><Icon name="robot" /></span>
                <span className={rows.identity}>
                  <span className={rows.name}>{quote.ticker}</span>
                  <span className={rows.caption}>@{quote.username}</span>
                </span>
              </span>
              <QuoteDetail quote={quote} top={top} viewedAt={viewedAt} />
            </Link>
          </li>
        ))}
      </ul>
     : <EmptyState icon="search" title={search ? 'Бот не найден' : 'Нет опубликованных рынков'}
      description={search ? 'Проверьте имя бота или тикер' : 'Здесь появятся котировки открытых рынков.'}>
      {search && <Button variant="secondary" onClick={(): void => onSearch('')}>Сбросить поиск</Button>}
    </EmptyState>)}
    {data?.nextCursor && <Link className={styles.marketPageLink} to={page(data.nextCursor)}>Следующая страница</Link>}
    {cursor && <Link className={styles.marketPageLink} to={page('')}>В начало списка</Link>}
    {order && data?.publishedAt !== null && <Button variant="secondary" onClick={(): void => onOrder(undefined)}>К текущим ценам</Button>}
  </div>;
}
