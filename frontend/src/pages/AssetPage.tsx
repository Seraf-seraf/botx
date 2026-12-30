import {QuotePrice, QuoteUpdate, RatingLink} from '../features/market/MarketMetricsPage';
import {bc} from '../shared/data/economy-client';
import type {AssetData} from '../shared/data/pricing-client';
import {daysPerWeek} from '../shared/data/contracts';
import type {MarketPoint, MarketRange} from '../shared/data/contracts';
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Link, useBlocker, useLocation, useNavigate} from 'react-router-dom';
import {historySince, PriceChart} from '../features/market/PriceChart';
import {TradeSheet} from '../features/trading/TradeSheet';
import type {AppSnapshot, OperationResult, PaymentResult, Quote, TradeOrder, TradeSide} from '../shared/data/contracts';
import type {WalletResult} from '../shared/data/wallet-contracts';
import {Badge} from '../shared/ui/Badge';
import {Button} from '../shared/ui/Button';
import {FilterChips} from '../shared/ui/FilterChips';
import {Icon} from '../shared/ui/Icon';
import {changePercent, formatBc, priceChart, signedPercent} from '../shared/ui/market';
import styles from './AssetPage.module.css';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = HOUR_MS * 24;

const ranges = [
  {value: 'hour', label: '1Ч', ms: HOUR_MS},
  {value: 'day', label: '1Д', ms: DAY_MS},
  {value: 'week', label: '7Д', ms: daysPerWeek * DAY_MS},
  {value: 'month', label: '30Д', ms: 30 * DAY_MS},
] as const;

type Range = (typeof ranges)[number]['value'];
const dateAxis = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short'});
const timeAxis = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'});

interface AssetProps {
  quote: Quote;
  snapshot: AppSnapshot;
  side?: TradeSide;
  onBack: () => void;
  onRetryMarket: () => void;
  onTrade: (side: TradeSide, order: TradeOrder) => Promise<OperationResult>;
  onCheckTrade: (id: string) => Promise<OperationResult>;
  onCheckPayment: (id: string) => Promise<PaymentResult>;
  onCheckWallet: (id: string) => Promise<WalletResult>;
}

