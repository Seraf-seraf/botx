import {useEffect, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {rewardDayKey} from '../../shared/data/wallet-operations';
import type {RewardResult, WalletReceipt} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {bc} from '../../shared/data/economy-client';
import {walletName} from './WalletPage';
import {RewardPair} from './BotRewardsPage';
import styles from './RewardExecution.module.css';

export function RewardResultPage({source, backRef, received = false}: {source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; received?: boolean}): ReactElement {
  const {requestId = '', operationId = '', botId: routeBotId} = useParams();
  const id = received ? operationId : requestId;
  const navigate = useNavigate();
  const location = useLocation();
  const [result, setResult] = useState<RewardResult | null | undefined>(location.state?.result as RewardResult | undefined);
  const [checking, setChecking] = useState(false);
  useScreenBackDisabled(checking);
  const [error, setError] = useState(false);
  useEffect(() => { let active = true; void source.getReward(id).then((value) => { if (active) setResult((previous) => value?.status === 'rejected' && value.reason === 'storage' && previous?.status === 'unknown' ? previous : value ?? previous ?? null); }); return () => { active = false; }; }, [id, source]);
  const botId = result && (result.status === 'confirmed' || result.status === 'unknown') ? result.receipt.input.botId : routeBotId;
  const base = botId ? `/owner/bots/${encodeURIComponent(botId)}/rewards` : '/wallet';
  useEffect(() => { backRef.current = () => { if (!checking) void navigate(location.state?.fromHistory ? `/wallet/history${location.state.historySearch ?? ''}` : received ? '/wallet' : base, {state: {transition: 'back', origin: location.state?.fromHistory ? location.state?.historyOrigin : location.state?.walletOrigin, walletOrigin: location.state?.walletOrigin}}); }; return () => { backRef.current = undefined; }; }, [backRef, base, checking, navigate, received, location.state]);
  if (result === undefined) return <div className={styles.page}><h1>Загружаем награду</h1></div>;
  if (!result || result.status === 'rejected' || result.status === 'blocked') return <div className={styles.page}><h1>Награда не найдена</h1><Button onClick={() => void navigate('/wallet', {state: {origin: location.state?.walletOrigin}})}>К балансу</Button></div>;
  const {receipt} = result;
  const recipient = receipt.input.recipientId === 'seraf' ? `${receipt.recipientLabel} · @seraf` : receipt.recipientLabel;
  if (result.status === 'unknown') return <div className={styles.page}><h1>Проверяем награду</h1><div className={styles.center}><span className={`${styles.symbol} ${styles.neutral}`}><Icon name="help-circle" size={28} /></span><h2>Ответ задерживается</h2><p>Не отправляй награду повторно, пока не проверен её результат.</p></div><Card className={styles.card ?? ''}><strong>Операция</strong><RewardPair label="Номер" value={receipt.number} /><RewardPair label="Получатель" value={recipient} /><RewardPair label="Сумма" value={formatBc(receipt.input.amountMinor)} /><RewardPair label="Источник" value={receipt.botLabel} /></Card>{error && <p role="alert" className={styles.error}>Не удалось проверить статус. Попробуй ещё раз.</p>}<Button busy={checking} onClick={() => { setChecking(true); setError(false); void source.checkReward(id).then((value) => { if (value.status === 'unknown' || value.status === 'rejected' && value.reason === 'storage') setError(true); else setResult(value); }).catch(() => setError(true)).finally(() => setChecking(false)); }}>Проверить статус</Button><Button variant="secondary" onClick={() => void navigate(`${base}/history`)}>К истории</Button></div>;
  return <div className={styles.page}><h1>{received ? 'Награда получена' : 'Награда выдана'}</h1><div className={styles.center}><span className={styles.symbol}><Icon name="check" size={28} /></span><h2>{received ? `+${formatBc(receipt.input.amountMinor)}` : `${formatBc(receipt.input.amountMinor)} доставлены`}</h2><p>{received ? `От ${receipt.botLabel} за ${receipt.input.reason}` : recipient}</p></div><Card className={styles.card ?? ''}><strong>Квитанция</strong><RewardPair label="Операция" value={receipt.number} /><RewardPair label="Отправитель" value={receipt.botLabel} /><RewardPair label="Получатель" value={recipient} /><RewardPair label={received ? 'Зачислено' : 'Награда'} value={formatBc(receipt.input.amountMinor)} /><RewardPair label="Комиссия" value={formatBc(0)} /><RewardPair label="Время" value={new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(receipt.createdAt)} />{received ? <RewardPair label="Остаток после" value={formatBc(receipt.recipientBalanceAfterMinor)} /> : <><RewardPair label="Кошелёк после" value={formatBc(receipt.walletAfterMinor)} /></>}</Card><Button onClick={() => void navigate(received ? '/wallet' : base, {state: {origin: location.state?.walletOrigin}})}> {received ? 'К балансу' : 'К наградам'} </Button></div>;
}

export function RewardWalletPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const reward = snapshot.reward.history.find((item) => item.status === 'confirmed' && item.recipientId === 'seraf');
  if (!reward) return <></>;
  const bot = snapshot.owner.bots.find((item) => item.botId === reward.botId);
  const time = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(reward.createdAt);
  const day = rewardDayKey(reward.createdAt) === rewardDayKey(snapshot.now) ? 'Сегодня' : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'}).format(reward.createdAt);
  return <div className={styles.page}><h1>Баланс</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Доступно</span><strong className={styles.amount}>{formatBc(snapshot.balance)}</strong><span className={styles.caption}>Заблокировано · {formatBc(snapshot.transfer?.blockedMinor ?? 0)}</span></Card><div className={styles.notice}><strong>Новая награда</strong><span>{bot?.name ?? 'Бот'} начислил тебе {formatBc(reward.amountMinor)} за {reward.reason}.</span></div><button className={styles.row} onClick={() => void navigate(`/operations/${encodeURIComponent(reward.id)}`, {state: {walletOrigin: location.state?.origin}})}><span className={styles.rowTitle}>Квитанция награды <Icon name="chevron-right" /></span><span className={styles.caption}>+{formatBc(reward.amountMinor)} · {day}, {time}</span></button><button className={styles.row} onClick={() => void navigate('/wallet/history', {state: {origin: 'wallet', walletOrigin: location.state?.origin}})}>История операций <span className={styles.caption}>Перевод и награда</span></button><Button onClick={() => void navigate('/transfers/new', {state: {next: true, walletOrigin: location.state?.origin}})}>Перевести BC</Button></div>;
}

