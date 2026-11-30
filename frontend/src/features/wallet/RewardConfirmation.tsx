import type {ReactElement} from 'react';
import type {Recipient, RewardBudget} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {formatBc} from '../../shared/ui/market';
import {Icon} from '../../shared/ui/Icon';
import {RewardPair} from './BotRewardsPage';
import styles from './RewardExecution.module.css';

export function RewardConfirmation({bot, recipient, amountMinor, reason, budget, pending, operationNumber, error, onConfirm, onCancel}: {bot: string; recipient: Recipient; amountMinor: number; reason: string; budget: RewardBudget; pending: boolean; operationNumber: string | undefined; error: string; onConfirm: () => void; onCancel: () => void}): ReactElement {
  return <div className={`${styles.page} ${styles.forward}`}><h1>{pending ? operationNumber ? 'Выдаём награду' : 'Подготавливаем награду' : 'Подтверди награду'}</h1>{pending ? <><div className={styles.center}><span className={`${styles.symbol} ${styles.processing}`}><Icon name="history" size={28} /></span><h2>Отправляем {formatBc(amountMinor)}</h2><p>{recipient.label} · {recipient.username}</p></div><Card className={styles.card ?? ''}><strong>Операция</strong>{operationNumber && <RewardPair label="Номер" value={operationNumber} />}<RewardPair label="Источник" value={`Кошелёк ${bot}`} /></Card></> : <><Card className={styles.card ?? ''}><strong>{reason}</strong><RewardPair label="Отправитель" value={bot} /><RewardPair label="Получатель" value={`${recipient.label} · ${recipient.username}`} /><RewardPair label="Награда" value={formatBc(amountMinor)} /><RewardPair label="Комиссия" value={formatBc(0)} /><RewardPair label="Спишется" value={formatBc(amountMinor)} /><RewardPair label="Кошелёк после" value={formatBc(budget.walletAvailableMinor - amountMinor)} /><RewardPair label="Лимит после" value={formatBc(budget.remainingLimitMinor - amountMinor)} /></Card><p className={styles.caption}>Награда будет списана из кошелька {bot}.</p></>}{error && <p role="alert" className={styles.error}>{error}</p>}<Button busy={pending} onClick={onConfirm}>{pending ? 'Отправляем…' : `Выдать ${formatBc(amountMinor)}`}</Button>{!pending && <Button variant="secondary" onClick={onCancel}>Отменить</Button>}</div>;
}
