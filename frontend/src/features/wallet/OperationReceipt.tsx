import type {ReactElement} from 'react';
import type {TransferReceipt} from '../../shared/data/wallet-contracts';
import {Card} from '../../shared/ui/Card';
import {formatTransferBc} from './TransferConfirmation';
import styles from './TransferExecution.module.css';

export function OperationReceipt({receipt, recipient}: {receipt: TransferReceipt; recipient: string}): ReactElement {
  return <Card className={styles.card ?? ''}><strong>Квитанция</strong>
    <div className={styles.pair}><span>Операция</span><strong>{receipt.number}</strong></div>
    {!receipt.newTerms && <><div className={styles.pair}><span>Отправитель</span><strong>Seraf · @seraf</strong></div>
    <div className={styles.pair}><span>Получатель</span><strong>{recipient}</strong></div></>}
    <div className={styles.pair}><span>Сумма</span><strong>{formatTransferBc(receipt.input.amountMinor)}</strong></div>
    <div className={styles.pair}><span>Комиссия</span><strong>{formatTransferBc(receipt.quote.feeMinor)}</strong></div>
    <div className={styles.pair}><span>Списано</span><strong>{formatTransferBc(receipt.debitMinor)}</strong></div>
    <div className={styles.pair}><span>Время</span><strong>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'}).format(receipt.createdAt)}</strong></div>
    <div className={styles.pair}><span>Остаток после</span><strong>{formatTransferBc(receipt.balanceAfterMinor)}</strong></div>
  </Card>;
}
