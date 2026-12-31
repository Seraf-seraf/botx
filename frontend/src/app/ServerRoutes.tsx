import {isEditorialRoute, ServerEditorialRoutes} from './ServerEditorialRoutes';
import {SettingsMenu} from '../features/admin/AdminHomePage';
import {isNewsRoute, ServerNewsRoutes} from './ServerNewsRoutes';
import {isIntegrationRoute, ServerIntegrationsRoutes} from './ServerIntegrationsRoutes';
import {ExternalAgentRequest, validAgentCode} from '../features/integrations/McpAccessPage';
import {ConnectedProfile} from '../pages/ProfilePage';
import {ConnectedEconomy} from '../features/admin/AdminEconomyPage';
import {ConnectedAudit, operationAuditPath} from '../features/admin/AdminAuditPage';
import {TreasuryForm} from '../features/admin/AdminReservePage';
import {EconomySettingsForm} from '../features/admin/EconomySettingsForm';
import {useWalletData} from '../features/wallet/WalletPage';
import {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {ReactElement} from 'react';
import {createHashRouter, RouterProvider, Routes, Route, Navigate, Link, useLocation, useMatch, useNavigate, useParams} from 'react-router-dom';
import {getTelegramApp} from '../shared/telegram/bridge';
import {useTelegram} from '../shared/telegram/useTelegram';
import {Button} from '../shared/ui/Button';
import {isTradingRoute, ServerTradingRoutes, TradingRecovery} from './ServerTradingRoutes';
import {ServerListingRoutes} from './ServerListingRoutes';
import {isPricingRoute, ServerPricingRoutes} from './ServerPricingRoutes';
import {isRatingRoute, ServerRatingRoutes} from './ServerRatingRoutes';
import {ServerSource} from '../shared/data/server-source';
import {positiveInt64} from '../shared/data/wire-values';
import {isPaymentRoute, PaymentRecovery, ServerPaymentsRoutes} from './ServerPaymentsRoutes';
import {isTransferRoute, ServerTransfersRoutes, TransferRecovery} from './ServerTransfersRoutes';
import {BalanceMenu, ConnectedBalance} from '../pages/BalancePage';
import {AppShell} from '../shared/ui/AppShell';
import {MarketNavigation} from '../shared/ui/MarketNavigation';
import styles from '../pages/Pages.module.css';

const ownerDividendsPath = '/owner/bots/:botId/dividends';
const marketDividendsPath = '/admin/markets/:marketId/dividends';

function BotDividendSettings({source}: {source: ServerSource}): ReactElement | null {
  const {botId, marketId} = useParams();
  const resolveBot = useCallback(async (signal: AbortSignal): Promise<string> =>
    (await source.pricing.metrics(marketId ?? '', signal)).botId, [source, marketId]);
  const {data, notice} = useWalletData(positiveInt64(marketId) ? resolveBot : undefined);
  if (!positiveInt64(botId ?? marketId)) return <Navigate replace to="/balance" />;
  const id = botId ?? data;
  return id ? <EconomySettingsForm key={id} source={source} group="dividends" botId={id} /> : notice;
}

function SessionRoutes({source}: {source: ServerSource}): ReactElement {
  const state = useSyncExternalStore(source.subscribe, source.snapshot);
  const navigate = useNavigate();
  const {pathname, search, key, state: routeState} = useLocation();
  const ownerDividends = useMatch(ownerDividendsPath);
  const marketDividends = useMatch(marketDividendsPath);
  const {app, state: telegram} = useTelegram();
  const active = telegram.active;
  const [launch, setLaunch] = useState((): {pathname: string; path: string} | undefined => {
    // Telegram can supply its own initialization hash. Explicit app routes take precedence.
    const {hash, search} = window.location;
    if (hash && hash !== '#/' && !hash.startsWith('#tgWebApp')) return;
    const start = new URLSearchParams(app?.initData).get('start_param') ??
      new URLSearchParams(search).get('tgWebAppStartParam');
    const prefix = 'pay_';
    if (!start?.startsWith(prefix)) return;
    const id = start.slice(prefix.length);
    if (positiveInt64(id)) return {pathname, path: '/payments/' + id};
  });
  // Returning to the initial route must not reopen the invoice.
  if (launch && pathname !== launch.pathname) setLaunch(undefined);
  // Both tabs open the same sections. A nested screen can replace its own
  // history entry without changing which tab the user selected.
  const homeTab = useRef('/balance');
  useEffect((): void => {
    if (pathname === '/balance' || pathname === '/profile') homeTab.current = pathname;
  }, [pathname]);
  // Some sections implement Telegram Back by opening /admin directly.
  const settings = useRef({path: pathname, group: ''});
  useEffect((): void => {
    const previous = settings.current;
    settings.current = {path: pathname, group: previous.group};
    if (pathname === '/admin') {
      if (!search && previous.path.startsWith('/admin/') && previous.group) {
        void navigate('/admin?group=' + previous.group, {replace: true});
      } else {
        const group = new URLSearchParams(search).get('group');
        settings.current.group = group === 'management' || group === 'economy' ? group : '';
      }
    } else if (!pathname.startsWith('/admin/')) settings.current.group = '';
  }, [pathname, search, navigate]);
  const returnToTab = (): void => {void navigate(homeTab.current, {replace: true});};
  const back = (): void => {
    if (routeState?.fromReceipt || routeState?.fromAuditEvent || routeState?.fromAuditList ||
      routeState?.fromBotSettings || ownerDividends && routeState?.ownerBack) {
      void navigate(-1);
      return;
    }
    if (ownerDividends || marketDividends) {
      void navigate(ownerDividends ? '/owner/bots/' + ownerDividends.params.botId :
        '/admin/markets/' + marketDividends?.params.marketId, {replace: true});
      return;
    }
    if (pathname.startsWith('/admin/audit/')) {
      void navigate('/admin/audit', {replace: true});
      return;
    }
    if (pathname === '/profile' && routeState?.fromTab) {
      void navigate(-1);
      return;
    }
    if (pathname === '/admin') return returnToTab();
    if (pathname === '/admin/economy/turnover') {
      void navigate('/admin/economy');
      return;
    }
    void navigate(pathname.startsWith('/admin/') ? '/admin' : '/balance');
  };
  const ownerRoute = pathname.startsWith('/owner/') && !ownerDividends;
  const editorialRoute = isEditorialRoute(pathname);
  const newsRoute = isNewsRoute(pathname);
  const integrationRoute = isIntegrationRoute(pathname);
  const adminListings = pathname === '/admin/listings' || pathname.startsWith('/admin/listings/');
  const paymentRoute = isPaymentRoute(pathname);
  const transferRoute = isTransferRoute(pathname);
  const pricingRoute = isPricingRoute(pathname) && !marketDividends;
  const ratingRoute = isRatingRoute(pathname);
  const tradingRoute = isTradingRoute(pathname);
  useEffect(() => {
    void source.start();
  }, [source]);
  useEffect(() => {
    if (state.user || state.expired || !state.error) return;
    const reconnect = (): void => {
      if (!document.hidden) void source.retryStart();
    };
    window.addEventListener('focus', reconnect);
    window.addEventListener('online', reconnect);
    window.addEventListener('pageshow', reconnect);
    document.addEventListener('visibilitychange', reconnect);
    app?.onEvent?.('activated', reconnect);
    return () => {
      window.removeEventListener('focus', reconnect);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pageshow', reconnect);
      document.removeEventListener('visibilitychange', reconnect);
      app?.offEvent?.('activated', reconnect);
    };
  }, [app, source, state.error, state.expired, state.user]);
  useEffect(() => {
    if (!state.user || !active) return;
    const refresh = (): void => {
      if (!document.hidden && !source.snapshot().busy) void source.refresh();
    };
    if (source.snapshot().wallet) refresh();
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [source, state.user, active]);
  if (state.expired) {
    const params = new URLSearchParams(search);
    const code = params.get('authorization') ?? '';
    if (pathname === '/integrations/mcp' && !getTelegramApp(window)?.initData && validAgentCode(code)) {
      return <AppShell navigation={null}><ExternalAgentRequest key={code} code={code} browser={params.get('browser') === '1'} /></AppShell>;
    }
    return <AppShell navigation={null}><p role="alert">Откройте приложение заново через Telegram.</p></AppShell>;
  }
  if (!state.user) {
    if (state.error) {
      return <AppShell navigation={null}>
        <p role="alert">{state.error}</p>
        <Button onClick={() => void source.retryStart()}>Повторить</Button>
      </AppShell>;
    }
    return <AppShell navigation={null}><p>Вход через Telegram…</p></AppShell>;
  }
  if (launch) {
    // Resolve the launch before recovery so leaving its result cannot trigger a second redirect.
    const recovering = state.pending || state.recovered || state.tradeRecovery || state.transferRecovery || state.paymentRecovery;
    return <Navigate replace to={recovering ? '/balance' : launch.path} />;
  }
  const admin = state.user.roles.includes('admin');
  if (integrationRoute) return <ServerIntegrationsRoutes key={state.user.id + pathname + search + key} source={source} user={state.user} />;
  if (state.tradeRecovery) return <TradingRecovery key={state.user.id} source={source} />;
  // A restored reference should not hide an independent read or the ability to revoke access.
  // An explicit check and a lost payment on its own screen still take precedence.
  const walletRead = transferRoute && pathname !== '/transfers/new';
  const invoiceRead = pathname.startsWith('/payments/');
  if (state.transferRecovery === true || state.transferRecovery === 'restore' && !walletRead && !invoiceRead) {
    return <TransferRecovery key={state.user.id} source={source} />;
  }
  const otherInvoice = invoiceRead && source.payments.references[0]?.kind === 'reward';
  if (state.paymentRecovery === true || state.paymentRecovery === 'restore' && !walletRead && !otherInvoice) {
    return <PaymentRecovery key={state.user.id} source={source} />;
  }
  if (editorialRoute) return admin ? <ServerEditorialRoutes key={state.user.id + pathname + search + key} source={source} /> :
    <Navigate replace to="/balance" />;
  if (newsRoute) return <ServerNewsRoutes key={state.user.id + pathname + search + key} source={source} returnToTab={returnToTab} />;
  if (paymentRoute) return <ServerPaymentsRoutes key={state.user.id + pathname} source={source} />;
  if (transferRoute) return <ServerTransfersRoutes key={state.user.id + pathname} source={source} admin={admin} />;
  if (ratingRoute) return <ServerRatingRoutes key={state.user.id + pathname} source={source} admin={admin} />;
  if (tradingRoute) return <ServerTradingRoutes key={state.user.id} source={source} admin={admin} />;
  if (pricingRoute) return <ServerPricingRoutes key={state.user.id} client={source.pricing} dividends={source.dividends} admin={admin}
    balance={state.error || source.balancePending ? undefined : state.wallet?.availableMinor} />;
  if (adminListings && !admin) return <Navigate replace to="/balance" />;
  if (ownerRoute || adminListings) {
    return <ServerListingRoutes key={state.user.id} client={source.listing} admin={adminListings} />;
  }
  return (
    <AppShell title={'BOTX · ' + state.user.id} navigation={pathname === '/balance' || pathname === '/profile' ? 'server' : null}
      {...(pathname !== '/balance' ? {onBack: back} : {})}>
      <div key={state.user.id + (pathname.startsWith('/admin/audit/') ? '/admin/audit' : pathname)} className={styles.page}>
        {state.recovered && state.recovered.kind !== 'grant' && (
          <p role="status">
            Восстановлен результат{' '}
            {state.recovered.operationId ? 'операции №' + state.recovered.operationId : 'изменения настроек'} ·{' '}
            {state.recovered.status === 'confirmed' ? 'Выполнено' : 'Отказ'}
            {admin && state.recovered.operationId && ['issuance', 'adjust', 'reserve'].includes(state.recovered.kind) &&
              <Link to={operationAuditPath(state.recovered.kind, state.recovered.operationId)}> · Открыть запись</Link>}
          </p>
        )}
        {state.error && <p role="alert">{state.error}</p>}
        {source.payments.unresolved && !state.paymentBusy && (
          <Button onClick={(): void => source.showPaymentRecovery(true)}>Проверить результат оплаты или награды</Button>
        )}
        {source.transfers.unresolved && !state.transferBusy && (
          <Button onClick={(): void => source.showTransferRecovery(true)}>Проверить результат перевода или разрешения</Button>
        )}
        {source.news.unresolved && <Button onClick={(): void => {void navigate('/news/recovery');}}>Проверить результат по новостям</Button>}
        {source.integrations.unresolved && <Button onClick={(): void => {void navigate('/integrations/recovery');}}>
          Проверить результат подключения или поручения
        </Button>}
        {source.rating.unresolved && <Button onClick={(): void => {void navigate('/rating/recovery');}}>
          Проверить результат по оценке
        </Button>}
        {source.trading.unresolved && !state.tradeBusy && <Button onClick={(): void => source.showTradeRecovery(true)}>
          Проверить результат торгов
        </Button>}
        {state.pending && !state.busy && (
          <Button onClick={() => void source.recover()}>Проверить результат операции</Button>
        )}
        <Routes>
          <Route path={ownerDividendsPath} element={<BotDividendSettings source={source} />} />
          <Route path="/profile" element={<ConnectedProfile userId={state.user.id} admin={admin} />} />
          <Route
            path="/balance"
            element={
              state.wallet ? (
                <ConnectedBalance
                  wallet={state.wallet}
                  pending={source.balancePending}
                  check={async () => {
                    await source.refresh();
                    const w = source.snapshot().wallet;
                    if (w?.ready && !w.granted) await source.grant();
                    return Boolean(source.snapshot().wallet?.granted);
                  }}
                />
              ) : (
                <Button onClick={() => void source.refresh()}>Обновить баланс</Button>
              )
            }
          />
          {admin && (
            <>
              <Route path="/admin" element={<SettingsMenu editorial />} />
              <Route path="/admin/economy" element={<ConnectedEconomy source={source} />} />
              <Route path="/admin/economy/turnover" element={<ConnectedEconomy source={source} />} />
              <Route path="/admin/settings/reserve" element={<ConnectedEconomy setup source={source} />} />
              <Route path="/admin/economy/mint" element={<TreasuryForm kind="issuance" source={source} />} />
              <Route path="/admin/adjustments" element={<TreasuryForm kind="adjust" source={source} />} />
              <Route
                path="/admin/users/:userId/adjustment"
                element={<TreasuryForm kind="adjust" source={source} />}
              />
              {[
                '/admin/audit/:eventId?',
                '/admin/economy/mint/:operationId',
                '/admin/settings/reserve/:operationId',
                '/admin/adjustments/:operationId',
              ].map((path) => (
                <Route key={path} path={path} element={<ConnectedAudit source={source} />} />
              ))}
              <Route path="/admin/settings" element={<SettingsMenu />} />
              <Route
                path="/admin/economy/initial-balance"
                element={<EconomySettingsForm source={source} group="start" />}
              />
              <Route path="/admin/settings/dividends" element={<EconomySettingsForm source={source} group="dividends" />} />
              <Route path="/admin/bots/:botId/dividends" element={<BotDividendSettings source={source} />} />
              <Route path={marketDividendsPath} element={<BotDividendSettings source={source} />} />
              <Route path="/admin/fees" element={<EconomySettingsForm source={source} group="fees" />} />
              <Route
                path="/admin/settings/limits"
                element={<EconomySettingsForm source={source} group="limits" />}
              />
              <Route
                path="/admin/settings/issuance"
                element={<EconomySettingsForm source={source} group="issuance" />}
              />
            </>
          )}
          <Route path="*" element={<Navigate replace to="/balance" />} />
        </Routes>
        {pathname === '/balance' && <BalanceMenu hasWallet={Boolean(state.wallet)} admin={admin} />}
        <button className={styles.signOut} type="button" onClick={() => void source.logout().catch(() => undefined)}>
          Выйти
        </button>
      </div>
    </AppShell>
  );
}
export function ServerRoutes(): ReactElement {
  const [source] = useState(() => new ServerSource(getTelegramApp(window)?.initData ?? ''));
  const [router, setRouter] = useState<ReturnType<typeof createHashRouter>>();
  useEffect(() => {
    const instance = createHashRouter([{
      path: '*', element: <MarketNavigation><SessionRoutes source={source} /></MarketNavigation>,
    }]);
    // oxlint-disable-next-line react/set-state-in-effect -- Router creation and disposal are coupled.
    setRouter(instance);
    return () => instance.dispose();
  }, [source]);
  return <>{router && <RouterProvider router={router} />}</>;
}
