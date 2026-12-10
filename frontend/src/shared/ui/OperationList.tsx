import type {ReactElement} from 'react';
import type {Operation} from '../data/contracts';
import {USER_WALLET_ID} from '../data/wallet-operations';
import {Icon} from './Icon';
import {formatBc} from './market';
import styles from './OperationList.module.css';

const time = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'});
const shortDate = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short'});

function formatDate(timestamp: number, now?: number): string {
  const date = new Date(timestamp);
  const today = now === undefined ? new Date() : new Date(now);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const label = date.toDateString() === today.toDateString()
    ? 'Сегодня'
    : date.toDateString() === yesterday.toDateString() ? 'Вчера' : shortDate.format(date);
  return `${label}, ${time.format(date)}`;
}

export function OperationList({operations, now, initialGrantId, hideEmpty = false}: {operations: readonly Operation[]; now?: number; initialGrantId?: string; hideEmpty?: boolean}): ReactElement | null {
  const visible = operations.filter((operation) => !['transfer', 'reward', 'emission', 'adjustment'].includes(operation.kind) ||
    operation.sourceWalletId === USER_WALLET_ID || operation.destinationWalletId === USER_WALLET_ID);
  if (!visible.length) return hideEmpty ? null : <p className={styles.empty}>История пока пуста.</p>;
  return (
    <ul className={styles.list}>
      {visible.map((operation) => {
        const outflow = operation.kind === 'buy' || operation.kind === 'payment' || operation.sourceWalletId === USER_WALLET_ID;
        const labels = {transfer: 'Перевод', reward: 'Награда', emission: 'Эмиссия', adjustment: 'Корректировка'} as const;
        const label = operation.id === initialGrantId ? 'Стартовое начисление' : operation.kind === 'bonus' ? 'Ежедневный бонус'
          : operation.kind === 'payment' ? typeof operation.recipient === 'string' && operation.recipient ? `Оплата ${operation.recipient}` : 'Оплата услуги'
            : operation.kind === 'buy' ? `Покупка ${operation.symbol}`
              : operation.kind === 'sell' ? `Продажа ${operation.symbol}` : labels[operation.kind];
        const amount = outflow ? operation.debitMinor ?? operation.amount : operation.amount;
        return (
          <li className={styles.row} key={operation.id}>
            <span className={`${styles.icon} ${outflow ? styles.out : styles.in}`}>
              <Icon name={outflow ? 'arrow-up-right' : 'arrow-down-left'} />
            </span>
            <div className={styles.description}>
              <span>{label}</span>
              <time dateTime={new Date(operation.date).toISOString()}>{formatDate(operation.date, now)}</time>
            </div>
            <span className={outflow ? styles.minus : styles.plus}>
              {outflow ? '−' : '+'}{operation.kind === 'payment' ? formatBc(amount).replace(/,(\d) BC$/, ',$10 BC') : formatBc(amount)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