export function AssetPage({quote, snapshot, side, onBack, onRetryMarket, onTrade, onCheckTrade, onCheckPayment, onCheckWallet}: AssetProps): ReactElement {
  const [range, setRange] = useState<Range>('week');
  const pendingTrade = useRef(false);
  const shouldBlock = useCallback((): boolean => pendingTrade.current, []);
  const setTradePending = useCallback((pending: boolean): void => { pendingTrade.current = pending; }, []);
  const blocker = useBlocker(shouldBlock);
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker]);
  const previousSide = useRef(side);
  const buyButton = useRef<HTMLButtonElement>(null);
  const sellButton = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const publishedMetadata = snapshot.owner.bots.find((bot) => bot.symbol === quote.symbol)?.publishedMetadata;
  const held = snapshot.holdings[quote.symbol]?.quantity ?? 0;
  const duration = ranges.find(({value}) => value === range)?.ms ?? daysPerWeek * DAY_MS;
  const points = historySince(quote.history, duration);
  const lastAt = points.at(-1)?.at;
  const change = changePercent(quote.price, range === 'week' ? quote.priorPrice : points[0]?.price ?? quote.price);
  const tone = change >= 0 ? 'positive' : 'negative';
  const axis = range === 'hour' || range === 'day' ? timeAxis : dateAxis;
  const restricted = quote.tradingStatus === 'sell-only' || quote.metrics?.dataStatus === 'stale';
  const period = range === 'hour' ? 'час' : range === 'day' ? '24 часа' : range === 'week' ? '7 дней' : '30 дней';

  useLayoutEffect(() => {
    const closedSide = previousSide.current;
    previousSide.current = side;
    if (!side && closedSide) {
      const trigger = closedSide === 'buy' ? buyButton.current : sellButton.current;
      trigger?.focus();
    }
  }, [side]);

  function openTrade(next: TradeSide): void {
    void navigate(`/asset/${quote.symbol}/${next}`, {state: {from: 'asset'}});
  }

  if (quote.tradingStatus === 'delisted') {
    return <article className={styles.compact}><h1>{quote.name}</h1><p className={styles.compactCaption}>{quote.symbol}</p><p className={styles.warning}>Акция исключена из торгов.</p><div className={styles.compactCard}><strong>Ваши акции</strong><div><span>Количество</span><strong>{held} {quote.symbol}</strong></div></div><Link className={styles.compactLink} to={`/asset/${encodeURIComponent(quote.symbol)}/history`}><Icon name="history" size={20} /> История операций <Icon name="chevron-right" /></Link><Button variant="secondary" onClick={() => void navigate('/')}>К бирже</Button><Button variant="secondary" onClick={() => void navigate('/portfolio')}>В портфель</Button></article>;
  }

  if (quote.tradingStatus === 'paused') {
    return (
      <article className={styles.paused}>
        <div>
          <h1>{quote.name}</h1>
          <p>{quote.symbol} / рынок временно недоступен</p>
        </div>
        <div className={styles.pausedNotice} role="status">
          <strong>Торги приостановлены</strong>
          <p>Покупка и продажа недоступны. Уже принадлежащие вам акции и история сохранены.</p>
        </div>
        <Button onClick={() => void navigate('/', {replace: true})}>На биржу</Button>
      </article>
    );
  }

  return (
    <article>
      {!side && restricted && <div className={styles.compact}>
        <h1>{quote.name}</h1>
        <p className={styles.compactCaption}>{quote.symbol}</p>
        {quote.metrics?.dataStatus === 'stale' ? <>
          <p className={styles.compactCaption}>Последняя котировка{lastAt !== undefined && ` · ${timeAxis.format(lastAt)}`}</p>
          <strong className={styles.compactPrice}>{formatBc(quote.price)}</strong>
          <p className={styles.warning} role="status">Торги временно недоступны.</p>
          <Button disabled>Купить</Button><Button disabled>Продать</Button>
          <Button variant="secondary" onClick={onRetryMarket}>Обновить</Button>
        </> : <>
          <p className={styles.warning} role="status">Доступна только продажа</p>
          <strong className={styles.compactPrice}>{formatBc(quote.price)}</strong>
          <div className={styles.compactCard}><strong>Ваши акции</strong><div><span>Количество</span><strong>{held} {quote.symbol}</strong></div><div><span>Стоимость</span><strong>{formatBc(held * quote.price)}</strong></div></div>
          <Button ref={sellButton} onClick={() => openTrade('sell')}>Продать</Button><Button disabled>Купить</Button>
          <Link className={styles.compactLink} to={`/asset/${quote.symbol}/metrics`} state={{from: 'asset'}}><Icon name="chart-line" size={20} /> Показатели рынка <Icon name="chevron-right" /></Link>
          <Link className={styles.compactLink} to={`/asset/${encodeURIComponent(quote.symbol)}/history`}><Icon name="history" size={20} /> История операций <Icon name="chevron-right" /></Link>
        </>}
      </div>}
      <details open={!restricted || !!side} className={styles.details}>
      <summary hidden={!restricted || !!side}>График и сведения об акции</summary>
      <div className={styles.asset}>
      <div className={styles.identity}>
        <span className={styles.icon}><Icon name={quote.icon} /></span>
        <div>
          <h1>{quote.name}</h1>
          <p>{quote.symbol}</p>
        </div>
      </div>
      <div className={styles.price}>
        <strong>{formatBc(quote.price)}</strong>
        {!side && (
          <div className={styles.change}>
            <Badge tone={tone}>{signedPercent(change)}</Badge>
            <span>за последние {period}</span>
          </div>
        )}
      </div>
      {!side && restricted && <>
        <div className={styles.actions}>
          <Button ref={buyButton} disabled onClick={() => openTrade('buy')}>Купить</Button>
          <Button disabled={quote.metrics?.dataStatus === 'stale'} variant="secondary" onClick={() => openTrade('sell')}>Продать</Button>
        </div>
        {quote.metrics?.dataStatus === 'stale' && <Button variant="secondary" onClick={onRetryMarket}>Обновить</Button>}
      </>}
      <div aria-label={`Изменение курса за ${period}`}>
        <PriceChart variant={side ? 'card' : 'detail'} className={side ? styles.tradeChart ?? '' : ''} points={points} tone={tone} />
        {!side && lastAt !== undefined && (
          <div className={styles.axis} aria-hidden="true">
            {[lastAt - duration, lastAt - duration / 2, lastAt].map((at) => (
              <span key={at}>{axis.format(at).replaceAll('.', '')}</span>
            ))}
          </div>
        )}
      </div>
      {!side && (
        <>
          <FilterChips label="Период графика" options={ranges} value={range} onChange={setRange} />
          <section className={styles.holdings}>
            <p>Ваши акции</p>
            <div><strong>{held} шт.</strong><strong>{formatBc(held * quote.price)}</strong></div>
          </section>
          <Link className={styles.compactLink} to={`/asset/${quote.symbol}/metrics`} state={{from: 'asset'}}>Показатели акции <Icon name="chevron-right" /></Link>
          {quote.tradingStatus === 'sell-only' && <Link className={styles.compactLink} to={`/asset/${encodeURIComponent(quote.symbol)}/history`}>История операций <Icon name="chevron-right" /></Link>}
          {publishedMetadata && <section className={styles.description}><h2>О боте</h2><p>{publishedMetadata.description}</p></section>}
          {snapshot.news.bots.some((bot) => bot.id === quote.symbol) && <Button variant="secondary" onClick={() => void navigate(`/news/bots/${quote.symbol}?${new URLSearchParams({fromAsset: quote.symbol})}`)}>Новости {quote.name}</Button>}
          {!restricted && <div className={styles.actions}>
            <Button ref={buyButton} onClick={() => openTrade('buy')}>Купить</Button>
            <Button ref={sellButton} variant="secondary" onClick={() => openTrade('sell')}>Продать</Button>
          </div>}
        </>
      )}
      {side && (
        <TradeSheet
          key={side}
          quote={quote}
          side={side}
          balance={snapshot.balance}
          held={held}
          fees={snapshot.fees}
          {...(side === 'buy' && snapshot.initialTradeQuantity ? {initialQuantity: snapshot.initialTradeQuantity} : {})}
          {...(snapshot.unknownTradeId ? {unknownTradeId: snapshot.unknownTradeId} : {})}
          {...(snapshot.unknownTrade ? {unknownOperation: snapshot.unknownTrade} : {})}
          onCheckTrade={onCheckTrade}
          onCheckPayment={onCheckPayment}
          onCheckWallet={onCheckWallet}
          onUnknownClose={() => void navigate('/', {replace: true})}
          onClose={onBack}
          onPortfolio={() => void navigate('/portfolio')}
          onPendingChange={setTradePending}
          onConfirm={(quantity, price, id, feeBps, quoteRevision) => onTrade(side, {id, symbol: quote.symbol, quantity, unitPrice: price, feeBps, ...(quoteRevision ? {quoteRevision} : {})})}
          onSuccess={(operation) => {
            void navigate(`/asset/${operation.symbol ?? quote.symbol}/receipt?id=${encodeURIComponent(operation.id)}`, {
              replace: true,
              state: {from: location.state?.from},
            });
          }}
        />
      )}
      </div>
      </details>
    </article>
  );
}

