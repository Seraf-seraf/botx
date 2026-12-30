import {bc} from '../../shared/data/economy-client';
import type {PublishedMarket, PublishedRating} from '../../shared/data/contracts';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {Quote} from '../../shared/data/contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, pluralCount} from '../../shared/ui/market';
import styles from './MarketDetails.module.css';

const integer = new Intl.NumberFormat('ru-RU');
export function MarketMetricsPage({quote}: {quote: Quote}): ReactElement {
  const metrics = quote.metrics;
  const votes = quote.votes;
  return <article className={styles.page}>
    <h1>{quote.name} · {quote.symbol}</h1>
    <span className={styles.caption}>Цена акции</span><strong className={styles.price}>{formatBc(quote.price)}</strong>
    {metrics?.dataStatus === 'ready' ? <Card className={styles.card ?? ''}><strong>Рынок</strong>
      <div className={styles.row}><span>Капитализация</span><strong>{formatBc(metrics.issuedShares * quote.price)}</strong></div>
      <div className={styles.row}><span>Держатели</span><strong>{integer.format(metrics.holders)}</strong></div>
      <div className={styles.row}><span>Акций у игроков</span><strong>{integer.format(metrics.heldShares)} {quote.symbol}</strong></div>
      <div className={styles.row}><span>Сделки за 24 ч</span><strong>{integer.format(metrics.trades24h)}</strong></div>
      <div className={styles.row}><span>Игроки за 24 ч</span><strong>{integer.format(metrics.uniqueTraders24h)}</strong></div>
      <div className={styles.row}><span>Оборот за 24 ч</span><strong>{formatBc(metrics.turnoverMinor24h)}</strong></div>
      <div className={styles.row}><span>Обновлено</span><strong>{new Date(metrics.quoteAsOf).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'})}</strong></div>
    </Card> : <p role="status">Показатели временно недоступны</p>}
    <Link className={styles.ratingLink} to={`/asset/${quote.symbol}/vote`} state={{from: 'asset'}}><Icon name="star" size={20} /> Оценка {votes?.status === 'ready' ? `${votes.count < 3 ? '—' : (votes.scoreNumerator / votes.scoreDenominator).toFixed(2).replace('.', ',')} · ${pluralCount(votes.count, ['голос', 'голоса', 'голосов'])}` : 'недоступна'} <Icon name="chevron-right" /></Link>
    <Link className={styles.backLink} to={`/asset/${quote.symbol}`}>К акции</Link>
  </article>;
}

const marketTime = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const minuteMs = 60_000;

export function quoteTime(value: string, viewedAt: number): string {
  const age = Math.max(0, Math.floor((viewedAt - Date.parse(value)) / minuteMs));
  const relative = age === 0 ? 'только что' : age < 60 ? age + ' мин назад' : Math.floor(age / 60) + ' ч назад';
  return marketTime.format(new Date(value)) + ' (' + relative + ')';
}

export function priceTime(quote: PublishedMarket, viewedAt: number): string {
  return quote.dataStatus === 'fresh' ? quoteTime(quote.asOf, viewedAt) : marketTime.format(new Date(quote.asOf));
}

export const marketNotice = {
  fresh: '',
  stale: 'Данные устарели',
  unavailable: 'Данные Bybit пока недоступны',
  untrusted: 'История сделок не подтверждена',
} as const;

export function QuoteUpdate({quote, viewedAt}: {quote: PublishedMarket; viewedAt: number}): ReactElement {
  return <div className={styles.caption}>
    <time dateTime={quote.asOf}>Цена на {priceTime(quote, viewedAt)}</time>
    {quote.dataStatus !== 'fresh' && <p role="status" style={{color: '#ffc55b'}}>{marketNotice[quote.dataStatus]}</p>}
  </div>;
}

export function QuotePrice({amount, className}: {amount: string; className?: string}): ReactElement {
  const size = amount.length > 13 ? 'clamp(20px, 6vw, 26px)' : undefined;
  return <strong className={className} style={{fontSize: size, lineHeight: 1.2}}>{bc(amount)}</strong>;
}

export function MarketValue({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.row} style={{flexWrap: 'wrap', rowGap: 4, columnGap: 'var(--botx-space-8)', font: 'var(--botx-font-caption)'}}>
    <span>{label}</span>
    <strong style={{marginInlineStart: 'auto'}}>{value}</strong>
  </div>;
}

export function RatingSummary({summary, viewedAt}: {summary: PublishedRating | undefined; viewedAt: number}): ReactElement {
  return <Card className={styles.card ?? ''}>
    <strong>Рейтинг игроков</strong>
    {summary ? <>
      <MarketValue label="Оценка" value={summary.rank ? summary.score.replace('.', ',') + ' из 5' : '—'} />
      <MarketValue label="Оценок" value={summary.n} />
      <MarketValue label="Место" value={summary.rank ? '#' + summary.rank : 'Без места'} />
      {!summary.rank && <span className={styles.caption}>Для места в топе нужны три оценки.</span>}
      <time className={styles.caption} dateTime={summary.publishedAt}>Срез на {quoteTime(summary.publishedAt, viewedAt)}</time>
    </> : <span className={styles.caption}>Топ ещё не опубликован</span>}
    <span className={styles.caption}>Топ обновляется каждые 15 минут. Оценки не влияют на цену акции.</span>
  </Card>;
}

export function RatingLink({quote, fromMetrics = false}: {quote: PublishedMarket; fromMetrics?: boolean}): ReactElement {
  if (quote.tradingStatus === 'delisted') return <p className={styles.caption}>Оценки закрыты.</p>;
  return <Link className={styles.ratingLink} state={{fromRating: true, fromMetrics}} to={'/asset/' + quote.marketId + '/vote'}>
    <Icon name="star" size={20} /> Оценить бота <Icon name="chevron-right" />
  </Link>;
}

export function ConnectedMarketMetrics({quote, viewedAt}: {quote: PublishedMarket; viewedAt: number}): ReactElement {
  const rows: [string, string][] = [
    ['Капитализация', bc(quote.capitalizationMinor)],
    ['Выпуск', integer.format(BigInt(quote.issuedQuantity))],
    ['Держатели', integer.format(BigInt(quote.N))],
    ['Акций у игроков', integer.format(BigInt(quote.Q))],
    ['Сделки за 24 ч', integer.format(BigInt(quote.T24h))],
    ['Игроки за 24 ч', integer.format(BigInt(quote.U24h))],
    ['Оборот за 24 ч', bc(quote.turnoverMinor)],
  ];
  if (quote.availableToBuy !== undefined) rows.push(['Доступно к покупке', integer.format(BigInt(quote.availableToBuy))]);
  if (quote.pricingModel === 'amm' && quote.spreadPercent !== undefined)
    rows.push(['Разница цен покупки и продажи', quote.spreadPercent + '%']);
  return <article className={styles.page} style={{overflowWrap: 'anywhere'}}>
    <h1>Показатели {quote.ticker}</h1>
    <span className={styles.caption}>Цена акции</span>
    <QuotePrice amount={quote.priceMinor} className={styles.price ?? ''} />
    <QuoteUpdate quote={quote} viewedAt={viewedAt} />
    <Card className={styles.card ?? ''}>
      {rows.map(([name, value]): ReactElement => <MarketValue key={name} label={name} value={value} />)}
    </Card>
    {quote.pricingModel === 'amm' && <p className={styles.caption}>Цена зависит от числа акций у игроков и курса криптовалют.</p>}
    {quote.tradingStatus !== 'delisted' && <RatingSummary summary={quote.voteSummary} viewedAt={viewedAt} />}
    <RatingLink quote={quote} fromMetrics />
  </article>;
}
