import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import {historySince, PriceChart} from '../../features/market/PriceChart';
import type {Quote} from '../data/contracts';
import {Icon} from './Icon';
import {changePercent, formatBc, signedPercent} from './market';
import styles from './QuoteRow.module.css';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const tradingLabels = {
  active: '',
  paused: 'Торги приостановлены',
  'sell-only': 'Только продажа',
  delisted: 'Торги завершены',
};

export function AssetIcon({quote}: {quote: Quote}): ReactElement {
  return (
    <span className={`${styles.assetIcon} ${quote.symbol === 'QST' ? styles.questIcon : ''}`}>
      <Icon name={quote.icon} />
    </span>
  );
}

interface QuoteRowProps {
  quote: Quote;
  from: '/' | '/portfolio';
  amount?: number;
  subtitle?: string;
  spark?: boolean;
  detail?: string;
  detailCaption?: string;
}

export function QuoteRow({
  quote, from, amount = quote.price, subtitle = quote.symbol, spark = false, detail, detailCaption,
}: QuoteRowProps): ReactElement {
  const status = tradingLabels[quote.tradingStatus];
  const change = changePercent(quote.price, quote.priorPrice);
  const tone = change > 0 ? 'positive' : change < 0 ? 'negative' : 'neutral';
  return (
    <li className={styles.row}>
      <Link to={`/asset/${quote.symbol}`} state={{from}} className={`${styles.link} ${detail === undefined ? '' : styles.detailLink}`}>
        <div className={styles.asset}>
          <AssetIcon quote={quote} />
          <div className={styles.identity}>
            <span className={styles.name}>{quote.name}</span>
            <span className={styles.caption}>{subtitle}</span>
          </div>
        </div>
        {spark && <PriceChart variant="spark" tone={tone} points={historySince(quote.history, WEEK_MS)} />}
        <div className={styles.value}>
          <span className={styles.amount}>{detail ?? formatBc(amount)}</span>
          <span className={detail === undefined ? styles[tone] : styles.caption}>{detailCaption ?? signedPercent(change)}</span>
        </div>
        {status && <span className={styles.status}>{status}</span>}
      </Link>
    </li>
  );
}
