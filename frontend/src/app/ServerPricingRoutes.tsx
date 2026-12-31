import {useCallback, useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {Link, Navigate, useLocation, useMatch, useNavigate, useSearchParams} from 'react-router-dom';
import {ConnectedAdminMarket} from '../features/admin/AdminMarketMetricsPage';
import {ConnectedQuoteSource} from '../features/admin/AdminQuoteSourcesPage';
import {ConnectedMarketMetrics} from '../features/market/MarketMetricsPage';
import type {DividendsClient, MarketDividends} from '../shared/data/dividends-client';
import {MarketYield} from '../features/dividends/DividendViews';
import {ConnectedAssetPage} from '../pages/AssetPage';
import {ConnectedMarketPage, marketSearchError} from '../pages/MarketPage';
import type {MarketDiagnostics, QuoteSourceInfo} from '../shared/data/admin-contracts';
import type {MarketOrder, MarketPageData, MarketRange, PublishedMarket} from '../shared/data/contracts';
import {ApiError} from '../shared/data/economy-client';
import type {AssetData, PricingClient} from '../shared/data/pricing-client';
import {positiveInt64} from '../shared/data/wire-values';
import {useTelegram} from '../shared/telegram/useTelegram';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import {LoadingState} from '../shared/ui/LoadingState';
import {useMarketPath} from '../shared/ui/MarketNavigation';
import styles from '../pages/Pages.module.css';

const pollIntervalMs = 15_000;
type Request<T> = (signal: AbortSignal) => Promise<T>;
interface Result<T> {
  request: Request<T>;
  data: T | undefined;
  requestedAt: number;
  viewedAt: number;
  error?: string;
  retrying?: boolean;
}

export function useLiveData<T>(request: Request<T> | undefined): {
  pendingPage: T | undefined; data: T | undefined; requestedAt: number; viewedAt: number; notice: ReactElement | null; refresh: () => void;
} {
  const {state: {active}} = useTelegram();
  const [result, setResult] = useState<Result<T>>();
  const [retry, setRetry] = useState(0);
  useEffect((): (() => void) | undefined => {
    if (!active || !request) return;
    let pending: AbortController | undefined;
    let blocked = false;
    const update = async (): Promise<void> => {
      if (document.hidden || blocked || pending) return;
      const controller = new AbortController();
      pending = controller;
      const requestedAt = Date.now();
      try {
        const data = await request(controller.signal);
        if (!controller.signal.aborted) setResult({request, data, requestedAt, viewedAt: Date.now()});
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        const status = error instanceof ApiError ? error.status : 0;
        blocked = status === 401 || status === 403 || status === 404;
        const message = status === 403 ? 'Недостаточно прав.' : status === 404 ? 'Рынок недоступен.' : 'Не удалось обновить данные.';
        setResult((old: Result<T> | undefined): Result<T> => ({
          request, data: !blocked && old?.request === request ? old.data : undefined,
          requestedAt: old?.request === request ? old.requestedAt : 0,
          viewedAt: old?.request === request ? old.viewedAt : 0, error: message,
        }));
      } finally {
        if (pending === controller) pending = undefined;
      }
    };
    const stop = (): void => {
      pending?.abort();
      pending = undefined;
    };
    const refresh = (): void => {if (document.hidden) stop(); else void update();};
    refresh();
    const interval = window.setInterval(refresh, pollIntervalMs);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      stop();
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, request, retry]);
  const current = result?.request === request ? result : undefined;
  const refresh = (): void => {
    if (current?.error) setResult(current.data ? {...current, retrying: true} : undefined);
    setRetry((value: number): number => value + 1);
  };
  const notice = !request ? null : !current ? <LoadingState /> : current.retrying ?
    <p role="status">Обновляем данные…</p> : current.error ? <div className={styles.section}>
    <p role="alert">{current.error}{current.data ? ' Показаны последние полученные значения.' : ''}</p>
    <Button variant="secondary" onClick={refresh}>Повторить</Button>
  </div> : null;
  return {pendingPage: !current && request ? result?.data : undefined, data: current?.data, requestedAt: current?.requestedAt ?? 0, viewedAt: current?.viewedAt ?? 0, notice, refresh};
}

interface ScreenProps {
  client: PricingClient;
  admin: boolean;
}

interface MarketProps extends ScreenProps {
  balance: string | undefined;
}

function Markets({client, admin, balance}: MarketProps): ReactElement {
  const {state} = useLocation();
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const cursor = params.get('cursor') ?? '';
  const field = params.get('top');
  const top = field === 'price' || field === 'trades' || field === 'votes' ? field : undefined;
  const direction = params.get('direction') === 'asc' ? 'asc' : 'desc';
  const request = useCallback((signal: AbortSignal): Promise<MarketPageData> =>
    client.list(search, cursor, signal, top ? {top, direction} : undefined), [client, search, cursor, top, direction]);
  const searchError = marketSearchError(search);
  const {data, viewedAt, notice} = useLiveData(searchError ? undefined : request);
  const order: MarketOrder | undefined = top ? {top, direction} : undefined;
  const change = (term: string, next: MarketOrder | undefined): void => {
    void setParams({...(term ? {q: term} : {}), ...next}, {replace: true, state});
  };
  return <section className={styles.section}>
    <ConnectedMarketPage admin={admin} balance={balance} search={search} cursor={cursor} data={data} viewedAt={viewedAt} order={order}
      searchError={searchError}
      onOrder={(next: MarketOrder | undefined): void => change(search, next)}
      onSearch={(term: string): void => change(term, order)}>
      {notice}
    </ConnectedMarketPage>
    {!admin && <Link to="/portfolio" state={{fromTrading: true}}>Мой портфель</Link>}
    {admin && (positiveInt64(search.trim()) ?
      <Link to={'/admin/markets/' + search.trim() + '/metrics'} state={{fromPricing: true}}>Открыть рынок №{search.trim()}</Link> :
      <p className={styles.caption}>Чтобы проверить рынок до открытия, введите его ID в поиске.</p>)}
  </section>;
}

function Asset({client, admin, id, dividends}: ScreenProps & {id: string; dividends: DividendsClient}): ReactElement {
  const [params, setParams] = useSearchParams();
  const {state} = useLocation();
  const selected = params.get('range');
  const range = selected === '1h' || selected === '7d' || selected === '30d' ? selected : '1d';
  const request = useCallback((signal: AbortSignal): Promise<AssetData> => client.asset(id, range, signal), [client, id, range]);
  const income = useCallback((signal: AbortSignal): Promise<MarketDividends> =>
    dividends.market(id, signal), [dividends, id]);
  const yieldView = useLiveData(income);
  const {data, requestedAt, viewedAt, notice, refresh} = useLiveData(request);
  return <section className={styles.section}>
    {notice}
    {data && <ConnectedAssetPage asset={data} admin={admin}
      dividends={<>
        {yieldView.notice && <section><h2>Дивиденды</h2>{yieldView.notice}</section>}
        {yieldView.data && <MarketYield data={yieldView.data} />}
      </>} requestedAt={requestedAt} viewedAt={viewedAt} refresh={refresh}
      changeRange={(next: MarketRange): void => {void setParams({range: next}, {replace: true, state});}} />}
  </section>;
}

function PlayerMetrics({client, id}: {client: PricingClient; id: string}): ReactElement {
  const request = useCallback((signal: AbortSignal): Promise<PublishedMarket> => client.market(id, signal), [client, id]);
  const {data, viewedAt, notice} = useLiveData(request);
  return <section className={styles.section}>
    {notice}
    {data && <ConnectedMarketMetrics quote={data} viewedAt={viewedAt} />}
  </section>;
}

function AdminMetrics({client, id}: {client: PricingClient; id: string}): ReactElement {
  const request = useCallback((signal: AbortSignal): Promise<MarketDiagnostics> => client.metrics(id, signal), [client, id]);
  const {data, viewedAt, notice} = useLiveData(request);
  return <section className={styles.section}>
    {notice}
    {data && <>
      <Link to={'/admin/markets/' + id} state={{fromTrading: true}}>Управление торгами</Link>
      <ConnectedAdminMarket market={data} viewedAt={viewedAt} />
    </>}
  </section>;
}

function Source({client}: {client: PricingClient}): ReactElement {
  const request = useCallback((signal: AbortSignal): Promise<QuoteSourceInfo> => client.source(signal), [client]);
  const {data, viewedAt, notice} = useLiveData(request);
  return <section className={styles.section}>
    {notice}
    {data && <ConnectedQuoteSource quote={data} viewedAt={viewedAt} />}
  </section>;
}

export function isPricingRoute(path: string): boolean {
  return path === '/markets' || path.startsWith('/asset/') || path === '/admin/markets' ||
    path.startsWith('/admin/markets/') || path === '/admin/settings/quotes';
}

export function ServerPricingRoutes({client, admin, balance, dividends}: MarketProps & {dividends: DividendsClient}): ReactElement {
  const marketPath = useMarketPath();
  const {pathname, state} = useLocation();
  const navigate = useNavigate();
  const asset = useMatch('/asset/:id');
  const playerMetrics = useMatch('/asset/:id/metrics');
  const adminMetrics = useMatch('/admin/markets/:id/metrics');
  const internal = pathname.startsWith('/admin/');
  if (internal && !admin) return <Navigate replace to="/balance" />;
  const back = (): void => {
    if (state?.fromPricing || pathname === '/markets' && state?.fromTab) void navigate(-1);
    else if (playerMetrics) void navigate('/asset/' + playerMetrics.params.id, {replace: true});
    else if (asset) void navigate(marketPath, {replace: true});
    else if (adminMetrics) void navigate('/admin/markets', {replace: true});
    else void navigate(internal ? '/admin' : '/balance', {replace: true});
  };
  return <AppShell onBack={back} navigation={pathname === '/markets' ? 'server' : null}>
    {asset ? <Asset dividends={dividends} id={asset.params.id ?? ''} client={client} admin={admin} /> :
      playerMetrics ? <PlayerMetrics id={playerMetrics.params.id ?? ''} client={client} /> :
      adminMetrics ? <AdminMetrics id={adminMetrics.params.id ?? ''} client={client} /> :
      pathname === '/admin/settings/quotes' ? <Source client={client} /> :
      pathname === '/markets' || pathname === '/admin/markets' ? <Markets client={client} admin={internal} balance={balance} /> :
      <Navigate replace to="/balance" />}
  </AppShell>;
}
