import {localSettlementStart} from '../../shared/ui/local-time';
import type {ReactElement} from 'react';
import type {RewardBudget} from '../../shared/data/wallet-contracts';
import {Card} from '../../shared/ui/Card';
import {formatBc} from '../../shared/ui/market';
import styles from './AdminInitialBalancePage.module.css';

export function RewardActivity({budget}: {budget: RewardBudget}): ReactElement {
  return <Card className={styles.card ?? ''}>
    <strong>Награды</strong>
    <div className={styles.pair}>
      <span>Выдано с {localSettlementStart(budget.dayKey)}</span>
      <strong>{formatBc(budget.usedTodayMinor)}</strong>
    </div>
  </Card>;
}
