import {AdminMarketMetricsPage} from '../features/admin/AdminMarketMetricsPage';
import {AdminDelistingPage} from '../features/admin/AdminDelistingPage';
import {AdminVotesPage} from '../features/admin/AdminVotesPage';
import {MarketMetricsPage} from '../features/market/MarketMetricsPage';
import {BotRatingPage} from '../features/market/BotRatingPage';
import {AdminReservePage} from '../features/admin/AdminReservePage';
import {AdminQuoteSourcesPage} from '../features/admin/AdminQuoteSourcesPage';
import {AdminExchangeSettingsPage} from '../features/admin/AdminExchangeSettingsPage';
import {AdminGlobalLimitsPage} from '../features/admin/AdminGlobalLimitsPage';
import {AdminListingReturnPage} from '../features/admin/AdminListingReturnPage';
import {AdminPublicationModerationPage} from '../features/admin/AdminPublicationModerationPage';
import {AdminAdjustmentPage} from '../features/admin/AdminAdjustmentPage';
import {AdminMintPage} from '../features/admin/AdminMintPage';
import {AdminRewardLimitPage} from '../features/admin/AdminRewardLimitPage';
import {AdminEconomyPage} from '../features/admin/AdminEconomyPage';
import {AdminActivityPage} from '../features/admin/AdminActivityPage';
import {AdminPermissionsPage} from '../features/admin/AdminPermissionsPage';
import {AdminIdentitiesPage} from '../features/admin/AdminIdentitiesPage';
import {AdminInitialBalancePage} from '../features/admin/AdminInitialBalancePage';
import {AdminMarketLimitsPage} from '../features/admin/AdminMarketLimitsPage';
import {RewardResultPage, RewardWalletPage} from '../features/wallet/RewardResultPage';
import {BotRewardHistoryPage} from '../features/wallet/BotRewardHistoryPage';
import {BotRewardsPage} from '../features/wallet/BotRewardsPage';
import {RewardFormPage} from '../features/wallet/RewardFormPage';
import {WalletHistoryPage} from '../features/wallet/WalletHistoryPage';
import {latestConfirmedWalletOperation, WalletPage} from '../features/wallet/WalletPage';
import {TransferResultPage} from '../features/wallet/TransferResultPage';
import {TransferFormPage} from '../features/wallet/TransferFormPage';
import {PublicationDecisionPage} from '../features/news/PublicationDecisionPage';
import {OwnerPublicationsPage} from '../features/news/OwnerPublicationsPage';
import {PublicationEditorPage} from '../features/news/PublicationEditorPage';
import {PublicationPreviewPage} from '../features/news/PublicationPreviewPage';
import {PublicationStatusPage} from '../features/news/PublicationStatusPage';
import {OwnerBotPage} from '../features/owner/OwnerBotPage';
import {ScopedHistory} from '../shared/ui/ScopedHistory';
import {BotMetadataPage} from '../features/owner/BotMetadataPage';
import {ListingParametersPage} from '../features/owner/ListingParametersPage';
import {BotConnectionsPage} from '../features/owner/BotConnectionsPage';
import {ListingSubmissionPage} from '../features/owner/ListingSubmissionPage';
import {ListingStatusPage} from '../features/owner/ListingStatusPage';
import {BotVerificationPage} from '../features/owner/BotVerificationPage';
import {PublicationPage} from '../features/news/PublicationPage';
import {ListingFormPage} from '../features/owner/ListingFormPage';
import {OwnerDashboardPage} from '../features/owner/OwnerDashboardPage';
import {PublicationHistoryPage} from '../features/news/PublicationHistoryPage';
import {SystemNewsPage} from '../features/news/SystemNewsPage';
import type {ReactElement} from 'react';
import {useRef, useState} from 'react';
import {Navigate, Route, Routes, useLocation, useMatch, useNavigate} from 'react-router-dom';
import {NewsFeedPage} from '../features/news/NewsFeedPage';
import {McpAccessPage} from '../features/integrations/McpAccessPage';
import {ApiAccessPage} from '../features/integrations/ApiAccessPage';
import {TradeReceipt} from '../features/trading/TradeReceipt';
import {PaymentPage} from '../features/payments/PaymentPage';
import {ListingsPage} from '../features/admin/ListingsPage';
import {AdminMarketPage} from '../features/admin/AdminMarketPage';
import {AdminAuditPage} from '../features/admin/AdminAuditPage';
import {AdminHomePage, AdminResource} from '../features/admin/AdminHomePage';
import {ListingReviewPage} from '../features/admin/ListingReviewPage';
import {FeesPage} from '../features/admin/FeesPage';
import {AssetPage} from '../pages/AssetPage';
import {BalancePage} from '../pages/BalancePage';
import {MarketPage} from '../pages/MarketPage';
import {PortfolioPage} from '../pages/PortfolioPage';
import {ProfilePage} from '../pages/ProfilePage';
import {demoOwnerApplication, demoOwnerSource} from '../shared/data/listing-demo-adapter';
import {useAppSnapshot} from '../shared/data/useAppSnapshot';
import type {AppDataSource, Symbol} from '../shared/data/contracts';
import type {PublicationDraft} from '../shared/data/news-contracts';
import {AppShell} from '../shared/ui/AppShell';

