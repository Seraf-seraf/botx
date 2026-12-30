import {useCallback, useEffect} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import type {BotBalance, RewardPage} from '../../shared/data/wallet-contracts';
import {PendingDebitNotice, useWalletData, walletName, WalletScreen} from './WalletPage';
import styles from './RewardEntry.module.css';

export function RewardPair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

export function BotRewardsPage({snapshot, botId, backRef}: {snapshot: AppSnapshot; botId: string; backRef: MutableRefObject<(() => void) | undefined>}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const path = `/owner/bots/${encodeURIComponent(botId)}`;
  const history = new URLSearchParams(location.search).get('view') === 'history';
  const pendingReward = snapshot.reward.history.find((item) => item.botId === botId && item.status === 'unknown');
  useEffect(() => { backRef.current = () => void navigate(history ? `${path}/rewards` : pendingReward ? `${path}/rewards/${encodeURIComponent(pendingReward.id)}` : path, {state: {transition: 'back'}}); return () => { backRef.current = undefined; }; }, [backRef, history, navigate, path, pendingReward]);
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const budget = snapshot.reward.budgets[botId];
  if (!bot || !budget) return <div className={styles.page}><h1>Бот не найден</h1><Button onClick={() => void navigate(path)}>К боту</Button></div>;
  if (!snapshot.reward.canIssue) return <div className={styles.page}><h1>Выдача недоступна</h1><div className={styles.center}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Нет права выдачи</h2><p className={styles.caption}>Текущий аккаунт не может отправлять награды от имени {bot.name}.</p></div><Button onClick={() => void navigate(path)}>К боту</Button></div>;
  const latest = pendingReward ?? snapshot.reward.history.find((item) => item.botId === botId && item.status);
  if (latest?.status === 'unknown') return <div className={styles.page}><h1>Награды {bot.name}</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Последний подтверждённый баланс</span><strong className={styles.amount}>{formatBc(budget.walletAvailableMinor)}</strong><span className={styles.caption}>Баланс обновляется</span></Card><div className={`${styles.notice} ${styles.warning}`}><strong>Проверяем награду</strong><p>Результат выдачи {formatBc(latest.amountMinor)} пользователю {latest.recipientLabel} ещё неизвестен.</p></div><button className={styles.row} onClick={() => void navigate(`${path}/rewards/history`)}><span>История наград<Icon name="chevron-right" /></span><span className={styles.caption}>{latest.number} · Результат уточняется</span></button><Button onClick={() => void navigate(`${path}/rewards/${encodeURIComponent(latest.id)}`)}>Проверить статус</Button></div>;
  if (history) return <div className={styles.page}><h1>История наград</h1><p className={styles.caption}>{bot.name}</p><Card className={styles.card ?? ''}><strong>Сегодня</strong><RewardPair label="Выдано" value={formatBc(budget.usedTodayMinor)} /></Card>{snapshot.reward.history.filter((item) => item.botId === botId).map((item) => <Card key={item.id} className={styles.card ?? ''}><strong>{item.recipientLabel} · {new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(item.createdAt)}</strong><RewardPair label="Награда" value={formatBc(item.amountMinor)} /><RewardPair label="Назначение" value={item.reason} /><RewardPair label="Результат" value="Выполнено" /></Card>)}</div>;
  return <div className={styles.page}><h1>Награды {bot.name}</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Доступно в кошельке</span><strong className={styles.amount}>{formatBc(budget.walletAvailableMinor)}</strong><span className={styles.caption}>Средства {bot.name}</span></Card><Card className={styles.card ?? ''}><strong>Награды за сегодня</strong><RewardPair label="Уже выдано" value={formatBc(budget.usedTodayMinor)} /></Card>{latest && <button className={styles.row} type="button" onClick={() => void navigate(`${path}/rewards/${encodeURIComponent(latest.id)}`)}><span>{latest.recipientLabel} получил {formatBc(latest.amountMinor)}<Icon name="chevron-right" /></span><span className={styles.caption}>Последняя награда · {new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(latest.createdAt)}</span></button>}<button className={styles.row} type="button" onClick={() => void navigate(`${path}/rewards/history`)}><span>История наград<Icon name="chevron-right" /></span></button>{!latest && <div className={styles.notice}><strong>Права владельца</strong><p>Тебе доступна выдача наград от имени {bot.name}.</p></div>}<div className={styles.actions}><Button onClick={() => void navigate(`${path}/rewards/new`)}>Выдать награду</Button></div></div>;
}

