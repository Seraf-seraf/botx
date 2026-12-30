import type {PersonalReceipt, Portfolio, PortfolioPosition, TradingPage} from '../shared/data/contracts';
import {bc} from '../shared/data/economy-client';
import panel from '../features/admin/AdminInitialBalancePage.module.css';
import {useState} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import {historySince, PriceChart} from '../features/market/PriceChart';
import type {AppSnapshot, Quote} from '../shared/data/contracts';
import {Badge} from '../shared/ui/Badge';
import {Card} from '../shared/ui/Card';
import {EmptyState} from '../shared/ui/EmptyState';
import {FilterChips} from '../shared/ui/FilterChips';
import {useMarketPath} from '../shared/ui/MarketNavigation';
import {OperationList} from '../shared/ui/OperationList';
import {QuoteRow} from '../shared/ui/QuoteRow';
import {changePercent, formatBc, pluralCount, signedPercent, weekTrend} from '../shared/ui/market';
import styles from './Pages.module.css';

const segments = [
  {value: 'assets', label: 'Активы'},
  {value: 'history', label: 'История'},
] as const;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type Segment = (typeof segments)[number]['value'];

export function PortfolioPage({snapshot, tradeQuote}: {snapshot: AppSnapshot; tradeQuote?: Quote}): ReactElement {
  const [segment, setSegment] = useState<Segment>('assets');
  const positions = snapshot.quotes.flatMap((quote) => {
    const holding = snapshot.holdings[quote.symbol];
    return holding ? [{quote, holding, value: quote.price * holding.quantity}] : [];
  }).sort((left, right) => right.value - left.value);
  const value = positions.reduce((sum, position) => sum + position.value, 0);
  const cost = positions.reduce((sum, position) => sum + position.holding.cost, 0);
  const profit = value - cost;
  const tone = profit >= 0 ? 'positive' : 'negative';
  const prices = historySince(positions[0]?.quote.history ?? [], WEEK_MS);
  const curve = prices.map(({at}, index) => ({
    at,
    price: positions.reduce((sum, {quote, holding}) => sum +
      (quote.history.at(index - prices.length)?.price ?? quote.price) * holding.quantity, 0),
  }));

  if (tradeQuote) {
    const quantity = snapshot.holdings[tradeQuote.symbol]?.quantity ?? 0;
    const balance = formatBc(snapshot.balance).replace(/,(\d) BC$/, ',$10 BC');
    return (
      <div className={styles.tradePortfolio}>
        <h1>Портфель</h1>
        <Card className={styles.tradeBalance ?? ''}>
          <p className={styles.caption}>Доступно</p>
          <strong className={styles.total}>{balance}</strong>
        </Card>
        <Card className={styles.tradePosition ?? ''}>
          <h2>{tradeQuote.name}</h2>
          <dl>
            <div><dt>Количество акций</dt><dd>{quantity} шт.</dd></div>
            <div><dt>Цена акции</dt><dd>{formatBc(tradeQuote.price)}</dd></div>
            <div><dt>Стоимость позиции</dt><dd>{formatBc(tradeQuote.price * quantity)}</dd></div>
          </dl>
        </Card>
        <Link to="/" className={styles.emptyAction}>На биржу</Link>
      </div>
    );
  }

  return (
    <div className={`${styles.page} ${positions.length ? '' : styles.emptyPortfolio}`}>
      <h1>Портфель</h1>
      <Card className={`${styles.portfolioSummary} ${positions.length ? '' : styles.emptySummary}`}>
        <p className={styles.caption}>Стоимость активов</p>
        <strong className={styles.total}>{formatBc(value)}</strong>
        {positions.length > 0 && (
          <>
            <div>
              <Badge tone={tone}>
                {profit >= 0 ? '↗ +' : '↘ −'}{formatBc(Math.abs(profit))} ({signedPercent(changePercent(value, cost))})
              </Badge>
            </div>
            <PriceChart variant="card" tone={tone} points={curve} />
            <p className={styles.axisLabel}>7 дней</p>
          </>
        )}
      </Card>
      {positions.length === 0 && segment === 'assets' ? (
        <EmptyState icon="briefcase" title="Пока нет акций" description="Выберите первого бота на бирже">
          <Link to="/" className={styles.emptyAction}>На биржу</Link>
        </EmptyState>
      ) : (
      <section className={styles.section} aria-labelledby="portfolio-holdings">
        <h2 id="portfolio-holdings">Мои акции</h2>
        <FilterChips label="Портфель" options={segments} value={segment} onChange={setSegment} />
        {segment === 'history' ? <OperationList operations={snapshot.operations.filter(({kind}) => kind === 'buy' || kind === 'sell')} /> : (
            <>
              <p className={styles.tiny}>{pluralCount(positions.length, ['актив', 'актива', 'активов'])} · изменение цены за 7 дней</p>
              <ul className={styles.quoteList}>
                {positions.map(({quote, holding, value: total}) => (
                  <QuoteRow key={quote.symbol} quote={quote} from="/portfolio" amount={total} subtitle={`${pluralCount(holding.quantity, ['акция', 'акции', 'акций'])}${quote.tradingStatus === 'sell-only' ? ' · только продажа' : quote.tradingStatus === 'delisted' ? ' · исключена из торгов' : ''}`} />
                ))}
              </ul>
            </>
          )}
      </section>
      )}
    </div>
  );
}

