import {useState} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {AppDataSource, Quote} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {pluralCount} from '../../shared/ui/market';
import styles from './MarketDetails.module.css';

export function BotRatingPage({quote, source}: {quote: Quote; source: AppDataSource}): ReactElement {
  const votes = quote.votes;
  const [selected, setSelected] = useState<number | null>(votes?.ownVote ?? null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<'idle' | 'saved' | 'error'>('idle');
  async function save(): Promise<void> {
    if (selected === null || saving) return;
    setSaving(true);
    const response = await source.saveBotVote(quote.symbol, selected);
    setSaving(false);
    setResult(response.ok ? 'saved' : 'error');
  }
  if (result === 'saved' && votes && selected !== null) return <article className={styles.page}>
    <h1>Оценка сохранена</h1>
    <Card className={styles.card ?? ''}><strong>{quote.name} · {quote.symbol}</strong>
      <div className={styles.row}><span>Ваша оценка</span><strong>{selected} из 5</strong></div>
      <div className={styles.row}><span>Оценка игроков</span><strong>{votes.count < 3 ? '—' : (votes.scoreNumerator / votes.scoreDenominator).toFixed(2).replace('.', ',')}</strong></div>
      <div className={styles.row}><span>Обновление топа</span><strong>{new Date(votes.nextUpdateAt).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'})}</strong></div>
    </Card>
    <Link className={styles.primaryLink} to={`/asset/${quote.symbol}`}>К акции</Link>
    <Button variant="secondary" onClick={() => setResult('idle')}>Изменить оценку</Button>
  </article>;
  return <article className={`${styles.page} ${styles.ratingPage}`}>
    <h1>Оценка {quote.name}</h1>{result === 'error' && <p className={styles.error} role="alert">Не удалось сохранить оценку.</p>}<span className={styles.caption}>Оценка игроков</span>
    {votes?.status === 'ready' ? <><strong className={styles.price}>{votes.count < 3 ? '—' : (votes.scoreNumerator / votes.scoreDenominator).toFixed(2).replace('.', ',')}</strong><span className={styles.caption}>{pluralCount(votes.count, ['оценка', 'оценки', 'оценок'])}</span></> : <p role="status">Оценка временно недоступна</p>}
    <strong>Ваша оценка</strong><div className={styles.stars} role="group" aria-label="Выберите оценку">{[1, 2, 3, 4, 5].map((value) => <button key={value} type="button" aria-pressed={selected === value} onClick={() => {setSelected(value); setResult('idle');}}>{value}</button>)}</div>
    <Button disabled={selected === null} busy={saving} onClick={() => void save()}>{saving ? 'Сохраняем…' : result === 'error' ? 'Повторить' : votes?.ownVote ? 'Сохранить' : 'Оценить'}</Button>
    <Link className={styles.backLink} to={`/asset/${quote.symbol}/metrics`}>Назад</Link>
  </article>;
}