const serverRanges = [
  {value: '1h', label: '1Ч'}, {value: '1d', label: '1Д'},
  {value: '7d', label: '7Д'}, {value: '30d', label: '30Д'},
] as const;

interface ConnectedAssetProps {
  asset: AssetData;
  admin: boolean;
  requestedAt: number;
  viewedAt: number;
  refresh: () => void;
  changeRange: (range: MarketRange) => void;
}

function Holding({quote}: {quote: AssetData['quote']}): ReactElement | null {
  if (quote.ownQuantity === undefined) return null;
  const count = BigInt(quote.ownQuantity);
  const value = count * BigInt(quote.priceMinor);
  return <section className={styles.holdings}>
    <h2>Ваши акции</h2>
    <div><span>Количество</span><strong>{count.toLocaleString('ru-RU')} шт.</strong></div>
    <div><span>Стоимость</span><strong>{bc(value.toString())}</strong></div>
    {quote.buyoutPending && count > 0n && <p>Выкуплено 0 {quote.ticker} · Зачислено 0 BC</p>}
  </section>;
}

function Buyout({quote, canSell, refresh}: {
  quote: AssetData['quote']; canSell: boolean; refresh: () => void;
}): ReactElement {
  const rate = quote.sellRate === undefined ? '' : ' ' + quote.sellRate.replace('.', ',') + '%';
  if (quote.buyoutPending) return <>
    <div className={styles.pausedNotice}>
      <strong>Выкуп отложен</strong>
      <p>Срок продажи закончился. В резерве BOTX не хватило средств для выкупа всех акций.
        Акции остались у владельцев, выплаты ещё не было.</p>
    </div>
    <Holding quote={quote} />
    <p className={styles.compactCaption}>Когда средств будет достаточно, BOTX автоматически выкупит остатки по единой цене.
      Сейчас действует комиссия продажи{rate}.</p>
    <Button onClick={refresh}>Проверить статус</Button>
    <Link className={styles.compactLink} to="/balance">К балансу <Icon name="chevron-right" /></Link>
  </>;
  return <>
    <Holding quote={quote} />
    <div className={styles.pausedNotice}>
      <strong>{canSell && quote.deadline ? 'Только продажа до ' + new Date(quote.deadline).toLocaleString('ru-RU')
        : 'Продажа недоступна. Покупки закрыты.'}</strong>
      <p>После окончания срока BOTX выкупит остатки по единой цене. Сейчас действует комиссия продажи{rate}.
        Если средств в резерве не хватит, акции останутся у владельцев до выплаты.</p>
    </div>
  </>;
}

