import {useCallback, useEffect} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate, useSearchParams} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {rewardDayKey} from '../../shared/data/wallet-operations';
import {Card} from '../../shared/ui/Card';
import {formatBc} from '../../shared/ui/market';
import {RewardPair} from './BotRewardsPage';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import type {RewardPage, WalletEntry} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {PendingDebitNotice, useWalletData, walletName, WalletScreen} from './WalletPage';
import styles from './RewardExecution.module.css';

export function BotRewardHistoryPage({snapshot, botId, backRef}: {snapshot: AppSnapshot; botId: string; backRef: MutableRefObject<(() => void) | undefined>}): ReactElement {
  const navigate = useNavigate();
  const base = `/owner/bots/${encodeURIComponent(botId)}/rewards`;
  useEffect(() => { backRef.current = () => void navigate(base, {state: {transition: 'back'}}); return () => { backRef.current = undefined; }; }, [backRef, base, navigate]);
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const budget = snapshot.reward.budgets[botId];
  const items = snapshot.reward.history.filter((item) => item.botId === botId);
  const unknown = items.some((item) => item.status === 'unknown');
  const latest = items.find((item) => item.status === 'confirmed');
  const previousToday = latest && budget && rewardDayKey(latest.createdAt) === budget.dayKey ? Math.max(0, budget.usedTodayMinor - latest.amountMinor) : undefined;
  return <div className={styles.page}><h1>История наград</h1><p className={styles.caption}>{bot?.name}</p>{budget && !unknown && <Card className={styles.card ?? ''}><strong>Сегодня</strong><RewardPair label="Выдано" value={formatBc(budget.usedTodayMinor)} /></Card>}{items.filter((item) => !unknown || item.status === 'unknown').map((item) => item.status ? <button className={styles.row} key={item.id} onClick={() => void navigate(`${base}/${encodeURIComponent(item.id)}`)}><span>{item.recipientLabel} · {formatBc(item.amountMinor)}</span><span className={styles.caption}>{item.status === 'unknown' ? `Результат уточняется · ${item.number}` : `${item.reason} · Выполнено · ${new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(item.createdAt)}`}</span></button> : <Card key={item.id} className={styles.card ?? ''}><strong>{item.recipientLabel} · {formatBc(item.amountMinor)}</strong><span className={styles.caption}>{item.reason} · Выполнено</span></Card>)}{previousToday !== undefined && <p className={styles.caption}>До этой награды сегодня выдано {formatBc(previousToday)}.</p>}</div>;
}

export function ConnectedRewardHistory({source, botId}: {source: ServerSource; botId: string}): ReactElement {
  const navigate = useNavigate();
  const pending = source.payments.pendingReward(botId);
  const [params, setParams] = useSearchParams();
  const cursor = params.get('cursor') ?? '';
  const setCursor = (value: string): void => {void setParams(value ? {cursor: value} : {}, {replace: true});};
  const read = useCallback((signal: AbortSignal): Promise<RewardPage> =>
    source.payments.rewards(botId, cursor, signal), [source, botId, cursor]);
  const {data, notice, refresh} = useWalletData(read);
  return <WalletScreen back={(): void => {void navigate('/owner/bots/' + botId + '/rewards');}}>
    <h1>История наград</h1>
    {notice}
    {data && <>
      <Card className={styles.card ?? ''}>
        <strong>@{data.username}</strong>
        <RewardPair label="Выдано сегодня (UTC)" value={bc(data.todayMinor)} />
        <RewardPair label="Доступно" value={bc(data.availableMinor)} />
      </Card>
      {pending && !cursor && <PendingDebitNotice source={source} debit={pending} kind="reward" />}
      {!pending && data.items.length === 0 && <p>Пока нет наград</p>}
      {data.items.map((row: WalletEntry): ReactElement =>
        <button type="button" className={styles.row} key={row.operationId} onClick={(): void => {
          void navigate('/operations/' + row.operationId + '?botId=' + botId, {state: {fromWallet: true}});
        }}>
          <strong>{walletName(row.transfer!.recipient)} · {bc(row.transfer!.amountMinor)}</strong>
          <span>{row.transfer!.message}</span>
          <span className={styles.caption}>№{row.operationId} · {new Date(row.createdAt).toLocaleString('ru-RU')}</span>
        </button>)}
      {data.nextCursor && <Button onClick={(): void => setCursor(data.nextCursor ?? '')}>Следующая страница</Button>}
      <Button variant="secondary" onClick={cursor ? (): void => setCursor('') : refresh}>
        {cursor ? 'Сначала' : 'Обновить'}
      </Button>
    </>}
  </WalletScreen>;
}
