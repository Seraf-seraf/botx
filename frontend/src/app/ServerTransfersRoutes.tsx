import {useCallback, useEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {Navigate, useBlocker, useLocation, useMatch, useNavigate, useSearchParams} from 'react-router-dom';
import {ConnectedAdminPermissions} from '../features/admin/AdminPermissionsPage';
import {ConnectedTransferForm} from '../features/wallet/TransferFormPage';
import {PermissionResult, TransferPermissionsPage} from '../features/wallet/TransferPermissionsPage';
import {ConnectedTransferResult} from '../features/wallet/TransferResultPage';
import {ConnectedHistory, ConnectedOperation} from '../features/wallet/WalletHistoryPage';
import {ConnectedWallet, PendingDebitDetails, PendingWalletHistory, useWalletHome, WalletScreen} from '../features/wallet/WalletPage';
import {positiveInt64 as validId} from '../shared/data/wire-values';
import type {ServerSource} from '../shared/data/server-source';
import type {TransferOutcome} from '../shared/data/wallet-contracts';
import {Button} from '../shared/ui/Button';
import {useRepeatPressGuard} from '../shared/ui/useRepeatPressGuard';

export function isTransferRoute(path: string): boolean {
  return ['/transfers/new', '/wallet', '/wallet/history', '/wallet/permissions', '/admin/permissions'].includes(path) ||
    path.startsWith('/operations/');
}

const repeatLabels: Record<string, string> = {
  transfer: 'Повторить перевод',
  permission_grant: 'Повторить выдачу разрешения',
  permission_update: 'Повторить изменение лимитов',
  permission_pause: 'Повторить приостановку',
  permission_resume: 'Повторить возобновление',
  permission_revoke: 'Повторить отзыв',
  permission_admin_revoke: 'Повторить отзыв',
};

export function TransferRecovery({source}: {source: ServerSource}): ReactElement {
  const navigate = useNavigate();
  const [result, setResult] = useState<TransferOutcome>();
  const [guarded, guard] = useRepeatPressGuard();
  const started = useRef(false);
  const busy = Boolean(source.snapshot().transferBusy);
  useBlocker((): boolean => Boolean(source.snapshot().transferBusy));
  const check = useCallback(async (requestId?: string, retry?: {retryId: string}): Promise<void> => {
    try {
      setResult(await source.transfer(retry, requestId));
    } catch {
      // The reference is still unresolved. A fresh key could duplicate the debit.
    }
  }, [source]);
  useEffect((): void => {
    if (started.current || !source.transfers.restored) return;
    started.current = true;
    void check();
  }, [source, check]);
  const pending = source.transfers.references;
  const transfer = pending.find(({kind}) => kind === 'transfer');
  const debit = transfer?.debit;
  const sender = result && 'quote' in result ? result.quote.sender : debit?.sender;
  const leave = (path: string): void => {
    const state = debit && path === '/wallet/history' ? {origin: 'wallet'} : null;
    source.showTransferRecovery(false);
    void navigate(path, {replace: true, state});
  };
  const home = (): void => leave('/balance');
  const back = (): void => leave(sender?.kind === 'bot' ? '/owner/bots/' + sender.id + '/wallet' : debit ? '/wallet' : '/balance');
  return <WalletScreen back={back} busy={busy}>
    {busy ? <p role="status">Проверяем результат…</p> : result ? (
      'quote' in result ? <ConnectedTransferResult receipt={result} leave={leave} /> :
        <PermissionResult receipt={result} done={(): void => leave(result.kind === 'permission_admin_revoke'
          ? '/admin/permissions' : '/wallet/permissions')} />
    ) : <>
      {debit ? <PendingDebitDetails debit={debit} kind="transfer" retryable={transfer.retryable} /> : <>
        <h1>Результат пока неизвестен</h1>
        <p>Проверьте статус перед новой командой.</p>
      </>}
      {pending.length > 1 ? pending.map(({kind, requestId}, index) =>
        <Button key={requestId} disabled={guarded} onClick={(event): void => {guard(event); void check(requestId);}}>
          {kind === 'transfer' ? 'Проверить перевод' : 'Проверить изменение разрешения №' + (index + 1)}
        </Button>) : <Button disabled={guarded} onClick={(event): void => {guard(event); void check();}}>Проверить статус</Button>}
      {pending.map(({kind, requestId, retryable}, index) => retryable &&
        <Button key={'retry-' + requestId} disabled={guarded} variant="secondary"
          onClick={(): void => {void check(undefined, {retryId: requestId});}}>
          {repeatLabels[kind]}{pending.length > 1 && kind !== 'transfer' && ' №' + (index + 1)}
        </Button>)}
      <PendingWalletHistory wallet={debit?.sender} leave={leave} />
      <Button variant="secondary" onClick={home}>К балансу</Button>
    </>}
  </WalletScreen>;
}

export function ServerTransfersRoutes({source, admin}: {source: ServerSource; admin: boolean}): ReactElement {
  const {pathname} = useLocation();
  const walletHome = useWalletHome();
  const [params] = useSearchParams();
  const botId = params.get('botId') ?? '';
  const operation = useMatch('/operations/:id');
  const navigate = useNavigate();
  const state = source.snapshot();
  useBlocker((): boolean => Boolean(source.snapshot().transferBusy));
  if (params.has('botId') && (!validId(botId) || params.getAll('botId').length !== 1)) return <Navigate to="/balance" replace />;
  if (pathname === '/wallet') return <ConnectedWallet source={source} />;
  if (pathname === '/wallet/history') {
    if (params.has('cursor') && (!validId(params.get('cursor')) || params.getAll('cursor').length !== 1))
      return <Navigate to="/balance" replace />;
    return <ConnectedHistory source={source} botId={botId} />;
  }
  if (operation && validId(operation.params.id)) {
    return <ConnectedOperation source={source} operationId={operation.params.id} botId={botId} />;
  }
  if (pathname === '/admin/permissions' && !admin) return <Navigate to="/balance" replace />;
  if (pathname === '/admin/permissions') return <ConnectedAdminPermissions source={source} />;
  if (pathname === '/wallet/permissions') return <TransferPermissionsPage source={source} />;
  if (source.transfers.unresolved && !state.transferBusy) return <WalletScreen back={(): void => {void navigate(walletHome);}}>
    <h1>Результат пока неизвестен</h1>
    <Button onClick={(): void => source.showTransferRecovery(true)}>Проверить статус</Button>
  </WalletScreen>;
  if (pathname === '/transfers/new') return <ConnectedTransferForm key={botId} source={source} botId={botId} />;
  return <Navigate to="/balance" replace />;
}