interface BotScreenProps {
  source: ServerSource;
  botId: string;
}

export function ConnectedBotWallet({source, botId}: BotScreenProps): ReactElement {
  const navigate = useNavigate();
  const pending = source.transfers.pendingTransfer(botId);
  const base = '/owner/bots/' + botId;
  const read = useCallback((signal: AbortSignal): Promise<BotBalance> => source.transfers.bot(botId, signal), [source, botId]);
  const {data, notice, refresh} = useWalletData(read);
  return <WalletScreen back={(): void => {void navigate('/owner/bots');}}>
    <h1>Кошелёк бота</h1>
    {notice}
    {data && <>
      <Card className={styles.card ?? ''}>
        <strong>@{data.username} · Бот №{botId}</strong>
        <span className={styles.caption}>{pending ? 'Последний подтверждённый баланс' : 'Доступно'}</span>
        <strong className={styles.amount}>{bc(data.availableMinor)}</strong>
        {data.lockedMinor !== '0' && <RewardPair label="Заблокировано" value={bc(data.lockedMinor)} />}
      </Card>
      {pending ? <PendingDebitNotice source={source} debit={pending} kind="transfer" /> :
        <Button onClick={(): void => {void navigate('/transfers/new?botId=' + botId);}}>Перевести BC</Button>}
      <Button variant="secondary" onClick={(): void => {void navigate(base + '/payment-requests/new');}}>Выставить счёт</Button>
      <Button variant="secondary" onClick={(): void => {void navigate(base + '/rewards');}}>Награды</Button>
      <Button variant="secondary" onClick={(): void => {void navigate('/wallet/history?botId=' + botId);}}>История операций</Button>
      <Button variant="secondary" onClick={refresh}>Обновить баланс</Button>
    </>}
  </WalletScreen>;
}

export function ConnectedBotRewards({source, botId}: BotScreenProps): ReactElement {
  const navigate = useNavigate();
  const pending = source.payments.pendingReward(botId);
  const base = '/owner/bots/' + botId;
  const read = useCallback((signal: AbortSignal): Promise<RewardPage> =>
    source.payments.rewards(botId, '', signal), [source, botId]);
  const {data, notice, refresh} = useWalletData(read);
  return <WalletScreen back={(): void => {void navigate(base + '/wallet');}}>
    <h1>Награды</h1>
    {notice}
    {data && <>
      <Card className={styles.card ?? ''}>
        <strong>@{data.username}</strong>
        <RewardPair label="В кошельке бота" value={bc(data.availableMinor)} />
        <RewardPair label="Выдано сегодня (UTC)" value={bc(data.todayMinor)} />
        <RewardPair label="Комиссия" value={data.rewardRate.replace('.', ',') + '%'} />
      </Card>
      {pending ? <>
        <div className={`${styles.notice} ${styles.warning}`} role="status">
          <strong>Проверяем награду</strong>
          <span>{walletName(pending.recipient)} · {bc(pending.amountMinor)}</span>
          <span>Результат уточняется. Не отправляйте награду повторно.</span>
        </div>
        <Button onClick={(): void => source.showPaymentRecovery(true)}>К проверке статуса</Button>
      </> : data.enabled ? <Button onClick={(): void => {void navigate(base + '/rewards/new');}}>Выдать награду</Button> :
        <p role="status">Выдача наград временно отключена.</p>}
      <Button variant="secondary" onClick={(): void => {void navigate(base + '/rewards/history');}}>История наград</Button>
      <Button variant="secondary" onClick={refresh}>Обновить</Button>
    </>}
  </WalletScreen>;
}