export function ConnectedRewardResult({receipt, leave}: {
  receipt: WalletReceipt;
  leave: (path: string) => void;
}): ReactElement {
  const {quote, operationId} = receipt;
  const botId = quote.sender.id;
  const path = '/owner/bots/' + botId + '/rewards';
  return <>
    {receipt.status === 'confirmed' ? <>
      <div className={styles.center}>
        <span className={styles.symbol}><Icon name="check" size={28} /></span>
        <h1>Награда выдана</h1>
        <p>Операция №{operationId} · {new Date(receipt.createdAt).toLocaleString('ru-RU')}</p>
      </div>
      <Card className={styles.card ?? ''}>
        <RewardPair label="Отправитель" value={walletName(quote.sender)} />
        <RewardPair label="Получатель" value={walletName(quote.recipient)} />
        <RewardPair label="За что" value={quote.message} />
        <RewardPair label="Награда" value={bc(quote.amountMinor)} />
        <RewardPair label="Комиссия" value={bc(quote.feeMinor)} />
        <RewardPair label="Списано" value={bc(quote.totalMinor)} />
        <RewardPair label="Осталось у бота" value={bc(quote.afterMinor)} />
      </Card>
      <Button onClick={(): void => leave('/operations/' + operationId + '?botId=' + botId)}>Открыть чек</Button>
    </> : <>
      <h1>Награда не выдана</h1>
      <p role="alert">{receipt.code === 'quote_changed' ? 'Комиссия изменилась. Проверьте сумму ещё раз.' :
        receipt.code === 'reward_disabled' ? 'Выдача наград временно отключена.' :
        quote.shortfallMinor ? 'Не хватает ' + bc(quote.shortfallMinor) : 'Проверьте получателя и сумму.'}</p>
    </>}
    <Button variant="secondary" onClick={(): void => leave(path + '/history')}>История наград</Button>
    <Button variant="secondary" onClick={(): void => leave(path)}>К наградам</Button>
  </>;
}
