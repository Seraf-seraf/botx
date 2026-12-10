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
