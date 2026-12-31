import {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {ReactElement} from 'react';
import {Link, Navigate, useBlocker, useLocation, useMatch, useNavigate, useSearchParams} from 'react-router-dom';
import {ConnectedDelisting} from '../features/admin/AdminDelistingPage';
import {
  ConnectedMarketAction,
  ConnectedMarketEvents,
  ConnectedMarketManagement,
  ConnectedMarketTrades,
} from '../features/admin/AdminMarketPage';
import {tradingLabels} from '../shared/ui/market';
import {ConnectedTradeReceipt} from '../features/trading/TradeReceipt';
import {ConnectedTradeSheet} from '../features/trading/TradeSheet';
import {ConnectedPortfolio, ConnectedTrades} from '../pages/PortfolioPage';
import type {Delisting, MarketAction, MarketEvent, MarketTrades, TradingMarket} from '../shared/data/admin-contracts';
import type {PersonalReceipt, Portfolio, TradingPage} from '../shared/data/contracts';
import {ApiError, bc} from '../shared/data/economy-client';
import {positiveInt64} from '../shared/data/wire-values';
import type {ServerSource} from '../shared/data/server-source';
import type {TradingOutcome} from '../shared/data/trading-client';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import {LoadingState} from '../shared/ui/LoadingState';
import {useLiveData} from './ServerPricingRoutes';
import styles from '../pages/Pages.module.css';

interface Screen {
  source: ServerSource;
}

function PortfolioScreen({source, cursor}: Screen & {cursor: string}): ReactElement {
  const read = useCallback(
    (signal: AbortSignal): Promise<Portfolio> => source.trading.portfolio(cursor, signal),
    [source, cursor],
  );
  const {data, pendingPage, notice} = useLiveData(read);
  const page = data ?? pendingPage;
  return <>
    {!pendingPage && notice}
    {page && <ConnectedPortfolio source={source} portfolio={page} loading={!!pendingPage} />}
  </>;
}

function TradesScreen({source, cursor, marketId}: Screen & {cursor: string; marketId: string}): ReactElement {
  const read = useCallback(
    (signal: AbortSignal): Promise<TradingPage<PersonalReceipt>> => source.trading.trades(cursor, marketId, signal),
    [source, cursor, marketId],
  );
  const {data, pendingPage, notice} = useLiveData(read);
  const page = data ?? pendingPage;
  return <>
    {!pendingPage && notice}
    {page && <ConnectedTrades page={page} loading={!!pendingPage} />}
  </>;
}

function ReceiptScreen({source, id, operation}: Screen & {id: string; operation: string}): ReactElement {
  const read = useCallback(
    async (signal: AbortSignal): Promise<PersonalReceipt> => {
      const latest = source.snapshot().latestReceipt;
      if (id) return latest?.id === id ? latest : source.trading.receipt(id, signal);
      // A wallet operation can have one personal receipt per holder. Search
      // only this account's paginated receipts, never use an operation as a receipt ID.
      if (latest?.operationId === operation) return latest;
      let cursor = '';
      do {
        signal.throwIfAborted();
        const page = await source.trading.trades(cursor, '', signal);
        const own = page.items.find((r: PersonalReceipt): boolean => r.operationId === operation);
        if (own) return own;
        cursor = page.nextCursor ?? '';
      } while (cursor);
      throw new ApiError(404, 'not_found');
    },
    [source, id, operation],
  );
  const {data, notice} = useLiveData(read);
  return (
    <>
      {notice}
      {data && <ConnectedTradeReceipt receipt={data} />}
    </>
  );
}

interface AdminPage extends Screen {
  id: string;
  cursor: string;
}

function MarketOperations({source, id, cursor}: AdminPage): ReactElement {
  const read = useCallback(
    (signal: AbortSignal): Promise<MarketTrades> => source.trading.adminTrades(id, cursor, signal),
    [source, id, cursor],
  );
  const {data, pendingPage, notice} = useLiveData(read);
  const page = data ?? pendingPage;
  return <>
    {!pendingPage && notice}
    {page && <ConnectedMarketTrades page={page} loading={!!pendingPage} />}
  </>;
}

function MarketEvents({source, id, cursor}: AdminPage): ReactElement {
  const read = useCallback(
    (signal: AbortSignal): Promise<TradingPage<MarketEvent>> => source.trading.events(id, cursor, signal),
    [source, id, cursor],
  );
  const {data, pendingPage, notice} = useLiveData(read);
  const page = data ?? pendingPage;
  return <>
    {!pendingPage && notice}
    {page && <ConnectedMarketEvents page={page} loading={!!pendingPage} />}
  </>;
}

function Management({
  source,
  id,
  cursor,
  screen,
  done,
}: AdminPage & {
  screen: string;
  done: (message: string) => void;
}): ReactElement {
  const read = useCallback(
    (signal: AbortSignal): Promise<Delisting> => source.trading.delisting(id, cursor, signal),
    [source, id, cursor],
  );
  const {data, notice} = useLiveData(read);
  const [selected, setSelected] = useState<{action: MarketAction; market: TradingMarket}>();
  const navigate = useNavigate();
  if (!data) return notice ?? <LoadingState />;
  const select = (action: MarketAction): void => setSelected({action, market: data.market});
  const cancel = (): void => {
    if (screen === 'limits') void navigate('/admin/markets/' + id, {replace: true});
    else setSelected(undefined);
  };
  if (selected || screen === 'limits') {
    const market = selected?.market ?? data.market;
    return (
      <>
        {notice}
        <ConnectedMarketAction
          key={market.revision}
          action={selected?.action ?? 'limits'}
          source={source}
          market={market}
          done={done}
          cancel={cancel}
        />
      </>
    );
  }
  return (
    <>
      {notice}
      {screen === 'delisting' ? (
        <ConnectedDelisting data={data} select={select} />
      ) : (
        <ConnectedMarketManagement market={data.market} select={select} />
      )}
    </>
  );
}

function Administration({source, id, cursor, screen}: AdminPage & {screen: string}): ReactElement {
  const [message, setMessage] = useState('');
  const [version, setVersion] = useState(0);
  const done = (text: string): void => {
    setMessage(text);
    setVersion(version + 1);
  };
  if (screen === 'trades') return <MarketOperations source={source} cursor={cursor} id={id} />;
  if (screen === 'events') return <MarketEvents source={source} cursor={cursor} id={id} />;
  return (
    <>
      {message && <p role="status">{message}</p>}
      <Management key={version} source={source} id={id} cursor={cursor} screen={screen} done={done} />
    </>
  );
}

export function TradingRecovery({source}: Screen): ReactElement {
  const [result, setResult] = useState<TradingOutcome>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);
  const canceling = useRef(false);
  useBlocker((): boolean => canceling.current || Boolean(source.snapshot().tradeBusy));
  const started = useRef(false);
  const navigate = useNavigate();
  const check = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const recovered = await source.trade();
      if (recovered.kind === 'trade' && recovered.receipt) {
        source.showTradeRecovery(false);
        void navigate('/trades/' + recovered.receipt.id, {replace: true});
      } else setResult(recovered);
    } catch (error: unknown) {
      setMessage(
        error instanceof ApiError && error.status === 403
          ? 'Нет доступа к результату. Проверьте права.'
          : 'Результат пока неизвестен. Сверьте историю или повторите проверку.',
      );
    } finally {
      setBusy(false);
    }
  }, [source, navigate]);
  useEffect((): void => {
    if (started.current) return;
    started.current = true;
    void check();
  }, [check]);
  const leave = (path: string): void => {
    source.showTradeRecovery(false);
    void navigate(path, {replace: true});
  };
  const recalculate = async (): Promise<void> => {
    if (busy || canceling.current) return;
    canceling.current = true;
    setBusy(true);
    try {
      const canceled = await source.trading.cancelMissingOrder(new AbortController().signal);
      canceling.current = false;
      source.showTradeRecovery(false);
      void navigate('/asset/' + canceled.marketId + '/' + canceled.side, {
        replace: true, state: {recalculationQuantity: canceled.quantity},
      });
    } catch {
      canceling.current = false;
      await check();
    }
  };
  const order = source.trading.pendingQuote;
  const path = result && result.kind !== 'trade' ? '/admin/markets/' + result.market.marketId : '/trades';
  return (
    <AppShell backDisabled={busy} onBack={(): void => leave('/balance')}>
      <section className={styles.page} style={{overflowWrap: 'anywhere'}}>
        {busy ? (
          <LoadingState />
        ) : (
          <>
            <h1>{order ? (order.side === 'buy' ? 'Покупка ' : 'Продажа ') + order.ticker : 'Результат команды'}</h1>
            {order && <p>{order.quantity} шт. · По расчёту с комиссией {bc(order.netMinor)}</p>}
            {result ? (
              <p role="status">
                {result.status === 'rejected'
                  ? 'Команда отклонена. Проверьте текущие условия.'
                  : result.kind === 'trade'
                    ? 'Сделка исполнена.'
                    : tradingLabels[result.market.status]}
              </p>
            ) : (
              <>
                <p role="alert">{source.trading.canCancelMissingOrder
                  ? 'Сервер пока не нашёл сделку. Проверка не отправит новую заявку.'
                  : message}</p>
                <Button
                  onClick={(): void => {
                    void check();
                  }}
                >
                  Проверить результат
                </Button>
                {source.trading.canCancelMissingOrder &&
                  <Button variant="secondary" onClick={(): void => {void recalculate();}}>
                    Отменить фиксацию и пересчитать
                  </Button>}
              </>
            )}
            <Button variant="secondary" onClick={(): void => leave(path)}>
              {path === '/trades' ? 'История сделок' : 'К рынку'}
            </Button>
          </>
        )}
      </section>
    </AppShell>
  );
}

