import type {PersonalReceipt} from '../../shared/data/contracts';
import {bc} from '../../shared/data/economy-client';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {Operation, Quote} from '../../shared/data/contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, pluralCount} from '../../shared/ui/market';
import styles from './TradeReceipt.module.css';

function money(amount: number): string { return formatBc(amount).replace(/,(\d) BC$/, ',$10 BC'); }

interface ReceiptProps {
  operation: Operation;
  quote: Quote;
  balance: number;
  held: number;
}

export function TradeReceipt({operation, quote, balance, held}: ReceiptProps): ReactElement {
  const buying = operation.kind === 'buy';
  const quantity = pluralCount(operation.quantity ?? 0, ['акция', 'акции', 'акций']);

  return (
    <section className={styles.receipt} aria-labelledby="trade-done">
      <div className={styles.icon}><Icon name="check" size={24} /></div>
      <h1 id="trade-done">{buying ? 'Куплено' : 'Продано'} {quantity}</h1>
      <p className={styles.caption}>{quote.name} / {quote.symbol}</p>
      <Card className={styles.summary ?? ''}>
        <dl>
          {operation.breakdown && <>
            <div><dt>Стоимость акций</dt><dd>{money(operation.breakdown.gross)}</dd></div>
            <div><dt>Комиссия ({operation.breakdown.feeBps / 100}%)</dt><dd>{money(operation.breakdown.fee)}</dd></div>
          </>}
          <div className={styles.total}><dt>{buying ? 'Списано' : 'Зачислено'}</dt><dd>{money(operation.amount)}</dd></div>
          <div><dt>Остаток BC</dt><dd>{money(balance)}</dd></div>
          <div><dt>Акций {quote.name}</dt><dd>{held} шт.</dd></div>
        </dl>
      </Card>
      <Link className={styles.cta} to={`/portfolio/after?id=${encodeURIComponent(operation.id)}`} replace>В портфель</Link>
    </section>
  );
}

export function ConnectedTradeReceipt({receipt: r}: {receipt: PersonalReceipt}): ReactElement {
  const buying = r.side === 'buy';
  return <section className={styles.receipt} style={{gridTemplateColumns: 'minmax(0, 1fr)'}}>
    <div className={styles.icon}><Icon name="check" size={24} /></div>
    <h1>{r.runId ? 'Выкуп акций' : buying ? 'Покупка исполнена' : 'Продажа исполнена'}</h1>
    {r.runId && <p className={styles.caption}>Срок продажи закончился. BOTX выкупил оставшиеся акции всех игроков по единой цене.</p>}
    <p>{r.ticker} · {r.quantity} шт.</p>
    <p className={styles.caption}>Чек №{r.id} · Операция №{r.operationId}<br />{new Date(r.executedAt).toLocaleString('ru-RU')}</p>
    <Card className={styles.summary ?? ''}>
      <dl>
        <div><dt>{r.priceBasis === 'average' ? 'Средняя цена' : 'Цена акции'}</dt><dd>{bc(r.priceMinor)}</dd></div>
        <div><dt>Стоимость акций</dt><dd>{bc(r.grossMinor)}</dd></div>
        <div><dt>Комиссия ({r.rate.replace('.', ',')}%)</dt><dd>{bc(r.feeMinor)}</dd></div>
        <div className={styles.total}><dt>{buying ? 'Списано' : 'Зачислено'}</dt><dd>{bc(r.netMinor)}</dd></div>
        <div><dt>Баланс после сделки</dt><dd>{bc(r.balanceMinor)}</dd></div>
        <div><dt>Остаток акций</dt><dd>{r.positionQuantity} шт.</dd></div>
        <div><dt>Себестоимость позиции</dt><dd>{bc(r.costMinor)}</dd></div>
        {!buying && <div><dt>Результат продажи</dt><dd>{bc(r.realizedMinor)}</dd></div>}
      </dl>
    </Card>
    <Link className={styles.cta} to="/portfolio" replace>В портфель</Link>
    <Link to="/trades" replace>История сделок</Link>
    <Link to={'/asset/' + r.marketId}>К рынку {r.ticker}</Link>
  </section>;
}
