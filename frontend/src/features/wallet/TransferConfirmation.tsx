import type {ReactElement} from 'react';
import type {Recipient, TransferInput, TransferQuote} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import styles from './TransferExecution.module.css';

export function formatTransferBc(amount: number): string {
  return `${new Intl.NumberFormat('ru-RU', {minimumFractionDigits: amount % 100 ? 2 : 0, maximumFractionDigits: 2}).format(amount / 100)} BC`;
}
export interface TransferDraft {readonly recipient: Recipient; readonly input: TransferInput; readonly quote: TransferQuote}
export function TransferConfirmation({draft, changed, onSubmit, onCancel}: {draft: TransferDraft; changed: boolean; onSubmit: () => void; onCancel: () => void}): ReactElement {
  const {recipient, input, quote} = draft;
  return <div className={styles.page}>
    <h1>Подтверди перевод</h1>
    <Card className={styles.card ?? ''}>
      <strong>{changed ? 'Новые условия' : `${recipient.label} · ${recipient.username}`}</strong>
      <div className={styles.pair}><span>Получатель</span><strong>{recipient.label}{recipient.kind === 'user' ? ` · ${recipient.username}` : ''}</strong></div>
      <div className={styles.pair}><span>Получит</span><strong>{formatTransferBc(input.amountMinor)}</strong></div>
      <div className={styles.pair}><span>Комиссия · {new Intl.NumberFormat('ru-RU').format(quote.feeBps / 100)}%</span><strong>{formatTransferBc(quote.feeMinor)}</strong></div>
      <div className={styles.pair}><span>Спишется</span><strong>{formatTransferBc(quote.debitMinor)}</strong></div>
      <div className={styles.pair}><span>Останется доступно</span><strong>{formatTransferBc(quote.balanceAfterMinor)}</strong></div>
    </Card>
    {!changed && input.message && <p className={styles.caption}>Сообщение: {input.message}</p>}
    <Button onClick={onSubmit}>Перевести {formatTransferBc(quote.debitMinor)}</Button>
    <Button variant="secondary" onClick={onCancel}>Отменить</Button>
  </div>;
}