export function isTradingRoute(path: string): boolean {
  return (
    path === '/portfolio' ||
    path === '/trades' ||
    path.startsWith('/trades/') ||
    /^\/asset\/[^/]+\/(buy|sell)$/.test(path) ||
    /^\/admin\/markets\/[^/]+(\/(limits|delisting|trades|events))?$/.test(path)
  );
}

export function ServerTradingRoutes({source, admin}: Screen & {admin: boolean}): ReactElement {
  const {pathname, state, search} = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const snapshot = useSyncExternalStore(source.subscribe, source.snapshot);
  useBlocker((): boolean => Boolean(source.snapshot().tradeBusy));
  const order = useMatch('/asset/:id/:side');
  const adminPage = useMatch('/admin/markets/:id/:screen?');
  const receipt = useMatch('/trades/:id');
  const cursor = params.get('cursor') ?? '';
  const marketId = params.get('marketId') ?? '';
  const operation = params.get('operationId') ?? '';
  const id = (order ?? adminPage ?? receipt)?.params.id ?? '';
  const screen = adminPage?.params.screen ?? '';
  if (adminPage && !admin) return <Navigate to="/balance" replace />;
  if (
    ((order || receipt || adminPage) && !positiveInt64(id)) ||
    [marketId, operation, cursor].some((value: string): boolean => value !== '' && !positiveInt64(value))
  ) {
    return <Navigate to="/balance" replace />;
  }
  // Keep the list header and disabled controls in place while changing pages.
  const list = !operation && (pathname === '/trades' || pathname === '/portfolio' || screen === 'trades' || screen === 'events');
  const back = (): void => {
    if (state?.fromTrading || pathname === '/portfolio' && state?.fromTab) {
      void navigate(-1);
      return;
    }
    const target = adminPage
      ? '/admin/markets' + (screen ? '/' + id : '')
      : order
        ? '/asset/' + id
        : receipt
          ? '/trades'
          : operation
            ? '/wallet/history'
            : pathname === '/trades'
              ? '/portfolio'
              : '/balance';
    void navigate(target, {replace: true});
  };
  return (
    <AppShell onBack={back} backDisabled={Boolean(snapshot.tradeBusy)} navigation={pathname === '/portfolio' ? 'server' : null}>
      <section
        key={list ? pathname + '?' + marketId : pathname + search}
        className={styles.section}
        style={{overflowWrap: 'anywhere', gridTemplateColumns: 'minmax(0, 1fr)'}}
      >
        {!order && source.trading.unresolved && !snapshot.tradeBusy && (
          <Button onClick={(): void => source.showTradeRecovery(true)}>Проверить результат торгов</Button>
        )}
        {order ? (
          <ConnectedTradeSheet key={state?.recalculationQuantity} source={source} id={id}
            side={order.params.side === 'buy' ? 'buy' : 'sell'} recalculationQuantity={state?.recalculationQuantity} />
        ) : adminPage ? (
          <Administration source={source} cursor={cursor} id={id} screen={screen} />
        ) : receipt || operation ? (
          <ReceiptScreen source={source} id={id} operation={operation} />
        ) : pathname === '/portfolio' ? (
          <PortfolioScreen source={source} cursor={cursor} />
        ) : pathname === '/trades' ? (
          <TradesScreen source={source} cursor={cursor} marketId={marketId} />
        ) : (
          <Link to="/balance">К балансу</Link>
        )}
      </section>
    </AppShell>
  );
}