export function AppRoutes({source}: {source: AppDataSource}): ReactElement {
  const ownerSource = demoOwnerSource(source);
  const {snapshot, trade, claimBonus, payService, cancelPayment, checkPayment} = useAppSnapshot(source);
  const [paymentPending, setPaymentPending] = useState(false);
  const [paymentConfirmation, setPaymentConfirmation] = useState(false);
  const paymentMatch = useMatch('/payments/:requestId');
  const walletMatch = useMatch('/wallet');
  const initialGrantBalance = useMatch('/balance') && snapshot.initialGrant;
  const transferMatch = useMatch('/transfers/new');
  const transferResultMatch = useMatch('/transfers/:requestId');
  const [transferPending, setTransferPending] = useState(false);
  const transferBack = useRef<(() => void) | undefined>(undefined);
  const newsMatch = useMatch('/news');
  const ownerMatch = useMatch('/owner/bots');
  const ownerPublications = useMatch('/owner/bots/:botId/publications');
  const ownerPublicationNew = useMatch('/owner/bots/:botId/publications/new');
  const ownerPublicationEdit = useMatch('/owner/bots/:botId/publications/:publicationId/edit');
  const ownerPublicationPreview = useMatch('/owner/bots/:botId/publications/:publicationId/preview');
  const ownerPublicationDecision = useMatch('/owner/bots/:botId/publications/:publicationId/decision');
  const ownerPublicationRevision = useMatch('/owner/bots/:botId/publications/:publicationId/revision');
  const ownerPublicationStatus = useMatch('/owner/bots/:botId/publications/:publicationId/status');
  const publicationBack = useRef<(() => void) | undefined>(undefined);
  const [publicationDrafts, setPublicationDrafts] = useState<Record<string, PublicationDraft>>({});
  const updatePublicationDraft = (key: string, draft?: PublicationDraft): void => { setPublicationDrafts((previous) => { const next = {...previous}; if (draft) next[key] = draft; else delete next[key]; return next; }); };
  const [publicationHeader, setPublicationHeader] = useState('Публикации');
  const publicationBotId = ownerPublications?.params.botId ?? ownerPublicationNew?.params.botId ?? ownerPublicationEdit?.params.botId ?? ownerPublicationPreview?.params.botId ?? ownerPublicationStatus?.params.botId ?? ownerPublicationDecision?.params.botId ?? ownerPublicationRevision?.params.botId ?? '';
  const publicationPage = ownerPublications || ownerPublicationNew || ownerPublicationEdit || ownerPublicationPreview || ownerPublicationStatus || ownerPublicationDecision || ownerPublicationRevision;
  const rewards = useMatch('/owner/bots/:botId/rewards');
  const rewardNew = useMatch('/owner/bots/:botId/rewards/new');
  const rewardHistory = useMatch('/owner/bots/:botId/rewards/history');
  const rewardResult = useMatch('/owner/bots/:botId/rewards/:requestId');
  const rewardReceipt = useMatch('/operations/:operationId');
  const walletHistory = useMatch('/wallet/history');
  const rewardBotId = rewards?.params.botId ?? rewardNew?.params.botId ?? rewardHistory?.params.botId ?? rewardResult?.params.botId ?? '';
  const rewardBack = useRef<(() => void) | undefined>(undefined);
  const [rewardPending, setRewardPending] = useState(false);
  const ownerBot = useMatch('/owner/bots/:botId');
  const ownerBotHistory = useMatch('/owner/bots/:botId/history');
  const ownerBotEdit = useMatch('/owner/bots/:botId/edit');
  const ownerBotListing = useMatch('/owner/bots/:botId/listing');
  const ownerBotConnections = useMatch('/owner/bots/:botId/connections');
  const ownerBotId = ownerBot?.params.botId ?? ownerBotHistory?.params.botId ?? ownerBotEdit?.params.botId ?? ownerBotListing?.params.botId ?? ownerBotConnections?.params.botId ?? '';
  const ownerBotBack = useRef<(() => void) | undefined>(undefined);
  const ownerNew = useMatch('/owner/applications/new');
  const ownerVerification = useMatch('/owner/applications/:applicationId/verification');
  const ownerReview = useMatch('/owner/applications/:applicationId/review');
  const ownerStatus = useMatch('/owner/applications/:applicationId/status');
  const ownerEdit = useMatch('/owner/applications/:applicationId/edit');
  const ownerFormBack = useRef<(() => void) | undefined>(undefined);
  const [ownerFormHeader, setOwnerFormHeader] = useState('Мои боты');
  const newsPostMatch = useMatch('/news/posts/:publicationId');
  const newsHistoryMatch = useMatch('/news/posts/:publicationId/history');
  const newsSystemMatch = useMatch('/news/system');
  const newsBotMatch = useMatch('/news/bots/:botId');
  const assetMatch = useMatch('/asset/:symbol/:side?');
  const assetMetrics = useMatch('/asset/:symbol/metrics');
  const assetVote = useMatch('/asset/:symbol/vote');
  const assetHistory = useMatch('/asset/:symbol/history');
  const portfolioAfter = useMatch('/portfolio/after');
  const integrationApi = useMatch('/integrations/api');
  const integrationMcp = useMatch('/integrations/mcp');
  const integrationBack = useRef<(() => void) | undefined>(undefined);
  const [integrationHeader, setIntegrationHeader] = useState({title: 'BOTX', brand: 'Интеграции'});
  const adminHome = useMatch('/admin');
  const adminEconomy = useMatch('/admin/economy/*');
  const adminSettings = useMatch('/admin/settings/*');
  const adminMarketMetrics = useMatch('/admin/markets/:symbol/metrics');
  const adminMarketPrice = useMatch('/admin/markets/:symbol/price');
  const adminDelisting = useMatch('/admin/markets/:symbol/delist');
  const adminMarketHistory = useMatch('/admin/markets/:symbol/history');
  const adminVotes = useMatch('/admin/votes');
  const adminVotesMarket = useMatch('/admin/votes/:symbol');
  const adminVote = useMatch('/admin/votes/:symbol/:voteId');
  const adminMarketReserve = useMatch('/admin/markets/:symbol/reserve');
  const adminQuoteSources = useMatch('/admin/settings/quotes');
  const adminReserve = useMatch('/admin/settings/reserve');
  const adminReserveBack = useRef<(() => void) | undefined>(undefined);
  const [adminReservePending, setAdminReservePending] = useState(false);
  const adminGlobalLimits = useMatch('/admin/settings/limits');
  const adminGlobalLimitsBack = useRef<(() => void) | undefined>(undefined);
  const [adminGlobalLimitsPending, setAdminGlobalLimitsPending] = useState(false);
  const adminAdjustment = useMatch('/admin/users/:userId/adjustment');
  const adminAdjustmentResult = useMatch('/admin/adjustments/:operationId');
  const adminAdjustmentBack = useRef<(() => void) | undefined>(undefined);
  const [adminAdjustmentPending, setAdminAdjustmentPending] = useState(false);
  const adminMint = useMatch('/admin/economy/mint/:operationId?');
  const adminMintBack = useRef<(() => void) | undefined>(undefined);
  const [adminMintPending, setAdminMintPending] = useState(false);
  const adminRewardLimit = useMatch('/admin/bots/:botId/reward-limit');
  const adminRewardLimitBack = useRef<(() => void) | undefined>(undefined);
  const [adminRewardLimitPending, setAdminRewardLimitPending] = useState(false);
  const adminInitialBalance = useMatch('/admin/economy/initial-balance');
  const adminInitialBalanceBack = useRef<(() => void) | undefined>(undefined);
  const [adminInitialBalancePending, setAdminInitialBalancePending] = useState(false);
  const adminIdentities = useMatch('/admin/identities');
  const adminUsers = useMatch('/admin/users');
  const adminUser = useMatch('/admin/users/:userId');
  const adminBots = useMatch('/admin/bots');
  const adminBot = useMatch('/admin/bots/:botId');
  const adminOwner = useMatch('/admin/owners/:userId');
  const adminConnection = useMatch('/admin/bots/:botId/connection');
  const adminIdentityPage = adminIdentities || adminUsers || adminUser || adminBots || adminBot || adminOwner || adminConnection;
  const adminUserActivity = useMatch('/admin/users/:userId/activity');
  const adminBotActivity = useMatch('/admin/bots/:botId/activity');
  const adminActivityDetail = useMatch('/admin/activity/:operationId');
  const adminUserPermissions = useMatch('/admin/users/:userId/permissions');
  const adminPermission = useMatch('/admin/permissions/:permissionId');
  const adminPermissionBack = useRef<(() => void) | undefined>(undefined);
  const [adminPermissionPending, setAdminPermissionPending] = useState(false);
  const adminMarkets = useMatch('/admin/markets');
  const adminMarket = useMatch('/admin/markets/:symbol');
  const adminMarketLimits = useMatch('/admin/markets/:symbol/limits');
  const adminMarketBack = useRef<(() => void) | undefined>(undefined);
  const [adminMarketPending, setAdminMarketPending] = useState(false);
  const adminFlowBack = useRef<(() => void) | undefined>(undefined);
  const [adminFlowPending, setAdminFlowPending] = useState(false);
  const adminPublications = useMatch('/admin/publications');
  const adminPublication = useMatch('/admin/publications/:publicationId');
  const adminPublicationBack = useRef<(() => void) | undefined>(undefined);
  const [adminPublicationPending, setAdminPublicationPending] = useState(false);
  const adminAudit = useMatch('/admin/audit');
  const adminAuditEvent = useMatch('/admin/audit/:eventId');
  const adminList = useMatch('/admin/listings');
  const adminReview = useMatch('/admin/listings/:applicationId');
  const adminListingReturn = useMatch('/admin/listings/:applicationId/return');
  const [adminListingReturnPending, setAdminListingReturnPending] = useState(false);
  const adminFees = useMatch('/admin/fees');
  const adminBack = useRef<(() => void) | undefined>(undefined);
  const [adminHeader, setAdminHeader] = useState({title: 'BOTX', brand: 'Заявка на листинг'});
  const adminEntryDenied = Boolean(adminReview && !snapshot.admin.context.permissions.includes('listings') || adminFees && !snapshot.admin.context.permissions.includes('economy'));
  const adminListBlocked = !snapshot.admin.context.permissions.includes('listings') || snapshot.admin.resources.listings !== 'ready';
  const listingDecided = snapshot.listings.find((item) => item.id === 'study-bot')?.status !== 'pending';
  const side = assetMatch?.params.side;
  const tradeSide = side === 'buy' || side === 'sell' ? side : undefined;
  const asset = snapshot.quotes.find(({symbol}) => symbol === assetMatch?.params.symbol);
  const paused = asset?.tradingStatus === 'paused';
  const tradeSheetSide = tradeSide && asset && !paused &&
    !(asset.tradingStatus === 'sell-only' && tradeSide === 'buy') &&
    asset.tradingStatus !== 'delisted' && asset.metrics?.dataStatus !== 'stale' ? tradeSide : undefined;
  const navigate = useNavigate();
  const location = useLocation();
  const from: unknown = location.state?.from;
  const receiptId = new URLSearchParams(location.search).get('id');
  const receipt = side === 'receipt' ? snapshot.operations.find((operation) =>
    operation.id === receiptId && operation.id !== snapshot.unknownTradeId && operation.symbol === asset?.symbol && (operation.kind === 'buy' || operation.kind === 'sell'),
  ) : undefined;
  const portfolioOperation = portfolioAfter ? snapshot.operations.find((operation) =>
    operation.id === receiptId && operation.id !== snapshot.unknownTradeId &&
    (operation.kind === 'buy' || operation.kind === 'sell'),
  ) : undefined;
  const portfolioQuote = snapshot.quotes.find((quote) => quote.symbol === portfolioOperation?.symbol);
  const showTradePortfolio = Boolean(portfolioAfter && portfolioQuote && Object.keys(snapshot.holdings).length);

  function back(): void {
    if (initialGrantBalance) void navigate('/');
    else if (walletHistory) { const origin = location.state?.origin; void navigate(origin === 'balance' ? '/balance' : '/wallet', {state: {transition: 'back', origin: location.state?.walletOrigin}}); }
    else if (rewards || rewardNew || rewardHistory || rewardResult || rewardReceipt) { if (rewardBack.current) rewardBack.current(); else void navigate(`/owner/bots/${encodeURIComponent(rewardBotId)}`); }
    else if (transferMatch || transferResultMatch) { if (transferBack.current) transferBack.current(); else void navigate('/wallet', {state: {origin: location.state?.walletOrigin}}); }
    else if (walletMatch && snapshot.walletHistory?.some((item) => item.kind === 'transfer' && item.status === 'unknown')) { const pending = snapshot.walletHistory.find((item) => item.kind === 'transfer' && item.status === 'unknown'); void navigate(`/transfers/${encodeURIComponent(pending!.id)}`, {state: {transition: 'back', walletOrigin: location.state?.origin}}); }
    else if (walletMatch) void navigate(location.state?.origin === 'balance' || location.state?.origin === 'profile' ? `/${location.state.origin}` : snapshot.reward.history.some((item) => item.status === 'confirmed' && item.recipientId === 'seraf') ? '/profile' : '/balance', {state: {transition: 'back'}});
    else if (publicationPage) {
      if (publicationBack.current) publicationBack.current();
      else void navigate(ownerPublications ? `/owner/bots/${encodeURIComponent(publicationBotId)}` : `/owner/bots/${encodeURIComponent(publicationBotId)}/publications`, {state: {transition: 'back'}});
    } else if (ownerBotEdit) {
      if (ownerBotBack.current) ownerBotBack.current();
      else void navigate(`/owner/bots/${encodeURIComponent(ownerBotId)}`);
    } else if (ownerBotListing || ownerBotConnections || ownerBotHistory) {
      void navigate(`/owner/bots/${encodeURIComponent(ownerBotId)}`, {replace: true, state: {transition: 'back'}});
    } else if (ownerBot) {
      void navigate('/owner/bots', {replace: true});
    } else if (ownerNew || ownerEdit || ownerVerification || ownerReview || ownerStatus) {
      if (ownerFormBack.current) ownerFormBack.current();
      else void navigate('/owner/bots');
    } else if (ownerMatch) {
      if (location.state?.ownerBack) void navigate(-1);
      else void navigate('/profile', {replace: true, state: {ownerReturn: true}});
    } else if (newsHistoryMatch && location.state?.newsBack) {
      void navigate(-1);
    } else if (newsHistoryMatch) {
      void navigate(`/news/posts/${encodeURIComponent(newsHistoryMatch.params.publicationId ?? '')}${location.search}`, {replace: true});
    } else if ((newsPostMatch || newsSystemMatch) && location.state?.newsBack) {
      void navigate(-1);
    } else if (newsPostMatch || newsSystemMatch) {
      const origin = new URLSearchParams(location.search).get('origin');
      void navigate(origin && /^\/news(?:[/?]|$)/.test(origin) ? origin : '/news', {replace: true});
    } else if (newsBotMatch) {
      const params = new URLSearchParams(location.search);
      if (params.get('fromAsset') === newsBotMatch.params.botId) { void navigate(`/asset/${newsBotMatch.params.botId}`, {replace: true}); return; }
      const backSearch = params.get('subscribed') === '1' ? '?tab=following' : params.get('from') ?? '';
      void navigate(`/news${backSearch}`, {replace: true});
    } else if (newsMatch) {
      const params = new URLSearchParams(location.search);
      const scenario = new URL(window.location.href).searchParams.get('scenario');
      const tab = params.get('tab') ?? (scenario === 'news-following' || scenario === 'news-empty' ? 'following' : scenario === 'news-portfolio' ? 'portfolio' : 'all');
      if (tab === 'following' || tab === 'portfolio') { params.set('tab', 'all'); void navigate(`/news?${params}`, {replace: true}); }
      else void navigate('/profile', {replace: true});
    } else if (integrationApi || integrationMcp) {
      if (integrationBack.current) integrationBack.current();
      else void navigate('/', {replace: true});
    } else if (adminAdjustment || adminAdjustmentResult) {
      if (adminAdjustmentBack.current) adminAdjustmentBack.current();
      else void navigate('/admin');
    } else if (adminUserActivity || adminBotActivity) {
      const id = adminUserActivity?.params.userId ?? adminBotActivity?.params.botId;
      void navigate(`/admin/${adminUserActivity ? 'users' : 'bots'}/${encodeURIComponent(id ?? '')}`, {state: {transition: 'back'}});
    } else if (adminActivityDetail) {
      const params = new URLSearchParams(location.search);
      const kind = params.get('kind');
      const id = params.get('subject');
      const filter = params.get('filter');
      const target = id && (kind === 'users' || kind === 'bots') ? `/admin/${kind}/${encodeURIComponent(id)}/activity${filter ? `?kind=${encodeURIComponent(filter)}` : ''}` : '/admin/identities';
      void navigate(target, {state: {transition: 'back'}});
    } else if (adminUserPermissions || adminPermission) {
      if (adminPermissionBack.current) adminPermissionBack.current();
      else void navigate('/admin', {state: {transition: 'back'}});
    } else if (adminRewardLimit) {
      if (adminRewardLimitBack.current) adminRewardLimitBack.current();
      else void navigate('/admin');
    } else if (adminIdentityPage) {
      if (adminBots && location.state?.fromGlobalLimits) void navigate('/admin/settings/limits', {state: {transition: 'back'}});
      else if (adminUsers && location.state?.fromReserve) void navigate('/admin/settings/reserve', {state: {transition: 'back'}});
      else if (adminBot && location.state?.fromOwner) void navigate('/admin/bots', {state: {transition: 'back'}});
      else if (location.state?.identityBack) void navigate(-1);
      else {
        const ownerResult = adminOwner ? source.getAdminIdentity('owner', adminOwner.params.userId ?? '') : null;
        const target = adminIdentities ? '/admin' : adminUsers || adminBots ? '/admin/identities' : adminUser ? '/admin/users' : adminBot ? '/admin/bots' : adminConnection ? `/admin/bots/${encodeURIComponent(adminConnection.params.botId ?? '')}` : ownerResult?.ok && ownerResult.identity.botId ? `/admin/bots/${encodeURIComponent(ownerResult.identity.botId)}` : '/admin/bots';
        void navigate(target, {state: {transition: 'back'}});
      }
    } else if (adminVote || adminVotesMarket || adminVotes || adminDelisting) {
      if (adminFlowBack.current) adminFlowBack.current();
    } else if (adminMarketMetrics || adminMarketReserve || adminMarketPrice || adminMarketHistory) {
      void navigate(`/admin/markets/${encodeURIComponent((adminMarketMetrics || adminMarketReserve || adminMarketPrice || adminMarketHistory)?.params.symbol ?? '')}`,  {state: {transition: 'back'}});
    } else if (adminMarkets || adminMarket || adminMarketLimits) {
      if (adminMarketBack.current) adminMarketBack.current();
      else void navigate('/admin');
    } else if (adminMint) {
      if (adminMintBack.current) adminMintBack.current();
      else void navigate('/admin/economy');
    } else if (adminInitialBalance) {
      if (adminInitialBalanceBack.current) adminInitialBalanceBack.current();
      else void navigate('/admin/economy');
    } else if (adminReserve) {
      if (adminReserveBack.current) adminReserveBack.current();
      else void navigate('/admin/settings');
    } else if (adminGlobalLimits) {
      if (adminGlobalLimitsBack.current) adminGlobalLimitsBack.current();
      else void navigate('/admin/settings');
    } else if (adminQuoteSources) {
      void navigate('/admin/settings', {state: {transition: 'back'}});
    } else if (adminSettings) {
      void navigate('/admin', {state: {transition: 'back'}});
    } else if (adminEconomy) {
      const path = location.pathname;
      const target = location.state?.fromGlobalLimits && path === '/admin/economy/transfers' ? '/admin/settings/limits' : location.state?.fromExchangeSettings && path === '/admin/economy/sources' ? '/admin/settings' : path === '/admin/economy' ? '/admin' : path === '/admin/economy/transfers' ? '/admin/economy/sources' : path.startsWith('/admin/economy/reserves/') ? '/admin/economy/reserves' : '/admin/economy';
      void navigate(target, {state: {transition: 'back'}});
    } else if (adminPublications || adminPublication) {
      if (adminPublicationBack.current) adminPublicationBack.current();
      else void navigate('/admin');
    } else if (adminAuditEvent) {
      void navigate('/admin/audit', {replace: true, state: {transition: 'back'}});
    } else if (adminAudit) {
      void navigate(location.state?.fromReserve ? '/admin/settings/reserve' : location.state?.fromExchangeSettings ? '/admin/settings' : '/admin', {replace: true, state: {transition: 'back'}});
    } else if (adminHome) {
      if (new URLSearchParams(location.search).has('section')) void navigate('/admin', {replace: true, state: {transition: 'back'}});
      else void navigate('/profile', {replace: true, state: {transition: 'back'}});
    } else if (adminEntryDenied) {
      void navigate('/admin', {replace: true, state: {transition: 'back'}});
    } else if (adminReview || adminListingReturn || adminFees) {
      if (adminBack.current) adminBack.current();
      else void navigate('/admin/listings', {replace: true});
    } else if (adminList) {
      void navigate('/admin', {replace: true, state: {transition: 'back'}});
    } else if (paymentMatch) {
      if (!paymentPending) void navigate('/balance', {replace: true});
    } else if (portfolioAfter) {
      void navigate('/portfolio', {replace: true});
    } else if (paused && tradeSide) {
      void navigate('/', {replace: true});
    } else if (assetHistory) {
      void navigate(`/asset/${encodeURIComponent(assetHistory.params.symbol ?? '')}`, {state: {transition: 'back'}});
    } else if (assetVote) {
      if (from === 'asset') void navigate(-1); else void navigate(`/asset/${asset?.symbol}/metrics`);
    } else if (assetMetrics) {
      if (from === 'asset') void navigate(-1); else void navigate(`/asset/${asset?.symbol}`);
    } else if (tradeSide || receipt) {
      if (from === 'asset') void navigate(-1);
      else void navigate(`/asset/${asset?.symbol}`, {replace: true});
    } else if (from === '/' || from === '/portfolio' || from === 'news') {
      void navigate(-1);
    } else {
      void navigate('/', {replace: true});
    }
  }

  const assetPage = asset && receipt
    ? <TradeReceipt operation={receipt} quote={asset} balance={snapshot.balance} held={snapshot.holdings[asset.symbol]?.quantity ?? 0} />
    : asset && (!side || tradeSide)
      ? <AssetPage key={asset.symbol} quote={asset} snapshot={snapshot} {...(tradeSheetSide ? {side: tradeSheetSide} : {})} onBack={back} onRetryMarket={() => source.reloadMarket()} onTrade={trade} onCheckTrade={(id) => source.checkTrade(id)} onCheckPayment={checkPayment} onCheckWallet={(id) => source.checkWalletOperation(id)} />
      : <Navigate to="/" replace />;

  const title = assetMetrics || assetVote ? 'BOTX' : receipt ? (receipt.kind === 'buy' ? 'Покупка' : 'Продажа') : tradeSide && !paused ? asset?.name : asset?.tradingStatus === 'sell-only' || asset?.tradingStatus === 'delisted' || asset?.metrics?.dataStatus === 'stale' ? 'BOTX' : 'Акция';
  return (
    <AppShell
      backIconSize={adminEconomy ? 24 : 20}
      backHidden={Boolean(adminFlowPending || adminListingReturnPending || adminPublicationPending || adminAdjustmentPending || adminMintPending || adminRewardLimitPending || adminInitialBalancePending || adminReservePending || adminGlobalLimitsPending || adminPermissionPending || transferMatch && transferPending || rewardNew && rewardPending || (adminMarkets || adminMarket || adminMarketLimits) && adminMarketPending)}
      backDisabled={Boolean(paymentMatch && paymentPending)}
      backInDialog={Boolean(tradeSheetSide || paymentMatch && paymentConfirmation)}
      compactHeader={Boolean(adminFees && adminHeader.brand === 'Администрирование')}
      pausedAsset={Boolean(integrationApi || integrationMcp || adminList && !adminListBlocked || (adminReview || adminFees) && !adminEntryDenied || paymentMatch || showTradePortfolio || receipt || paused && (!side || tradeSide))}
      {...(initialGrantBalance ? {title: 'BOTX', onBack: back} : walletMatch || walletHistory || transferMatch || transferResultMatch || rewards || rewardNew || rewardHistory || rewardResult || rewardReceipt ? {title: 'BOTX', onBack: back} : publicationPage ? {title: ownerPublicationNew || ownerPublicationEdit || ownerPublicationRevision || ownerPublicationPreview ? publicationHeader : 'BOTX', onBack: back} : ownerBot || ownerBotHistory || ownerBotEdit || ownerBotListing || ownerBotConnections ? {title: 'BOTX', onBack: back} : ownerNew || ownerEdit || ownerVerification || ownerReview || ownerStatus ? {title: ownerFormHeader, onBack: back} : ownerMatch ? {title: 'BOTX', onBack: back} : newsMatch || newsBotMatch || newsPostMatch || newsHistoryMatch || newsSystemMatch ? {title: newsPostMatch ? (snapshot.news.publications.find((item) => item.publicationId === newsPostMatch.params.publicationId)?.source === 'system' ? 'Новости BOTX' : snapshot.news.publications.some((item) => item.publicationId === newsPostMatch.params.publicationId) ? 'Новости' : 'BOTX') : newsSystemMatch ? 'BOTX' : 'BOTX', onBack: back} : integrationApi || integrationMcp ? {...integrationHeader, onBack: back} : adminHome || adminListingReturn || adminPublications || adminPublication || adminEconomy || adminSettings || adminAdjustment || adminAdjustmentResult || adminRewardLimit || adminIdentityPage || adminUserActivity || adminBotActivity || adminActivityDetail || adminUserPermissions || adminPermission || adminAudit || adminAuditEvent || adminMarkets || adminMarket || adminMarketLimits || adminMarketMetrics || adminMarketReserve || adminMarketPrice || adminMarketHistory || adminDelisting || adminVotes || adminVotesMarket || adminVote ? {title: adminAdjustmentPending && (adminAdjustment || adminAdjustmentResult) || adminMintPending && adminMint || adminMarketPending && (adminMarkets || adminMarket || adminMarketLimits) ? 'Акция' : 'BOTX', onBack: back} : adminList ? adminListBlocked ? {title: 'BOTX', onBack: back} : {title: listingDecided ? 'Листинг' : 'BOTX', brand: listingDecided ? 'BOTX' : 'Администрирование', onBack: back} : adminReview || adminFees ? adminEntryDenied ? {title: 'BOTX', onBack: back} : {...adminHeader, onBack: back} : paymentMatch ? {title: 'Оплата услуги', onBack: back} : showTradePortfolio ? {title: 'Портфель', onBack: back} : asset ? {title: title ?? 'Акция', onBack: back} : {})}
    >
      <Routes>
        <Route path="/" element={<MarketPage snapshot={snapshot} onRetry={() => source.reloadMarket()} />} />
        <Route path="/asset/:symbol/metrics" element={asset ? <MarketMetricsPage quote={asset} /> : <Navigate to="/" replace />} />
        <Route path="/asset/:symbol/vote" element={asset ? <BotRatingPage quote={asset} source={source} /> : <Navigate to="/" replace />} />
        <Route path="/asset/:symbol/history" element={asset ? <ScopedHistory title={`Мои сделки · ${asset.symbol}`} result={source.getOwnTradeHistory(asset.symbol)} back={`/asset/${encodeURIComponent(asset.symbol)}`} /> : <Navigate to="/" replace />} />
        <Route path="/asset/:symbol/:side?" element={assetPage} />
        <Route path="/portfolio" element={<PortfolioPage snapshot={snapshot} />} />
        <Route path="/portfolio/after" element={showTradePortfolio && portfolioQuote ? <PortfolioPage snapshot={snapshot} tradeQuote={portfolioQuote} /> : <Navigate to="/portfolio" replace />} />
        <Route path="/wallet/history" element={<WalletHistoryPage snapshot={snapshot} />} />
        <Route path="/wallet" element={!snapshot.walletHistory?.some((item) => item.kind === 'transfer' && item.status === 'unknown') && latestConfirmedWalletOperation(snapshot)?.kind === 'reward' ? <RewardWalletPage snapshot={snapshot} /> : <WalletPage snapshot={snapshot} source={source} />} />
        <Route path="/operations/:operationId" element={<RewardResultPage source={source} backRef={rewardBack} received />} />
        <Route path="/transfers/:requestId" element={<TransferResultPage source={source} backRef={transferBack} />} />
        <Route path="/transfers/new" element={<TransferFormPage snapshot={snapshot} source={source} backRef={transferBack} onPendingChange={setTransferPending} />} />
        <Route path="/balance" element={<BalancePage snapshot={snapshot} source={source} onBonus={claimBonus} />} />
        <Route path="/payments/:requestId" element={<PaymentPage request={source.getPaymentRequest(paymentMatch?.params.requestId ?? '')} snapshot={snapshot} onPay={payService} onCancel={cancelPayment} onCheck={checkPayment} onCheckTrade={(id) => source.checkTrade(id)} onCheckWallet={(id) => source.checkWalletOperation(id)} onDone={back} onPendingChange={setPaymentPending} onConfirmationChange={setPaymentConfirmation} />} />
        <Route path="/news" element={<NewsFeedPage snapshot={snapshot} source={source} />} />
        <Route path="/news/posts/:publicationId" element={<PublicationPage snapshot={snapshot} source={source} />} />
        <Route path="/news/posts/:publicationId/history" element={<PublicationHistoryPage snapshot={snapshot} />} />
        <Route path="/news/system" element={<SystemNewsPage snapshot={snapshot} source={source} />} />
        <Route path="/news/bots/:botId" element={<NewsFeedPage snapshot={snapshot} source={source} />} />
        <Route path="/profile" element={<ProfilePage />} />
        <Route path="/owner/applications/new" element={<ListingFormPage source={ownerSource} initialDraft={snapshot.owner.initialDraft} backRef={ownerFormBack} onHeaderChange={setOwnerFormHeader} />} />
        <Route path="/owner/applications/:applicationId/edit" element={<ListingFormPage key={ownerEdit?.params.applicationId} source={ownerSource} applicationId={ownerEdit?.params.applicationId} application={demoOwnerApplication(snapshot.owner.applications.find((item) => item.id === ownerEdit?.params.applicationId))} backRef={ownerFormBack} onHeaderChange={setOwnerFormHeader} />} />
        <Route path="/owner/applications/:applicationId/verification" element={<BotVerificationPage key={ownerVerification?.params.applicationId} source={ownerSource} application={demoOwnerApplication(snapshot.owner.applications.find((item) => item.id === ownerVerification?.params.applicationId))} backRef={ownerFormBack} onHeaderChange={setOwnerFormHeader} />} />
        <Route path="/owner/applications/:applicationId/review" element={<ListingSubmissionPage key={ownerReview?.params.applicationId} source={ownerSource} application={demoOwnerApplication(snapshot.owner.applications.find((item) => item.id === ownerReview?.params.applicationId))} backRef={ownerFormBack} onHeaderChange={setOwnerFormHeader} />} />
        <Route path="/owner/applications/:applicationId/status" element={<ListingStatusPage key={ownerStatus?.params.applicationId} source={ownerSource} application={demoOwnerApplication(snapshot.owner.applications.find((item) => item.id === ownerStatus?.params.applicationId))} backRef={ownerFormBack} onHeaderChange={setOwnerFormHeader} />} />
        <Route path="/owner/bots/:botId/publications" element={<OwnerPublicationsPage snapshot={snapshot} />} />
        <Route path="/owner/bots/:botId/publications/new" element={<PublicationEditorPage key="new" snapshot={snapshot} source={source} backRef={publicationBack} onHeaderChange={setPublicationHeader} draftCache={publicationDrafts} onDraftCacheChange={updatePublicationDraft} />} />
        <Route path="/owner/bots/:botId/publications/:publicationId/edit" element={<PublicationEditorPage key={ownerPublicationEdit?.params.publicationId} snapshot={snapshot} source={source} backRef={publicationBack} onHeaderChange={setPublicationHeader} draftCache={publicationDrafts} onDraftCacheChange={updatePublicationDraft} />} />
        <Route path="/owner/bots/:botId/publications/:publicationId/preview" element={<PublicationPreviewPage key={ownerPublicationPreview?.params.publicationId} snapshot={snapshot} source={source} backRef={publicationBack} onHeaderChange={setPublicationHeader} onDraftCacheChange={updatePublicationDraft} />} />
        <Route path="/owner/bots/:botId/publications/:publicationId/decision" element={<PublicationDecisionPage snapshot={snapshot} />} />
        <Route path="/owner/bots/:botId/publications/:publicationId/revision" element={<PublicationEditorPage key={ownerPublicationRevision?.params.publicationId} snapshot={snapshot} source={source} backRef={publicationBack} onHeaderChange={setPublicationHeader} draftCache={publicationDrafts} onDraftCacheChange={updatePublicationDraft} />} />
        <Route path="/owner/bots/:botId/publications/:publicationId/status" element={<PublicationStatusPage snapshot={snapshot} />} />
        <Route path="/owner/bots/:botId/rewards" element={<BotRewardsPage snapshot={snapshot} botId={rewardBotId} backRef={rewardBack} />} />
        <Route path="/owner/bots/:botId/rewards/history" element={<BotRewardHistoryPage snapshot={snapshot} botId={rewardBotId} backRef={rewardBack} />} />
        <Route path="/owner/bots/:botId/rewards/:requestId" element={<RewardResultPage source={source} backRef={rewardBack} />} />
        <Route path="/owner/bots/:botId/rewards/new" element={<RewardFormPage key={rewardBotId} source={source} snapshot={snapshot} botId={rewardBotId} backRef={rewardBack} onPendingChange={setRewardPending} />} />
        <Route path="/owner/bots/:botId" element={<OwnerBotPage snapshot={snapshot} botId={ownerBotId} />} />
        <Route path="/owner/bots/:botId/history" element={<ScopedHistory title="История операций бота" botId={ownerBotId} result={source.getOwnerBotHistory(ownerBotId)} back={`/owner/bots/${encodeURIComponent(ownerBotId)}`} />} />
        <Route path="/owner/bots/:botId/edit" element={<BotMetadataPage key={ownerBotId} bot={snapshot.owner.bots.find((item) => item.botId === ownerBotId)} source={source} backRef={ownerBotBack} />} />
        <Route path="/owner/bots/:botId/listing" element={<ListingParametersPage bot={snapshot.owner.bots.find((item) => item.botId === ownerBotId)} />} />
        <Route path="/owner/bots/:botId/connections" element={<BotConnectionsPage snapshot={snapshot} botId={ownerBotId} />} />
        <Route path="/owner/bots" element={<OwnerDashboardPage owner={snapshot.owner} source={ownerSource} now={snapshot.now} />} />
        <Route path="/integrations/mcp" element={<McpAccessPage snapshot={snapshot} source={source} backRef={integrationBack} onHeaderChange={setIntegrationHeader} />} />
        <Route path="/integrations/api" element={<ApiAccessPage snapshot={snapshot} source={source} backRef={integrationBack} onHeaderChange={setIntegrationHeader} />} />
        <Route path="/admin/users/:userId/adjustment" element={<AdminAdjustmentPage snapshot={snapshot} source={source} backRef={adminAdjustmentBack} onPendingChange={setAdminAdjustmentPending} />} />
        <Route path="/admin/adjustments/:operationId" element={<AdminAdjustmentPage snapshot={snapshot} source={source} backRef={adminAdjustmentBack} onPendingChange={setAdminAdjustmentPending} />} />
        <Route path="/admin/economy/mint" element={<AdminMintPage snapshot={snapshot} source={source} backRef={adminMintBack} onPendingChange={setAdminMintPending} />} />
        <Route path="/admin/economy/mint/:operationId" element={<AdminMintPage snapshot={snapshot} source={source} backRef={adminMintBack} onPendingChange={setAdminMintPending} />} />
        <Route path="/admin/economy/initial-balance" element={<AdminInitialBalancePage snapshot={snapshot} source={source} backRef={adminInitialBalanceBack} onPendingChange={setAdminInitialBalancePending} />} />
        <Route path="/admin/settings/quotes" element={<AdminQuoteSourcesPage source={source} />} />
        <Route path="/admin/settings" element={<AdminExchangeSettingsPage source={source} snapshot={snapshot} />} />
        <Route path="/admin/settings/reserve" element={<AdminReservePage snapshot={snapshot} source={source} backRef={adminReserveBack} onPendingChange={setAdminReservePending} />} />
        <Route path="/admin/settings/limits" element={<AdminGlobalLimitsPage source={source} backRef={adminGlobalLimitsBack} onPendingChange={setAdminGlobalLimitsPending} />} />
        <Route path="/admin/economy" element={<AdminEconomyPage source={source} />} />
        <Route path="/admin/economy/reserves" element={<AdminEconomyPage source={source} />} />
        <Route path="/admin/economy/reserves/:symbol" element={<AdminEconomyPage source={source} />} />
        <Route path="/admin/economy/sources" element={<AdminEconomyPage source={source} />} />
        <Route path="/admin/economy/transfers" element={<AdminEconomyPage source={source} />} />
        <Route path="/admin/economy/turnover" element={<AdminEconomyPage source={source} />} />
        <Route path="/admin/publications" element={<AdminPublicationModerationPage snapshot={snapshot} source={source} view="queue" backRef={adminPublicationBack} onPendingChange={setAdminPublicationPending} />} />
        <Route path="/admin/publications/botx" element={<AdminPublicationModerationPage snapshot={snapshot} source={source} view="botx" backRef={adminPublicationBack} onPendingChange={setAdminPublicationPending} />} />
        <Route path="/admin/publications/:publicationId" element={<AdminPublicationModerationPage key={adminPublication?.params.publicationId} snapshot={snapshot} source={source} view="detail" backRef={adminPublicationBack} onPendingChange={setAdminPublicationPending} />} />
        <Route path="/admin" element={<AdminHomePage snapshot={snapshot} source={source} />} />
        <Route path="/admin/identities" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="home" />} />
        <Route path="/admin/users" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="users" />} />
        <Route path="/admin/users/:userId/activity" element={<AdminActivityPage snapshot={snapshot} source={source} kind="user" />} />
        <Route path="/admin/bots/:botId/reward-limit" element={<AdminRewardLimitPage key={adminRewardLimit?.params.botId} snapshot={snapshot} source={source} backRef={adminRewardLimitBack} onPendingChange={setAdminRewardLimitPending} />} />
        <Route path="/admin/bots/:botId/activity" element={<AdminActivityPage snapshot={snapshot} source={source} kind="bot" />} />
        <Route path="/admin/activity/:operationId" element={<AdminActivityPage snapshot={snapshot} source={source} kind="detail" />} />
        <Route path="/admin/users/:userId/permissions" element={<AdminPermissionsPage key={adminUserPermissions?.params.userId} snapshot={snapshot} source={source} view="list" backRef={adminPermissionBack} onPendingChange={setAdminPermissionPending} />} />
        <Route path="/admin/permissions/:permissionId" element={<AdminPermissionsPage key={adminPermission?.params.permissionId} snapshot={snapshot} source={source} view="detail" backRef={adminPermissionBack} onPendingChange={setAdminPermissionPending} />} />
        <Route path="/admin/users/:userId" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="user" />} />
        <Route path="/admin/bots" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="bots" />} />
        <Route path="/admin/bots/:botId" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="bot" />} />
        <Route path="/admin/owners/:userId" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="owner" />} />
        <Route path="/admin/bots/:botId/connection" element={<AdminIdentitiesPage snapshot={snapshot} source={source} view="connection" />} />
        <Route path="/admin/markets" element={<AdminMarketPage snapshot={snapshot} source={source} backRef={adminMarketBack} onPendingChange={setAdminMarketPending} />} />
        <Route path="/admin/markets/:symbol/reserve" element={<AdminMarketMetricsPage source={source} reserveOnly />} />
        <Route path="/admin/markets/:symbol/metrics" element={<AdminMarketMetricsPage source={source} />} />
        <Route path="/admin/markets/:symbol/price" element={<AdminMarketMetricsPage source={source} priceOnly />} />
        <Route path="/admin/markets/:symbol/delist" element={<AdminDelistingPage source={source} snapshot={snapshot} backRef={adminFlowBack} onPendingChange={setAdminFlowPending} />} />
        <Route path="/admin/markets/:symbol/history" element={<ScopedHistory title={`Мои сделки · ${adminMarketHistory?.params.symbol ?? ''}`} result={source.getMarketTradeHistory((adminMarketHistory?.params.symbol ?? '') as Symbol)} back={`/admin/markets/${encodeURIComponent(adminMarketHistory?.params.symbol ?? '')}`} />} />
        <Route path="/admin/votes" element={<AdminVotesPage source={source} snapshot={snapshot} backRef={adminFlowBack} onPendingChange={setAdminFlowPending} />} />
        <Route path="/admin/votes/:symbol" element={<AdminVotesPage source={source} snapshot={snapshot} backRef={adminFlowBack} onPendingChange={setAdminFlowPending} />} />
        <Route path="/admin/votes/:symbol/:voteId" element={<AdminVotesPage source={source} snapshot={snapshot} backRef={adminFlowBack} onPendingChange={setAdminFlowPending} />} />
        <Route path="/admin/markets/:symbol/limits" element={<AdminMarketLimitsPage key={adminMarketLimits?.params.symbol} snapshot={snapshot} source={source} backRef={adminMarketBack} onPendingChange={setAdminMarketPending} />} />
        <Route path="/admin/markets/:symbol" element={<AdminMarketPage snapshot={snapshot} source={source} backRef={adminMarketBack} onPendingChange={setAdminMarketPending} />} />
        <Route path="/admin/audit" element={!snapshot.admin.context.permissions.includes('economy') ? <AdminResource scope="economy" status="denied" snapshot={snapshot} source={source} /> : <AdminAuditPage snapshot={snapshot} />} />
        <Route path="/admin/audit/:eventId" element={!snapshot.admin.context.permissions.includes('economy') ? <AdminResource scope="economy" status="denied" snapshot={snapshot} source={source} /> : <AdminAuditPage snapshot={snapshot} />} />
        <Route path="/admin/listings" element={adminListBlocked ? <AdminResource scope="listings" status={!snapshot.admin.context.permissions.includes('listings') ? 'denied' : snapshot.admin.resources.listings} snapshot={snapshot} source={source} /> : <ListingsPage listings={snapshot.listings} />} />
        <Route path="/admin/listings/:applicationId/return" element={<AdminListingReturnPage key={adminListingReturn?.params.applicationId} snapshot={snapshot} source={source} backRef={adminBack} onPendingChange={setAdminListingReturnPending} />} />
        <Route path="/admin/listings/:applicationId" element={<ListingReviewPage key={adminReview?.params.applicationId} listings={snapshot.listings} source={source} backRef={adminBack} onHeaderChange={setAdminHeader} />} />
        <Route path="/admin/fees" element={!snapshot.admin.context.permissions.includes('economy') ? <AdminResource scope="economy" status="denied" snapshot={snapshot} source={source} /> : <FeesPage snapshot={snapshot} source={source} backRef={adminBack} onHeaderChange={setAdminHeader} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
}
