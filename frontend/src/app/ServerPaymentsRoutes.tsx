import {useCallback, useEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Navigate, useBlocker, useLocation, useMatch, useNavigate} from 'react-router-dom';
import {useInvoiceExpired} from '../features/payments/useInvoiceExpired';
import {ConnectedInvoiceForm, ConnectedPaymentPage, ConnectedPaymentResult, OpenInvoicePage} from '../features/payments/PaymentPage';
import {ConnectedBotRewards, ConnectedBotWallet} from '../features/wallet/BotRewardsPage';
import {ConnectedRewardForm} from '../features/wallet/RewardFormPage';
import {ConnectedRewardHistory} from '../features/wallet/BotRewardHistoryPage';
import {ConnectedRewardResult} from '../features/wallet/RewardResultPage';
import {PendingDebitDetails, PendingWalletHistory, WalletScreen} from '../features/wallet/WalletPage';
import {positiveInt64 as validId} from '../shared/data/wire-values';
import type {ServerSource} from '../shared/data/server-source';
import type {PaymentOutcome} from '../shared/data/wallet-contracts';
import {Button} from '../shared/ui/Button';
import {useRepeatPressGuard} from '../shared/ui/useRepeatPressGuard';

export function isPaymentRoute(path: string): boolean {
  return path.startsWith('/payments/') || /^\/owner\/bots\/[^/]+(?:\/(wallet|rewards(?:\/new|\/history)?|payment-requests\/new))?$/.test(path);
}

export function PaymentRecovery({source}: {source: ServerSource}): ReactElement {
  const navigate = useNavigate();
  const [result, setResult] = useState<PaymentOutcome>();
  const [guarded, guard] = useRepeatPressGuard();
  const started = useRef(false);
  const busy = Boolean(source.snapshot().paymentBusy);
  useBlocker((): boolean => Boolean(source.snapshot().paymentBusy));
  const check = useCallback(async (retry?: {retryId: string}): Promise<void> => {
    try {
      setResult(await source.payment(retry));
    } catch {
      // No new command while a receipt is missing.
    }
  }, [source]);
  useEffect((): void => {
    if (started.current || !source.payments.restored) return;
    started.current = true;
    void check();
  }, [source, check]);
  const leave = (path: string): void => {
    source.showPaymentRecovery(false);
    void navigate(path, {replace: true});
  };
  const home = (): void => leave('/balance');
  const pending = source.payments.references[0];
  const expired = useInvoiceExpired(pending?.debit?.invoice?.expiresAt);
  const retryable = Boolean(pending?.retryable && !expired);
  const reward = pending?.kind === 'reward' ? pending.debit : undefined;
  const rewardBotId = result?.kind === 'reward' ? result.quote.sender.id : reward?.sender.id;
  const back = (): void => leave(rewardBotId ? '/owner/bots/' + rewardBotId + '/rewards' : '/balance');
  return <WalletScreen back={back} busy={busy}>
    {busy ? <p role="status">Проверяем результат…</p> : result ? (
      result.kind === 'reward' ? <ConnectedRewardResult receipt={result} leave={leave} /> :
        <ConnectedPaymentResult result={result} leave={leave} />
    ) : <>
      {pending?.debit && (pending.kind === 'reward' || pending.kind === 'payment') ?
        <PendingDebitDetails debit={pending.debit} kind={pending.kind} retryable={retryable} /> : <>
        <h1>Результат пока неизвестен</h1>
        <p>Проверьте статус перед новой командой.</p>
      </>}
      <Button disabled={guarded} onClick={(event): void => {guard(event); void check();}}>Проверить статус</Button>
      {expired && <p>Срок оплаты истёк. Доступна только проверка исходного платежа.</p>}
      {pending && retryable && <Button disabled={guarded} variant="secondary" onClick={(): void => {void check({retryId: pending.requestId});}}>
        {reward ? 'Повторить выдачу награды' : pending.kind === 'payment' ? 'Повторить оплату' :
          pending.kind === 'payment_create' ? 'Повторить создание счёта' : 'Повторить отмену счёта'}
      </Button>}
      <PendingWalletHistory wallet={pending?.debit?.sender} reward={Boolean(reward)} leave={leave} />
      <Button variant="secondary" onClick={home}>К балансу</Button>
    </>}
  </WalletScreen>;
}

export function ServerPaymentsRoutes({source}: {source: ServerSource}): ReactElement {
  const {pathname} = useLocation();
  const paymentId = useMatch('/payments/:requestId')?.params.requestId;
  const owner = useMatch('/owner/bots/:botId/*');
  const botId = owner?.params.botId;
  const navigate = useNavigate();
  useBlocker((): boolean => Boolean(source.snapshot().paymentBusy));
  const section = owner?.params['*'];
  if (validId(botId)) {
    if (!section || section === 'wallet') return <ConnectedBotWallet source={source} botId={botId} />;
    if (section === 'rewards') return <ConnectedBotRewards source={source} botId={botId} />;
    if (section === 'rewards/history') return <ConnectedRewardHistory source={source} botId={botId} />;
  }
  if (paymentId === 'open') return <OpenInvoicePage />;
  if (validId(paymentId)) return <ConnectedPaymentPage source={source} paymentId={paymentId} />;
  if (source.payments.unresolved && !source.snapshot().paymentBusy) {
    return <WalletScreen back={(): void => {void navigate('/balance');}}>
      <h1>Результат пока неизвестен</h1>
      <Button onClick={(): void => source.showPaymentRecovery(true)}>Проверить статус</Button>
    </WalletScreen>;
  }
  if (validId(botId) && section === 'rewards/new') return <ConnectedRewardForm source={source} botId={botId} />;
  if (validId(botId) && section === 'payment-requests/new') return <ConnectedInvoiceForm source={source} botId={botId} />;
  return <Navigate to={pathname.startsWith('/owner/') ? '/owner/bots' : '/balance'} replace />;
}
