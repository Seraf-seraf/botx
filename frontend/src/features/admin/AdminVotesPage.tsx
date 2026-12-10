import {useEffect, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, Symbol} from '../../shared/data/contracts';
import type {AuditEvent} from '../../shared/data/admin-contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {SearchField} from '../../shared/ui/SearchField';
import styles from './AdminMarketActions.module.css';

function voteTime(time: number | undefined): string {
  return time === undefined ? '—' : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(time);
}

function rating(votes: AppSnapshot['quotes'][number]['votes']): string {
  return votes && votes.count >= 3 && votes.scoreDenominator > 0 ? (votes.scoreNumerator / votes.scoreDenominator).toFixed(2).replace('.', ',') : '—';
}

export function AdminVotesPage({source, snapshot, backRef, onPendingChange}: {source: AppDataSource; snapshot: AppSnapshot; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}): ReactElement {
  const {symbol, voteId} = useParams();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [reason, setReason] = useState('');
  const [step, setStep] = useState<'detail' | 'reason' | 'confirm' | 'pending' | 'result'>('detail');
  const [error, setError] = useState('');
  const [event, setEvent] = useState<AuditEvent>();
  useEffect(() => {
    backRef.current = () => { if (step === 'confirm') setStep('reason'); else if (step === 'reason') setStep('detail'); else if (step !== 'pending') void navigate(voteId ? `/admin/votes/${encodeURIComponent(symbol ?? '')}` : symbol ? '/admin/votes' : '/admin'); };
    return () => { backRef.current = undefined; };
  });
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1></section>;
  if (!symbol) {
    const markets = snapshot.quotes.filter((quote) => (quote.votes?.count ?? 0) > 0 && `${quote.name} ${quote.symbol}`.toLocaleLowerCase('ru-RU').includes(query.toLocaleLowerCase('ru-RU').trim())).sort((a, b) => (a.votes?.rank ?? Number.MAX_SAFE_INTEGER) - (b.votes?.rank ?? Number.MAX_SAFE_INTEGER));
    return <section className={styles.page}><h1>Голоса</h1><SearchField value={query} onChange={setQuery} />{markets.length ? markets.map((quote) => <Link className={styles.row} to={`/admin/votes/${encodeURIComponent(quote.symbol)}`} key={quote.symbol}><span>{quote.name} · {quote.symbol}<Icon name="chevron-right" /></span><small>{rating(quote.votes)} · {quote.votes?.count ?? 0} оценок</small></Link>) : <p className={styles.empty}>Нет оценок для модерации.</p>}<Link className={styles.action} to="/admin">Назад</Link></section>;
  }
  const quote = snapshot.quotes.find((item) => item.symbol === symbol);
  const result = source.getAdminVotes(symbol as Symbol);
  if (!quote || !result.ok) return <section className={styles.page}><h1>Голоса недоступны</h1><Link to="/admin/votes">К рынкам</Link></section>;
  if (!voteId) return <section className={styles.page}><h1>{quote.name} · {symbol}</h1><Card className={styles.card ?? ''}><strong>Рейтинг</strong><div><span>Оценка</span><strong>{rating(quote.votes)}</strong></div><div><span>Голосов</span><strong>{quote.votes?.count ?? 0}</strong></div><div><span>Обновлено</span><strong>{quote.votes ? new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'}).format(quote.votes.updatedAt) : '—'}</strong></div></Card>{result.votes.length ? result.votes.map((vote) => <Link className={styles.row} to={`/admin/votes/${encodeURIComponent(symbol)}/${encodeURIComponent(vote.id)}`} key={vote.id}><span>{vote.name}<Icon name="chevron-right" /></span><small>{vote.value} · {voteTime(vote.time)}{vote.status === 'excluded' ? ' · Исключён' : ''}</small></Link>) : <p>{quote.votes?.count ? 'Список оценок недоступен' : 'Оценок пока нет'}</p>}<Link className={styles.action} to="/admin/votes">Назад</Link></section>;
  const vote = result.votes.find((item) => item.id === voteId);
  if (!vote) return <section className={styles.page}><h1>Оценка не найдена</h1><Link to={`/admin/votes/${encodeURIComponent(symbol)}`}>К голосам</Link></section>;
  const submit = async (): Promise<void> => {
    setStep('pending'); onPendingChange(true);
    const answer = await source.excludeVote({symbol: quote.symbol, voteId: vote.id, reason: reason.trim(), expectedRevision: vote.revision, requestId: crypto.randomUUID()});
    onPendingChange(false);
    if (!answer.ok) setError(answer.reason === 'denied' ? 'Недостаточно прав. Проверьте права доступа.' : answer.reason === 'invalid' ? 'Эту оценку нельзя исключить. Проверьте статус оценки перед повтором.' : 'Проверьте статус оценки перед повтором.');
    else { setEvent(answer.event); setError(''); }
    setStep('result');
  };
  return <section className={styles.page}>
    {step === 'detail' && <><h1>Оценка</h1><Card className={styles.card ?? ''}><strong>{quote.name} · {symbol}</strong><div><span>Пользователь</span><strong>{vote.name}</strong></div><div><span>Оценка</span><strong>{vote.value} из 5</strong></div><div><span>Время</span><strong>{voteTime(vote.time)}</strong></div><div><span>Статус аккаунта</span><strong>{vote.account === 'deleted' ? 'Удалён' : vote.account === 'bot' ? 'Бот' : 'Активен'}</strong></div>{vote.status === 'excluded' && <div><span>Оценка</span><strong>Исключена</strong></div>}</Card>{vote.account !== 'active' && vote.status === 'active' && <Button onClick={() => setStep('reason')}>Исключить голос</Button>}<Button variant="secondary" onClick={() => void navigate(`/admin/votes/${encodeURIComponent(symbol)}`)}>Назад</Button></>}
    {step === 'reason' && <><h1>Исключить голос?</h1><Card className={styles.card ?? ''}><strong>{quote.name} · {symbol}</strong><div><span>Оценка</span><strong>{vote.value} из 5</strong></div><div><span>Пользователь</span><strong>{vote.name}</strong></div></Card><label>Причина<textarea value={reason} onChange={(event) => { setReason(event.target.value); setError(''); }} /></label>{error && <p role="alert">{error}</p>}<div className={styles.buttons}><Button onClick={() => reason.trim() ? setStep('confirm') : setError('Укажите причину')}>Исключить</Button><Button variant="secondary" onClick={() => setStep('detail')}>Отмена</Button></div></>}
    {step === 'confirm' && <><h1>Подтвердите исключение</h1><Card className={styles.card ?? ''}><strong>{vote.name}</strong><div><span>Оценка</span><strong>{vote.value} из 5</strong></div><div><span>Причина</span><strong>{reason}</strong></div></Card><Button onClick={() => { void submit(); }}>Исключить голос</Button><Button variant="secondary" onClick={() => setStep('reason')}>Назад</Button></>}
    {step === 'pending' && <><h1>Сохраняем изменение</h1><p role="status">Пожалуйста, подождите</p></>}
    {step === 'result' && <><h1>{error ? 'Не удалось исключить голос' : 'Голос исключён'}</h1>{error ? <><p role="alert" className={styles.error}>{error}</p><Button onClick={() => { setError(''); setStep('detail'); }}>Проверить голос</Button><Button variant="secondary" onClick={() => void navigate(`/admin/votes/${encodeURIComponent(symbol)}`)}>К голосам</Button></> : <>{event && <Card className={styles.card ?? ''}><strong>{quote.name} · {symbol}</strong><div><span>Действительных голосов</span><strong>{Math.max(0, (quote.votes?.count ?? 0) - snapshot.admin.auditEvents.filter((item) => item.action === 'vote-exclude' && item.subject === symbol && typeof item.after.applyAt === 'number' && item.after.applyAt > event.time).length)}</strong></div><div><span>Пересчёт рейтинга</span><strong>{typeof event.after.applyAt === 'number' ? new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'}).format(event.after.applyAt) : '—'}</strong></div></Card>}<Button onClick={() => void navigate(`/admin/votes/${encodeURIComponent(symbol)}`)}>К голосам</Button></>}</>}
  </section>;
}
