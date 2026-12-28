import {bc} from '../shared/data/economy-client';
import type {Wallet} from '../shared/data/economy-client';
import {useRef, useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {Button} from '../shared/ui/Button';
import type {ReactElement} from 'react';
import type {AppDataSource, AppSnapshot, OperationResult} from '../shared/data/contracts';
import {InitialGrantState} from '../features/wallet/InitialGrantState';
import {balanceLabel} from '../features/wallet/WalletPage';
import {Card} from '../shared/ui/Card';
import {Feedback} from '../shared/ui/Feedback';
import {Icon} from '../shared/ui/Icon';
import {OperationList} from '../shared/ui/OperationList';
import {formatBc} from '../shared/ui/market';
import styles from './Pages.module.css';
import grantStyles from './BalancePage.module.css';

interface BalanceProps {
  snapshot: AppSnapshot;
  source: AppDataSource;
  onBonus: () => Promise<OperationResult>;
}

export function BalancePage({snapshot, source, onBonus}: BalanceProps): ReactElement {
  const navigate = useNavigate();
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const grantStatus = snapshot.initialGrant?.status;
  const otherOperations = grantStatus === 'granted'
    ? snapshot.operations.filter(({id}) => id !== snapshot.initialGrant?.requestId)
    : snapshot.operations;
  async function handleBonus(): Promise<void> {
    if (submitting.current || snapshot.bonusClaimed) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      const result = await onBonus();
      if (!result.ok && result.reason !== 'claimed') {
        setError('Не удалось сохранить бонус. Попробуйте ещё раз.');
      }
    } finally {
      setPending(false);
      submitting.current = false;
    }
  }

  return (
    <div className={styles.page}>
      <h1>Баланс</h1>
      <Card className={grantStatus === 'pending' || grantStatus === 'granted' ? grantStyles.summary ?? '' : styles.balanceSummary ?? ''}>
        <p className={styles.caption}>Доступно</p>
        <strong className={styles.total}>{snapshot.operations.some(({kind}) => kind === 'payment') ? formatBc(snapshot.balance).replace(/,(\d) BC$/, ',$10 BC') : formatBc(snapshot.balance)}</strong>
        {(grantStatus !== 'pending' && grantStatus !== 'granted' || (snapshot.transfer?.blockedMinor ?? 0) > 0) && <p className={styles.caption}>Заблокировано · {formatBc(snapshot.transfer?.blockedMinor ?? 0)}</p>}
      </Card>
      {snapshot.initialGrant?.status === 'pending' && <InitialGrantState source={source} />}
      {grantStatus === 'granted' && <Card className={grantStyles.history ?? ''}><strong>История операций</strong><ul><li><span>Стартовое начисление</span>{snapshot.initialGrant?.amountMinor !== undefined && <strong>+{formatBc(snapshot.initialGrant.amountMinor)}</strong>}</li></ul></Card>}
      {(grantStatus === 'pending' || grantStatus === 'granted') && <Button variant={grantStatus === 'pending' ? 'secondary' : 'primary'} onClick={() => void navigate('/')}>К бирже</Button>}
      <Button onClick={() => { void navigate('/wallet', {state: {origin: 'balance'}}); }}>Перевести BC</Button>
      <button className={styles.bonus} data-claimed={snapshot.bonusClaimed} type="button" onClick={() => { void handleBonus(); }} aria-busy={pending || undefined} disabled={snapshot.bonusClaimed || pending}>
        <span className={styles.bonusIcon}><Icon name={snapshot.bonusClaimed ? 'check' : 'gift'} /></span>
        <span className={styles.bonusBody}>
          <strong>{snapshot.bonusClaimed ? 'Бонус получен' : 'Ежедневный бонус'}</strong>
          <span className={styles.bonusAction}>{snapshot.bonusClaimed ? 'Следующий бонус — завтра' : 'Забрать +100 BC'}</span>
          <span className={styles.tiny}>{snapshot.bonusClaimed ? '+100 BC на балансе' : 'Новая награда каждый день'}</span>
        </span>
      </button>
      {error && <Feedback title={error} />}
      <section className={styles.section} aria-labelledby="balance-operations">
        <h2 id="balance-operations">История операций</h2>
        <Button variant="secondary" onClick={() => void navigate('/wallet/history', {state: {origin: 'balance'}})}>Переводы и награды</Button>
        <OperationList operations={otherOperations} now={snapshot.now} hideEmpty={grantStatus === 'granted'} />
      </section>
    </div>
  );
}

export function ConnectedBalance({wallet, pending, check}: {
  wallet: Wallet; pending: boolean; check: () => Promise<boolean>;
}): ReactElement {
  const navigate = useNavigate();
  return (
    <div className={styles.page}>
      <h1>Баланс</h1>
      <Card className={styles.balanceSummary ?? ''}>
        <p className={styles.caption}>{balanceLabel(pending)}</p>
        <strong className={styles.total}>{bc(wallet.availableMinor)}</strong>
        <p className={styles.caption}>Заблокировано · {bc(wallet.lockedMinor)}</p>
      </Card>
      {!wallet.granted && (
        <InitialGrantState
          source={{
            checkInitialGrant: async (): ReturnType<AppDataSource['checkInitialGrant']> => {
              try {
                return {ok: true, status: (await check()) ? 'granted' : 'pending'};
              } catch {
                return {ok: false, reason: 'storage'};
              }
            },
          }}
        />
      )}
      {wallet.granted && <p>Стартовое начисление · №{wallet.grantId}</p>}
      <Button onClick={(): void => {void navigate('/transfers/new');}}>Перевести BC</Button>
      <Button variant="secondary" onClick={(): void => {void navigate('/payments/open');}}>Открыть счёт</Button>
      <Button variant="secondary" onClick={(): void => {void navigate('/wallet/permissions');}}>Разрешения ботам</Button>
      <Button variant="secondary" onClick={() => void navigate('/wallet/history')}>История операций</Button>
    </div>
  );
}