function WeeklyChange({position}: {position: PortfolioPosition}): ReactElement | null {
  const trend = weekTrend(position);
  return trend ? <small>Цена акции за 7 дней · {trend.label}</small> : null;
}

export function ConnectedPortfolio({portfolio: pf}: {portfolio: Portfolio}): ReactElement {
  const marketPath = useMarketPath();
  return <section className={styles.page}>
    <div className={styles.heading}>
      <h1>Портфель</h1>
      <Link to="/trades" state={{fromTrading: true}}>История сделок</Link>
    </div>
    <Card className={panel.card ?? ''}>
      <span className={styles.caption}>Оценка по текущим котировкам</span>
      <strong className={styles.total}>{bc(pf.valueMinor)}</strong>
      <div className={panel.pair}><span>Доступно</span><strong>{bc(pf.availableMinor)}</strong></div>
      <div className={panel.pair}><span>Себестоимость</span><strong>{bc(pf.costMinor)}</strong></div>
      <div className={panel.pair}><span>Изменение стоимости</span><strong>
        {bc(pf.unrealizedMinor)}{pf.returnPercent && ' · ' + pf.returnPercent.replace('.', ',') + '%'}
      </strong></div>
      <div className={panel.pair}><span>Результат продаж</span><strong>{bc(pf.realizedMinor)}</strong></div>
    </Card>
    {!pf.items.length ? <EmptyState icon="briefcase" title="Пока нет акций" description="Выберите первого бота на бирже">
      <Link to={marketPath} className={styles.emptyAction}>На биржу</Link>
    </EmptyState> : <>
      <h2>Мои акции</h2>
      {pf.items.map((p: PortfolioPosition): ReactElement => <Link key={p.marketId} className={panel.row}
        to={'/asset/' + p.marketId} state={{fromPricing: true}}>
        <span><strong>{p.ticker}</strong><strong>{bc(p.valueMinor)}</strong></span>
        <small>@{p.username} · {p.quantity} шт. × {bc(p.priceMinor)}</small>
        <WeeklyChange position={p} />
        <small>Себестоимость · {bc(p.costMinor)}</small>
        <small>К себестоимости · {bc(p.unrealizedMinor)}{p.returnPercent && ' · ' + p.returnPercent.replace('.', ',') + '%'}</small>
        <small>Результат продаж · {bc(p.realizedMinor)}</small>
        <small>В портфеле {p.sharePercent.replace('.', ',')}% · В выпуске {p.issuePercent.replace('.', ',')}%</small>
        {p.status === 'sell_only' && <strong>Идёт исключение. {p.buyoutPending
          ? 'Выкуп отложен. Акции останутся у вас до пополнения резерва.' : 'Условия на странице рынка.'}</strong>}
        {p.status === 'suspended' && <strong>Торги приостановлены</strong>}
      </Link>)}
    </>}
  </section>;
}

export function ConnectedTrades({page}: {page: TradingPage<PersonalReceipt>}): ReactElement {
  return <section className={styles.section}>
    <h1>История сделок</h1>
    {!page.items.length && <p>Сделок пока нет.</p>}
    {page.items.map((r: PersonalReceipt): ReactElement => <Link key={r.id} to={'/trades/' + r.id}
      state={{fromTrading: true}} className={panel.row}>
      <span><strong>{r.runId ? 'Выкуп' : r.side === 'buy' ? 'Покупка' : 'Продажа'} {r.ticker}</strong>
        <strong>{r.side === 'buy' ? '−' : '+'}{bc(r.netMinor)}</strong>
      </span>
      <small>{r.priceBasis === 'average' ? `${r.quantity} шт., средняя цена ${bc(r.priceMinor)}, стоимость ${bc(r.grossMinor)}` : `${r.quantity} шт. по ${bc(r.priceMinor)}`}, комиссия {bc(r.feeMinor)}</small>
      {r.executionMode && <small>{r.executionMode === 'market' ? 'Исполнено по текущей цене' : 'Цена зафиксирована'}</small>}
      <small>Операция №{r.operationId}</small>
      <small>{new Date(r.executedAt).toLocaleString('ru-RU')}</small>
    </Link>)}
    <Link to="/portfolio">Мой портфель</Link>
  </section>;
}
