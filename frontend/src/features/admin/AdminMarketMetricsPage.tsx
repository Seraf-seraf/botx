import type {ReactElement} from 'react';
import {Link, useParams} from 'react-router-dom';
import type {AppDataSource, Symbol} from '../../shared/data/contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, pluralCount} from '../../shared/ui/market';
import styles from './AdminMarketDetails.module.css';

const MINOR_UNITS_PER_BC = 100;

function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

export function AdminMarketMetricsPage({source, reserveOnly = false, priceOnly = false}: {source: AppDataSource; reserveOnly?: boolean; priceOnly?: boolean}): ReactElement {
  const {symbol = ''} = useParams();
  const result = source.getAdminMarketMetrics(symbol as Symbol);
  if (!result.ok || reserveOnly && symbol !== 'QST') return <section className={styles.page}><h1>Показатели рынка</h1><p role="alert">{!result.ok && result.reason === 'denied' ? 'Недостаточно прав' : 'Показатели недоступны'}</p><Link to="/admin/markets">К рынкам</Link></section>;
  const m = result.metrics;
  const count = (value: number): string => value.toLocaleString('ru-RU');
  if (priceOnly) {
    const fixture = m.priceFixture;
    return <section className={styles.page}><h1>Расчёт котировки</h1>{fixture ? <><Card className={styles.card ?? ''}><strong>{m.name} · {m.symbol}</strong>
      <Pair label="Котировка" value={`${(fixture.priceMinor / MINOR_UNITS_PER_BC).toLocaleString('ru-RU', {minimumFractionDigits: 2, maximumFractionDigits: 2})} BC`} /><Pair label="Базовая цена" value={formatBc(fixture.basePriceMinor)} />
      <Pair label="Держатели H" value={fixture.holders} /><Pair label="Активность L" value={fixture.activity} /><Pair label="Криптовалюты K" value={fixture.crypto} /><Pair label="Накопленный спрос S" value={fixture.accumulatedDemand} /><Pair label="Спрос D" value={fixture.demand} />
    </Card><Card className={styles.card ?? ''}><strong>Состояние расчёта</strong><Pair label="Стратегия" value={fixture.strategy} /><Pair label="Время расчёта" value={fixture.calculatedAt} /><Pair label="Криптокотировки" value={fixture.cryptoAt} /><Pair label="Последняя покупка" value={fixture.lastBuyAt} /></Card></> : <p role="status">Расчёт недоступен</p>}<Link className={styles.action} to={`/admin/markets/${encodeURIComponent(symbol)}`}>К рынку</Link></section>;
  }
  if (reserveOnly) return <section className={styles.page}><h1>Резервы {m.name}</h1><Card className={styles.card ?? ''}><strong>Резервы рынка</strong><Pair label="В резерве" value={`${count(m.reserveShares)} ${m.symbol}`} /><Pair label="У держателей" value={`${count(m.heldShares)} ${m.symbol}`} /></Card><Card className={styles.card ?? ''}><strong>Рыночная оценка</strong><Pair label="Цена" value={formatBc(m.priceMinor)} /><Pair label="Выпуск" value={`${count(m.issuedShares)} ${m.symbol}`} /><Pair label="Капитализация" value={formatBc(m.capitalizationMinor)} /></Card><Link to={`/admin/markets/${encodeURIComponent(symbol)}`}>К рынку</Link></section>;
  const time = (value: number): string => new Date(value).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'});
  const votes = source.getSnapshot().quotes.find((quote) => quote.symbol === symbol)?.votes;
  return <section className={styles.page}><h1>{m.name} · {m.symbol}</h1><Card className={styles.card ?? ''}><strong>Котировка</strong>
    <Pair label="Цена акции" value={formatBc(m.priceMinor)} /><Pair label="Базовая цена" value={formatBc(m.basePriceMinor)} />
    <Pair label="Капитализация" value={formatBc(m.capitalizationMinor)} /><Pair label="Обновлено" value={time(m.quoteAsOf)} />
  </Card><Card className={styles.card ?? ''}><strong>Акции и сделки</strong>
    <Pair label="Выпуск" value={`${count(m.issuedShares)} ${m.symbol}`} /><Pair label="В резерве" value={`${count(m.reserveShares)} ${m.symbol}`} />
    <Pair label="У держателей" value={`${count(m.heldShares)} ${m.symbol}`} /><Pair label="Держатели" value={count(m.holders)} />
    <Pair label="Сделки за 24 ч" value={count(m.trades24h)} /><Pair label="Игроки за 24 ч" value={count(m.uniqueTraders24h)} />
    <Pair label="Последняя покупка" value={m.lastBuyAt === undefined ? '—' : time(m.lastBuyAt)} />
  </Card>{m.dataStatus === 'stale' && <p role="status">Данные устарели</p>}<Link className={styles.navigationRow} to={`/admin/markets/${encodeURIComponent(symbol)}/price`}><span>Расчёт котировки <Icon name="chevron-right" /></span>{m.priceFixture && <small>Стратегия {m.priceFixture.strategy}</small>}</Link><Link className={styles.navigationRow} to={`/admin/votes/${encodeURIComponent(symbol)}`}><span>Голосование <Icon name="chevron-right" /></span>{votes?.status === 'ready' && <small>{votes.count < 3 ? '—' : (votes.scoreNumerator / votes.scoreDenominator).toFixed(2).replace('.', ',')} · {pluralCount(votes.count, ['оценка', 'оценки', 'оценок'])}</small>}</Link></section>;
}
