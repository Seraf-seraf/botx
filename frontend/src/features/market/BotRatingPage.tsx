import {useState} from 'react';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {AppDataSource, OwnVote, PublishedMarket, Quote} from '../../shared/data/contracts';
import type {RatingAction} from '../../shared/data/rating-client';
import {RatingSummary} from './MarketMetricsPage';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {pluralCount} from '../../shared/ui/market';
import styles from './MarketDetails.module.css';

interface ConnectedRatingProps {
  quote: PublishedMarket;
  vote: OwnVote;
  viewedAt: number;
  submit: ((action: RatingAction) => void) | undefined;
}

export function ConnectedBotRating({quote, vote, viewedAt, submit}: ConnectedRatingProps): ReactElement {
  const [selected, setSelected] = useState(vote.value);
  const voteLabel = submit && vote.value ? 'Сохранённая оценка' : 'Ваша оценка';
  const save = (): void => {
    if (!submit || !selected || vote.blocked) return;
    submit({kind: 'set_vote', marketId: vote.marketId, value: selected, expectedRevision: vote.revision, previousValue: vote.value});
  };
  return <article className={styles.page} style={{overflowWrap: 'anywhere'}}>
    <h1>Оценка {quote.ticker}</h1>
    <span className={styles.caption}>@{quote.username}</span>
    <RatingSummary summary={quote.voteSummary} viewedAt={viewedAt} />
    {vote.blocked ? <>
      <strong>{vote.deleted ? 'Аккаунт удалён' : 'Голосование за этого бота запрещено'}</strong>
      <p className={styles.error} role="alert">{vote.reason}</p>
    </> : <>
      <strong>{voteLabel}{vote.value ? ' · ' + vote.value + ' из 5' : submit ? '' : ' · Пока нет'}</strong>
      {submit ? <>
        <div className={styles.stars} role="group" aria-label="Выберите оценку">
          {[1, 2, 3, 4, 5].map((value: number): ReactElement =>
            <button key={value} type="button" aria-pressed={selected === value} style={{minHeight: 44}}
              onClick={(): void => setSelected(value)}>{value}</button>)}
        </div>
        <Button disabled={!selected || selected === vote.value} onClick={save}>{vote.value ? 'Сохранить' : 'Оценить'}</Button>
        <small className={styles.caption}>Новая оценка заменит предыдущую. Покупать акции для голосования не нужно.</small>
      </> : <small className={styles.caption}>Чтобы изменить оценку, сначала проверьте результат предыдущего действия.</small>}
    </>}
  </article>;
}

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
