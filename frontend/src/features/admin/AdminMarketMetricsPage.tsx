import {MarketValue, QuoteUpdate, RatingSummary} from '../market/MarketMetricsPage';
import {bc} from '../../shared/data/economy-client';
import type {MarketDiagnostics} from '../../shared/data/admin-contracts';
import type {ReactElement} from 'react';
import {Link, useParams} from 'react-router-dom';
import type {AppDataSource, Symbol} from '../../shared/data/contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, formatCoefficient, pluralCount} from '../../shared/ui/market';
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
      <Pair label="Держатели H" value={fixture.holders} /><Pair label="Активность L" value={fixture.activity} /><Pair label="Криптовалюты K" value={fixture.crypto} /><Pair label="Накопленный спрос S" value={fixture.accumulatedDemand} /><Pair label="Множитель спроса D" value={fixture.demand} />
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

function QuoteCalculation({market}: {market: Extract<MarketDiagnostics, {status: 'open'}>}): ReactElement {
  const date = (value: string): string => new Date(value).toLocaleString('ru-RU');
  const factors = [
    ['H', market.version === 'PriceStrategyV1' ? 'Держатели H' : 'Влияние объёма H'],
    ['K', 'Криптовалюты K'],
    ['A', 'Изменение спроса A'],
    ['S', 'Накопленный спрос S'],
    ['D', 'Множитель спроса D'],
    ['L', 'Ликвидность L'],
    ['Lwindow', 'L в начале минуты'],
  ] as const;
  const rows = factors.map(([key, label]) => ({key, label, value: formatCoefficient(market[key])}));
  const rounded = rows.filter(({value}) => value.startsWith('≈'));
  return <Card className={styles.calculation ?? ''}>
    <strong>Расчёт котировки</strong>
    <Pair label="Стратегия" value={market.version} />
    <Pair label="Точность" value={market.precisionVersion} />
    <Pair label="Ревизия" value={market.revision} />
    <Pair label="Снимок Bybit" value={market.snapshotId ?? 'Пока нет'} />
    {rows.map(({key, label, value}) => <Pair key={key} label={label} value={value} />)}
    <Pair label="Начало минуты" value={date(market.windowStart)} />
    <Pair label="Последняя покупка" value={market.lastGrowthAt ? date(market.lastGrowthAt) : 'Покупок не было'} />
    {rounded.length > 0 && <details className={styles.precision}>
      <summary>Точные значения</summary>
      {rounded.map(({key}) => <Pair key={key} label={key === 'Lwindow' ? 'L нач.' : key} value={market[key].replace('.', ',')} />)}
    </details>}
  </Card>;
}

export function ConnectedAdminMarket({market, viewedAt}: {market: MarketDiagnostics; viewedAt: number}): ReactElement {
  const count = (amount: string): string => BigInt(amount).toLocaleString('ru-RU');
  return <section className={styles.page} style={{overflowWrap: 'anywhere'}}>
    <h1>Рынок {market.ticker}</h1>
    <p>@{market.username} (рынок №{market.marketId})</p>
    {market.status === 'awaiting_open' ? <p className={styles.notice} role="status">Ожидает открытия. Котировки ещё нет.</p> :
      <QuoteUpdate quote={market} viewedAt={viewedAt} />}
    <Card className={styles.card ?? ''}>
      <strong>Стоимость и резерв</strong>
      {market.status === 'open' && <>
        <MarketValue label="Цена акции" value={bc(market.priceMinor)} />
        <MarketValue label="Капитализация" value={bc(market.capitalizationMinor)} />
      </>}
      <MarketValue label="Базовая цена" value={bc(market.basePriceMinor)} />
      <MarketValue label="Стоимость выпуска" value={bc(market.baseCapitalizationMinor)} />
      <MarketValue label="Выпуск" value={count(market.issuedQuantity)} />
      <MarketValue label="В резерве" value={count(market.reserveQuantity)} />
      {market.status === 'open' && <>
        <MarketValue label="У игроков" value={count(market.Q)} />
        <MarketValue label="Держатели" value={count(market.N)} />
      </>}
    </Card>
    {market.status === 'open' && <>
      <QuoteCalculation market={market} />
      <Card className={styles.card ?? ''}>
        <strong>Активность за 24 часа</strong>
        <MarketValue label="Сделки" value={count(market.T24h)} />
        <MarketValue label="Оборот" value={bc(market.turnoverMinor)} />
        <MarketValue label="Уникальные игроки" value={count(market.U24h)} />
      </Card>
      {market.tradingStatus !== 'delisted' && <RatingSummary summary={market.voteSummary} viewedAt={viewedAt} />}
      <Link to={'/admin/votes?marketId=' + market.marketId} state={{fromRating: true}} className={styles.navigationRow}>
        <span>Голоса за {market.ticker} <Icon name="chevron-right" /></span>
      </Link>
      <Link to="/admin/settings/quotes" className={styles.navigationRow} state={{fromPricing: true}}>
        <span>Криптокотировки <Icon name="chevron-right" /></span>
      </Link>
    </>}
  </section>;
}
