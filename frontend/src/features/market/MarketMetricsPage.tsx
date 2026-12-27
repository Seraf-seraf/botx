import {bc} from '../../shared/data/economy-client';
import type {PublishedMarket} from '../../shared/data/contracts';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {Quote} from '../../shared/data/contracts';
import {Card} from '../../shared/ui/Card';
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
    <Link className={styles.ratingLink} to={`/asset/${quote.symbol}/vote`} state={{from: 'asset'}}>☆ &nbsp; Оценка {votes?.status === 'ready' ? `${votes.count < 3 ? '—' : (votes.scoreNumerator / votes.scoreDenominator).toFixed(2).replace('.', ',')} · ${pluralCount(votes.count, ['голос', 'голоса', 'голосов'])}` : 'недоступна'} <span>›</span></Link>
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
  return marketTime.format(new Date(value)) + ' · ' + relative;
}

export const marketNotice = {
  fresh: '',
  stale: 'Данные устарели',
  unavailable: 'Данные Bybit пока недоступны',
  untrusted: 'История сделок не подтверждена',
} as const;

export function QuoteUpdate({quote, viewedAt}: {quote: PublishedMarket; viewedAt: number}): ReactElement {
  return <div className={styles.caption}>
    <time dateTime={quote.asOf}>Обновлено {quoteTime(quote.asOf, viewedAt)}</time>
    {quote.dataStatus !== 'fresh' && <p role="status" style={{color: '#ffc55b'}}>{marketNotice[quote.dataStatus]}</p>}
  </div>;
}

export function QuotePrice({amount, className}: {amount: string; className?: string}): ReactElement {
  const size = amount.length > 13 ? 'clamp(20px, 6vw, 26px)' : undefined;
  return <strong className={className} style={{fontSize: size, lineHeight: 1.2}}>{bc(amount)}</strong>;
}

export function MarketValue({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.row} style={{flexWrap: 'wrap', rowGap: 4, font: 'var(--botx-font-caption)'}}>
    <span>{label}</span>
    <strong style={{marginInlineStart: 'auto'}}>{value}</strong>
  </div>;
}

export function ConnectedMarketMetrics({quote, viewedAt}: {quote: PublishedMarket; viewedAt: number}): ReactElement {
  const rows = [
    ['Капитализация', bc(quote.capitalizationMinor)],
    ['Выпуск', integer.format(BigInt(quote.issuedQuantity))],
    ['Держатели', integer.format(BigInt(quote.N))],
    ['Акций у игроков', integer.format(BigInt(quote.Q))],
    ['Сделки за 24 ч', integer.format(BigInt(quote.T24h))],
    ['Игроки за 24 ч', integer.format(BigInt(quote.U24h))],
    ['Оборот за 24 ч', bc(quote.turnoverMinor)],
    ['Активность L', quote.L.replace('.', ',')],
  ] as const;
  return <article className={styles.page} style={{overflowWrap: 'anywhere'}}>
    <h1>Показатели рынка · {quote.ticker}</h1>
    <span className={styles.caption}>Цена акции</span>
    <QuotePrice amount={quote.priceMinor} className={styles.price ?? ''} />
    <QuoteUpdate quote={quote} viewedAt={viewedAt} />
    <Card className={styles.card ?? ''}>
      {rows.map(([name, value]): ReactElement => <MarketValue key={name} label={name} value={value} />)}
    </Card>
    <p className={styles.caption}>Коэффициент L зависит от числа уникальных игроков, совершивших сделки за последние 24 часа. Каждый игрок учитывается один раз.</p>
  </article>;
}
