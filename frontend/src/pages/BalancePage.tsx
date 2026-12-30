import {bc} from '../shared/data/economy-client';
import type {Wallet} from '../shared/data/economy-client';
import {useRef, useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {Button} from '../shared/ui/Button';
import type {ReactElement} from 'react';
import type {AppDataSource, AppSnapshot, OperationResult} from '../shared/data/contracts';
import {InitialGrantState} from '../features/wallet/InitialGrantState';
import {LockedBalance, balanceLabel} from '../features/wallet/WalletPage';
import {Card} from '../shared/ui/Card';
import {Feedback} from '../shared/ui/Feedback';
import {Icon} from '../shared/ui/Icon';
import type {IconName} from '../shared/ui/Icon';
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
        <LockedBalance minor={snapshot.transfer?.blockedMinor} className={styles.caption} />
      </Card>
      {snapshot.initialGrant?.status === 'pending' && <InitialGrantState source={source} />}
      {(grantStatus === 'pending' || grantStatus === 'granted') && <Button variant="secondary" onClick={() => void navigate('/')}>К бирже</Button>}
      <Button onClick={() => { void navigate('/wallet', {state: {origin: 'balance'}}); }}>Перевести BC</Button>
      <button className={styles.bonus} data-claimed={snapshot.bonusClaimed} type="button" onClick={() => { void handleBonus(); }} aria-busy={pending || undefined} disabled={snapshot.bonusClaimed || pending}>
        <span className={styles.bonusIcon}><Icon name={snapshot.bonusClaimed ? 'check' : 'gift'} /></span>
        <span className={styles.bonusBody}>
          <strong>{snapshot.bonusClaimed ? 'Бонус получен' : 'Ежедневный бонус'}</strong>
          <span className={styles.bonusAction}>{snapshot.bonusClaimed ? 'Следующий бонус — завтра' : 'Забрать +100 BC'}</span>
        </span>
      </button>
      {error && <Feedback title={error} />}
      <section className={styles.section} aria-labelledby="balance-operations">
        <h2 id="balance-operations">История операций</h2>
        <Button variant="secondary" onClick={() => void navigate('/wallet/history', {state: {origin: 'balance'}})}>Переводы и награды</Button>
        <OperationList operations={snapshot.operations} now={snapshot.now} initialGrantId={snapshot.initialGrant?.requestId} />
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
        <LockedBalance minor={wallet.lockedMinor} className={styles.caption} />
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
      <Button variant={wallet.granted ? 'primary' : 'secondary'} onClick={(): void => {void navigate('/transfers/new');}}>
        Перевести BC
      </Button>
    </div>
  );
}

export function BalanceMenu({hasWallet, admin}: {hasWallet: boolean; admin: boolean}): ReactElement {
  const navigate = useNavigate();
  const entry = (path: string, label: string, icon: IconName): ReactElement => (
    <li>
      <button type="button" onClick={(): void => {void navigate(path);}}>
        <Icon name={icon} size={20} />
        {label}
        <Icon name="chevron-right" size={18} />
      </button>
    </li>
  );
  return <ul className={styles.profileMenu}>
    {hasWallet && <>
      {entry('/payments/open', 'Открыть счёт', 'receipt')}
      {entry('/wallet/history', 'История операций', 'history')}
      {entry('/wallet/permissions', 'Разрешения ботам', 'robot')}
    </>}
    {entry('/news', 'Новости', 'receipt')}
    {entry('/owner/bots', 'Мои боты', 'briefcase')}
    {admin && entry('/admin', 'Администрирование', 'settings')}
  </ul>;
}
