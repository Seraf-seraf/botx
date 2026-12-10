import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Link, useBlocker, useLocation, useNavigate} from 'react-router-dom';
import {historySince, PriceChart} from '../features/market/PriceChart';
import {TradeSheet} from '../features/trading/TradeSheet';
import type {AppSnapshot, OperationResult, PaymentResult, Quote, TradeOrder, TradeSide} from '../shared/data/contracts';
import type {WalletResult} from '../shared/data/wallet-contracts';
import {Badge} from '../shared/ui/Badge';
import {Button} from '../shared/ui/Button';
import {Card} from '../shared/ui/Card';
import {FilterChips} from '../shared/ui/FilterChips';
import {Icon} from '../shared/ui/Icon';
import {changePercent, formatBc, signedPercent} from '../shared/ui/market';
import styles from './AssetPage.module.css';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = HOUR_MS * 24;

const ranges = [
  {value: 'hour', label: '1Ч', ms: HOUR_MS},
  {value: 'day', label: '1Д', ms: DAY_MS},
  {value: 'week', label: '7Д', ms: 7 * DAY_MS},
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
  const duration = ranges.find(({value}) => value === range)?.ms ?? 7 * DAY_MS;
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
    return <article className={styles.compact}><h1>{quote.name} · {quote.symbol}</h1><p className={styles.compactCaption}>Акция исключена из торгов</p><Card className={styles.compactCard ?? ''}><strong>Ваши акции</strong><div><span>Количество</span><strong>{held} {quote.symbol}</strong></div></Card><Link className={styles.compactLink} to={`/asset/${encodeURIComponent(quote.symbol)}/history`}><Icon name="history" size={20} /> История операций <span>›</span></Link><Button variant="secondary" onClick={() => void navigate('/')}>К бирже</Button><Button variant="secondary" onClick={() => void navigate('/portfolio')}>В портфель</Button></article>;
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
        <h1>{quote.name} · {quote.symbol}</h1>
        {quote.metrics?.dataStatus === 'stale' ? <>
          <p className={styles.compactCaption}>Последняя котировка{lastAt !== undefined && ` · ${timeAxis.format(lastAt)}`}</p>
          <strong className={styles.compactPrice}>{formatBc(quote.price)}</strong>
          <p className={styles.warning} role="status">Торги временно недоступны.</p>
          <Button disabled>Купить</Button><Button disabled>Продать</Button>
          <Button variant="secondary" onClick={onRetryMarket}>Обновить</Button>
        </> : <>
          <p className={styles.warning} role="status">Доступна только продажа</p>
          <strong className={styles.compactPrice}>{formatBc(quote.price)}</strong>
          <Card className={styles.compactCard ?? ''}><strong>Ваши акции</strong><div><span>Количество</span><strong>{held} {quote.symbol}</strong></div><div><span>Стоимость</span><strong>{formatBc(held * quote.price)}</strong></div></Card>
          <Button ref={sellButton} onClick={() => openTrade('sell')}>Продать</Button><Button disabled>Купить</Button>
          <Link className={styles.compactLink} to={`/asset/${quote.symbol}/metrics`} state={{from: 'asset'}}><Icon name="chart-line" size={20} /> Показатели рынка <span>›</span></Link>
          <Link className={styles.compactLink} to={`/asset/${encodeURIComponent(quote.symbol)}/history`}><Icon name="history" size={20} /> История операций <span>›</span></Link>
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
          <Card className={styles.holdings ?? ''}>
            <p>Ваши акции</p>
            <div><strong>{held} шт.</strong><strong>{formatBc(held * quote.price)}</strong></div>
          </Card>
          <Card><Link to={`/asset/${quote.symbol}/metrics`} state={{from: 'asset'}}>Показатели акции →</Link></Card>
          {quote.tradingStatus === 'sell-only' && <Card><Link to={`/asset/${encodeURIComponent(quote.symbol)}/history`}>История операций →</Link></Card>}
          {publishedMetadata && <Card><strong>О боте</strong><p>{publishedMetadata.description}</p></Card>}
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
