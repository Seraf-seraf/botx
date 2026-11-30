import {useEffect} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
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
  if (latest?.status === 'unknown') return <div className={styles.page}><h1>Награды {bot.name}</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Последний подтверждённый баланс</span><strong className={styles.amount}>{formatBc(budget.walletAvailableMinor)}</strong><span className={styles.caption}>Баланс и лимит обновляются</span></Card><div className={`${styles.notice} ${styles.warning}`}><strong>Проверяем награду</strong><p>Результат выдачи {formatBc(latest.amountMinor)} пользователю {latest.recipientLabel} ещё неизвестен.</p></div><button className={styles.row} onClick={() => void navigate(`${path}/rewards/history`)}><span>История наград<Icon name="chevron-right" /></span><span className={styles.caption}>{latest.number} · Результат уточняется</span></button><Button onClick={() => void navigate(`${path}/rewards/${encodeURIComponent(latest.id)}`)}>Проверить статус</Button></div>;
  if (history) return <div className={styles.page}><h1>История наград</h1><p className={styles.caption}>{bot.name}</p><Card className={styles.card ?? ''}><strong>Сегодня</strong><RewardPair label="Выдано" value={formatBc(budget.usedTodayMinor)} /><RewardPair label="Остаток лимита" value={formatBc(budget.remainingLimitMinor)} /></Card>{snapshot.reward.history.filter((item) => item.botId === botId).map((item) => <Card key={item.id} className={styles.card ?? ''}><strong>{item.recipientLabel} · {new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(item.createdAt)}</strong><RewardPair label="Награда" value={formatBc(item.amountMinor)} /><RewardPair label="Назначение" value={item.reason} /><RewardPair label="Результат" value="Выполнено" /></Card>)}</div>;
  return <div className={styles.page}><h1>Награды {bot.name}</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Доступно в кошельке</span><strong className={styles.amount}>{formatBc(budget.walletAvailableMinor)}</strong><span className={styles.caption}>Средства {bot.name}</span></Card><Card className={styles.card ?? ''}><strong>Лимит наград на сегодня</strong><RewardPair label="Всего разрешено" value={formatBc(budget.dailyLimitMinor)} /><RewardPair label="Уже выдано" value={formatBc(budget.usedTodayMinor)} /><RewardPair label="Можно выдать ещё" value={formatBc(budget.remainingLimitMinor)} /></Card>{latest && <button className={styles.row} type="button" onClick={() => void navigate(`${path}/rewards/${encodeURIComponent(latest.id)}`)}><span>{latest.recipientLabel} получил {formatBc(latest.amountMinor)}<Icon name="chevron-right" /></span><span className={styles.caption}>Последняя награда · {new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(latest.createdAt)}</span></button>}<button className={styles.row} type="button" onClick={() => void navigate(`${path}/rewards/history`)}><span>История наград<Icon name="chevron-right" /></span><span className={styles.caption}>Все выдачи {bot.name}</span></button>{!latest && <div className={styles.notice}><strong>Права владельца</strong><p>Тебе доступна выдача наград от имени {bot.name}.</p></div>}<div className={styles.actions}><Button onClick={() => void navigate(`${path}/rewards/new`)}>Выдать награду</Button></div></div>;
}
