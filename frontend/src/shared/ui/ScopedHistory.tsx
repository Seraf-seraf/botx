import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {OperationHistoryResult} from '../data/contracts';
import {formatBc} from './market';
import styles from './ScopedHistory.module.css';

export function ScopedHistory({title, result, botId, back}: {title: string; result: OperationHistoryResult; botId?: string; back: string}): ReactElement {
  return <section className={styles.page}><h1>{title}</h1>
    {!result.ok ? <p role="alert">{result.reason === 'denied' ? 'Недостаточно прав' : result.reason === 'not-found' ? 'История не найдена' : 'История недоступна'}</p> : result.operations.length === 0 ? <p>Операций пока нет</p> : result.operations.map((operation) => {
      const outgoing = botId ? operation.sourceWalletId === botId : operation.kind === 'buy';
      const amount = outgoing ? operation.debitMinor ?? operation.amount : operation.amountMinor ?? operation.amount;
      const label = operation.kind === 'buy' ? 'Покупка' : operation.kind === 'sell' ? 'Продажа' : operation.kind === 'reward' ? 'Награда' : operation.kind === 'transfer' ? 'Перевод' : 'Операция';
      const content = <><span>{label} · {formatBc(amount)}</span><small>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(operation.date)}</small></>;
      return !botId && operation.symbol ? <Link className={styles.row} to={`/asset/${encodeURIComponent(operation.symbol)}/receipt?id=${encodeURIComponent(operation.id)}`} key={operation.id}>{content}</Link> : <div className={styles.row} key={operation.id}>{content}<small>{outgoing ? 'Отправлено' : 'Получено'}</small></div>;
    })}
    <Link className={styles.action} to={back}>Назад</Link>
  </section>;
}
