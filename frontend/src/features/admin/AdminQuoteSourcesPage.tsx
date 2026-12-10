import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import type {AppDataSource} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import styles from './AdminMarketDetails.module.css';

const dateTime = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
const time = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'});
const change = (basisPoints: number | null): string => basisPoints === null ? '—' : `${basisPoints > 0 ? '+' : basisPoints < 0 ? '−' : ''}${(Math.abs(basisPoints) / 100).toFixed(2).replace('.', ',')}%`;

function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

export function AdminQuoteSourcesPage({source}: {source: AppDataSource}): ReactElement {
  const navigate = useNavigate();
  const result = source.getExternalQuoteSnapshot();
  if (!result.ok) return <section className={styles.page}><h1>Криптокотировки</h1><p role="alert">Недостаточно прав.</p><Button onClick={() => void navigate('/admin')}>К администрированию</Button></section>;
  const quote = result.snapshot;
  return <section className={styles.page}><h1>Криптокотировки</h1>
    {quote.status !== 'fresh' && <p className={styles.notice} role="status">{quote.status === 'stale' ? 'Не удалось обновить данные.' : 'Данные Bybit пока недоступны.'}</p>}
    <Card className={styles.card ?? ''}><strong>Bybit</strong>
      {quote.status === 'fresh' && <Pair label="Состояние" value="Доступен" />}
      <Pair label={quote.status === 'fresh' ? 'Обновлено' : 'Последнее обновление'} value={quote.lastSuccessAt === null ? '—' : dateTime.format(quote.lastSuccessAt)} />
      {quote.status === 'stale' && quote.lastAttemptAt !== null && <Pair label="Попытка обновления" value={time.format(quote.lastAttemptAt)} />}
      <Pair label={quote.status === 'fresh' ? 'Следующее обновление' : 'Следующая попытка'} value={time.format(quote.nextAttemptAt)} />
    </Card>
    <Card className={styles.card ?? ''}><strong>{quote.status === 'stale' ? 'Последние данные' : 'За 24 часа'}</strong>
      <Pair label="BTC / USDT" value={change(quote.btcChangeBps)} /><Pair label="GRAM / USDT" value={change(quote.gramChangeBps)} />
      <Pair label="Модификатор K" value={quote.modifier.toFixed(4).replace('.', ',')} />
    </Card>
    <Button variant="secondary" onClick={() => void navigate('/admin/settings')}>К настройкам</Button>
  </section>;
}
