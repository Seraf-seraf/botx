import type {ReactElement} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import type {WalletHistoryItem} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatTransferBc as formatBc} from './TransferConfirmation';
import styles from './TransferEntry.module.css';
import historyStyles from './TransferHistoryWallet.module.css';

export function latestConfirmedWalletOperation(snapshot: AppSnapshot): WalletHistoryItem | undefined {
  const latestId = snapshot.operations.find((operation) => snapshot.walletHistory?.some((item) => item.id === operation.id && item.status === 'confirmed'))?.id;
  return snapshot.walletHistory?.find((item) => item.id === latestId);
}

export function WalletPage({snapshot, source}: {snapshot: AppSnapshot; source: AppDataSource}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const latest = latestConfirmedWalletOperation(snapshot);
  const pending = snapshot.walletHistory?.find((item) => item.kind === 'transfer' && item.status === 'unknown');
  return <div className={styles.page}>
    <h1>Баланс</h1>
    {snapshot.transfer?.status === 'error' ? <>
      <div className={styles.center}><span className={`${styles.symbol} ${styles.negative}`}><Icon name="x" /></span><h2>Баланс не загрузился</h2><p className={styles.caption}>Не удалось получить актуальные данные кошелька.</p></div>
      <Button onClick={() => { void source.reloadTransfer(); }}>Повторить</Button>
    </> : <>
      <Card className={styles.card ?? ''}><span className={styles.caption}>{pending ? 'Последний подтверждённый баланс' : 'Доступно'}</span><strong className={styles.amount}>{formatBc(snapshot.balance)}</strong><span className={styles.caption}>{pending ? 'Обновляется после перевода' : `Заблокировано · ${formatBc(snapshot.transfer?.blockedMinor ?? 0)}`}</span></Card>
      {pending ? <div className={historyStyles.pendingNotice}><strong>Результат ещё неизвестен</strong><span>Проверяем перевод {pending.label === 'maria' ? 'Марии' : pending.label} на {formatBc(pending.amountMinor)}. Номер {pending.number}.</span></div> : latest?.kind === 'transfer' && <><div className={historyStyles.successNotice}><strong>Перевод выполнен</strong><span>{latest.label === 'maria' ? 'Мария' : latest.label} {latest.recipientKind === 'bot' ? 'получил' : 'получила'} {formatBc(latest.amountMinor - (snapshot.operations.find((op) => op.id === latest.id)?.feeMinor ?? 0))}.</span></div><button className={styles.row} type="button" onClick={() => void navigate(`/transfers/${encodeURIComponent(latest.id)}`, {state: {walletOrigin: location.state?.origin}})}><span>Последняя операция <Icon name="chevron-right" /></span><span className={styles.caption}>−{formatBc(latest.amountMinor)} · {latest.label === 'maria' ? 'Марии' : latest.label}</span></button></>}
      <button className={styles.row} type="button" onClick={() => { void navigate('/wallet/history', {state: {origin: 'wallet', walletOrigin: location.state?.origin}}); }}><span>История операций <Icon name="chevron-right" /></span><span className={styles.caption}>{pending ? '1 операция ожидает результата' : latest ? `Сегодня · ${snapshot.walletHistory?.length} операция` : 'Переводы и награды'}</span></button>
      {pending ? <Button onClick={() => void navigate(`/transfers/${encodeURIComponent(pending.id)}`, {state: {walletOrigin: location.state?.origin}})}>Проверить статус</Button> : <Button onClick={() => { void navigate('/transfers/new', {state: {next: Boolean(latest), walletOrigin: location.state?.origin}}); }}>{latest ? 'Новый перевод' : 'Перевести BC'}</Button>}
    </>}
  </div>;
}