export function ConnectedAssetPage({asset, admin, requestedAt, viewedAt, refresh, changeRange}: ConnectedAssetProps): ReactElement {
  const navigate = useNavigate();
  const {pathname, search} = useLocation();
  const {quote, series} = asset;
  const feed = new URLSearchParams({botId: quote.botId, origin: pathname + search});
  const [ended, setEnded] = useState('');
  const sellOnly = quote.tradingStatus === 'sell_only';
  const {deadline, serverTime} = quote;
  // The remaining server interval may have elapsed in transit.
  const sellUntil = deadline && serverTime ? requestedAt + (Date.parse(deadline) - Date.parse(serverTime)) : 0;
  const hasActiveQuote = quote.hasActiveQuote === true;
  const canSell = hasActiveQuote || quote.sellEnabled && (quote.availableToSell === undefined || BigInt(quote.availableToSell) > 0n) &&
    (!sellOnly || (viewedAt < sellUntil && ended !== deadline));
  useEffect((): (() => void) | undefined => {
    if (!deadline || !sellOnly || !canSell) return;
    const timer = window.setTimeout((): void => setEnded(deadline), Math.max(0, sellUntil - Date.now()));
    return (): void => window.clearTimeout(timer);
  }, [deadline, sellOnly, canSell, sellUntil]);
  const trade = (side: TradeSide): void => {void navigate('/asset/' + quote.marketId + '/' + side, {state: {fromTrading: true}});};
  const {points, range} = series;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const sameTime = Date.parse(first.asOf) === Date.parse(last.asOf);
  const {points: line, low, high} = priceChart(points.map((point: MarketPoint): bigint => BigInt(point.priceMinor)),
    sameTime ? undefined : (index: number): number => Date.parse(points[index]!.asOf));
  const change = BigInt(last.priceMinor) - BigInt(first.priceMinor);
  const tone = change > 0n ? 'positive' : change < 0n ? 'negative' : 'neutral';
  const period = range === '1h' ? 'час' : range === '1d' ? '24 часа' : range === '7d' ? '7 дней' : '30 дней';
  const axis = range === '1h' || range === '1d' ? timeAxis : dateAxis;
  return <article className={styles.asset}>
    <div className={styles.identity}>
      <span className={styles.icon}><Icon name="robot" /></span>
      <div><h1>{quote.ticker}</h1><p>@{quote.username}</p></div>
    </div>
    <div className={styles.price}>
      <QuotePrice amount={quote.priceMinor} />
      <QuoteUpdate quote={quote} viewedAt={viewedAt} />
    </div>
    <FilterChips label="Период графика" options={serverRanges} value={range} onChange={changeRange} />
    {points.length < 2 ? <p className={styles.compactCaption}>Пока есть только одна котировка.</p> : <>
      <div className={styles.change}>
        <Badge tone={tone}>{change > 0n ? '+' : ''}{bc(change.toString())}</Badge>
        <span>за {period}</span>
      </div>
      <div role="img" aria-label={'Изменение цены за ' + period + '. От ' + bc(low.toString()) + ' до ' + bc(high.toString())}>
        <PriceChart points={line} tone={tone} />
        <div className={styles.axis} style={{marginBlockStart: 12}}>
          <span>{axis.format(Date.parse(first.asOf))}</span><span>{axis.format(Date.parse(last.asOf))}</span>
        </div>
      </div>
    </>}
    {sellOnly ? <Buyout quote={quote} canSell={!!canSell} refresh={refresh} /> : <Holding quote={quote} />}
    {quote.buyoutReceiptId && <Link className={styles.compactLink} to={'/trades/' + quote.buyoutReceiptId}
      state={{fromTrading: true}}>Чек выкупа <Icon name="chevron-right" /></Link>}
    <div className={styles.actions}>
      {hasActiveQuote ? <Button onClick={(): void => trade('buy')}>Продолжить сделку</Button> : <>
        <Button disabled={!quote.buyEnabled} onClick={(): void => trade('buy')}>Купить</Button>
        <Button disabled={!canSell} variant="secondary" onClick={(): void => trade('sell')}>Продать</Button>
      </>}
    </div>
    {quote.availableToBuy !== undefined && <p className={styles.compactCaption}>
      Доступно к покупке: {BigInt(quote.availableToBuy).toLocaleString('ru-RU')} шт.
    </p>}
    {hasActiveQuote && <p className={styles.compactCaption} role="status">У вас есть незавершённая котировка.</p>}
    {!sellOnly && !quote.tradingEnabled && <p className={styles.disclaimer}>
      {quote.tradingStatus === 'suspended' ? 'Торги приостановлены.' : quote.tradingStatus === 'delisted' ? 'Рынок исключён из торгов.' :
        quote.tradingStatus === 'settled' ? 'Выкуп завершён.' : 'Покупка и продажа пока недоступны.'}
    </p>}
    <Link className={styles.compactLink} state={{fromTrading: true}} to={'/trades?marketId=' + quote.marketId}>Мои сделки с {quote.ticker} <Icon name="chevron-right" /></Link>
    {admin && <Link className={styles.compactLink} state={{fromTrading: true}} to={'/admin/markets/' + quote.marketId}>Управление торгами <Icon name="chevron-right" /></Link>}
    <div className={styles.assetLinks}><Link className={styles.compactLink} state={{fromPricing: true}} to={'/asset/' + quote.marketId + '/metrics'}>
      <Icon name="chart-line" size={20} /> Показатели рынка <Icon name="chevron-right" />
    </Link><RatingLink quote={quote} />
      <Link className={styles.compactLink} to={'/news?' + feed} state={{newsBack: true}}>
        <Icon name="robot" size={20} /> Новости @{quote.username} <Icon name="chevron-right" />
      </Link>
    </div>
    {admin && <Link className={styles.compactLink} state={{fromPricing: true}} to={'/admin/markets/' + quote.marketId + '/metrics'}>
      Диагностика рынка <Icon name="chevron-right" />
    </Link>}
  </article>;
}
