import {useEffect, useState} from 'react';
import type {ChangeEvent, MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, Symbol} from '../../shared/data/contracts';
import type {AdminVote, AuditEvent, VotePage} from '../../shared/data/admin-contracts';
import type {ModerationKind, RatingAction} from '../../shared/data/rating-client';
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

const voteStatuses = {
  active: 'Учтён',
  blocked: 'Действует запрет',
  excluded: 'Исключён',
  deleted: 'Аккаунт удалён',
} as const;

interface VoteListProps {
  filters: URLSearchParams;
  page: VotePage | undefined;
  change: (params: URLSearchParams) => void;
  notice: ReactElement | null;
}

export function ConnectedVoteList({filters, page, change, notice}: VoteListProps): ReactElement {
  const update = (key: string, value: string): void => {
    const next = new URLSearchParams(filters);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'cursor') next.delete('cursor');
    change(next);
  };
  const filterStyle = {padding: 12, background: 'var(--botx-surface)', color: 'var(--botx-text)',
    border: '1px solid var(--botx-border)', borderRadius: 10, fontSize: 16, minWidth: 0};
  return <section className={styles.page} style={{overflowWrap: 'anywhere'}}>
    <h1>Голоса</h1>
    <div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 8}}>
      {([['marketId', 'ID рынка'], ['userId', 'ID игрока']] as const).map(([field, label]: readonly [string, string]): ReactElement =>
        <label key={field}>{label}
          <input style={filterStyle} inputMode="numeric" value={filters.get(field) ?? ''} placeholder="Все"
            onChange={(event: ChangeEvent<HTMLInputElement>): void => update(field, event.target.value.replace(/\D/g, ''))} />
        </label>)}
    </div>
    <label>Статус
      <select style={filterStyle} value={filters.get('status') ?? ''}
        onChange={(event: ChangeEvent<HTMLSelectElement>): void => update('status', event.target.value)}>
        <option value="">Все голоса</option>
        {Object.entries(voteStatuses).map(([key, label]: [string, string]): ReactElement =>
          <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    {notice}
    {page && (page.items.length ? page.items.map((vote: AdminVote): ReactElement =>
      <Link key={vote.id} className={styles.row} to={'/admin/votes/' + vote.id} state={{fromRating: true}}>
        <span>{vote.ticker} · {vote.value} из 5 <Icon name="chevron-right" /></span>
        <small>{vote.username ? '@' + vote.username : 'Игрок №' + vote.userId} · {voteStatuses[vote.status]}</small>
        <small>{voteTime(Date.parse(vote.updatedAt))} · Голос №{vote.id}</small>
      </Link>) : <p className={styles.empty}>Нет оценок для модерации.</p>)}
    {page?.nextCursor && <Button variant="secondary" onClick={(): void => update('cursor', page.nextCursor ?? '')}>
      Следующая страница
    </Button>}
    {filters.has('cursor') && <Button variant="secondary" onClick={(): void => update('cursor', '')}>В начало списка</Button>}
  </section>;
}

const decisions = {
  exclude_vote: {
    title: 'Исключить голос',
    summary: 'Игрок больше не сможет оценивать этого бота. Причину увидит игрок.',
  },
  revoke_restriction: {
    title: 'Снять запрет',
    summary: 'Игрок сможет оценить бота заново. Прежняя оценка останется исключённой.',
  },
  exclude_deleted: {
    title: 'Удалённый аккаунт',
    summary: 'Подтверждайте только проверенное удаление аккаунта в Telegram. Все голоса игрока на всех рынках будут исключены. Повторное голосование станет недоступно.',
  },
} as const;

interface VoteDetailsProps {
  vote: AdminVote;
  backRef: MutableRefObject<(() => void) | undefined>;
  submit: (action: RatingAction) => void;
}

export function ConnectedVoteDetails({vote, backRef, submit}: VoteDetailsProps): ReactElement {
  const [draft, setDraft] = useState<{kind: ModerationKind; vote: AdminVote}>();
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState(false);
  const start = (kind: ModerationKind): void => {
    setReason('');
    setDraft({kind, vote});
  };
  useEffect((): (() => void) => {
    if (draft) backRef.current = (): void => {if (confirm) setConfirm(false); else setDraft(undefined);};
    return (): void => {backRef.current = undefined;};
  }, [backRef, confirm, draft]);
  const changed = draft && (draft.kind === 'exclude_deleted'
    ? draft.vote.userRevision !== vote.userRevision : draft.vote.revision !== vote.revision);
  return <section className={styles.page} style={{overflowWrap: 'anywhere'}}>
    <h1>{draft ? decisions[draft.kind].title : 'Голос №' + vote.id}</h1>
    <Card className={styles.card ?? ''}>
      <strong>{vote.ticker} · Рынок №{vote.marketId}</strong>
      {vote.username && <strong>@{vote.username}</strong>}
      <div><span>Игрок</span><strong>№{vote.userId}</strong></div>
      <div><span>Telegram ID</span><strong>{vote.telegramId}</strong></div>
      <div><span>Оценка</span><strong>{vote.value} из 5</strong></div>
      <div><span>Время</span><strong>{voteTime(Date.parse(vote.updatedAt))}</strong></div>
      <div><span>Статус</span><strong>{voteStatuses[vote.status]}</strong></div>
      {vote.reason && <p>{vote.reason}</p>}
      <div><span>Действительных голосов</span><strong>{vote.n}</strong></div>
    </Card>
    {!draft ? <>
      {vote.status === 'active' && <Button onClick={(): void => start('exclude_vote')}>Исключить голос</Button>}
      {vote.status === 'blocked' && <Button onClick={(): void => start('revoke_restriction')}>Снять запрет</Button>}
      {vote.status !== 'deleted' && <Button variant="secondary" onClick={(): void => start('exclude_deleted')}>Удалённый аккаунт</Button>}
    </> : <>
      <p>{decisions[draft.kind].summary}</p>
      {changed ? <p role="alert">Данные изменились. Проверьте голос перед подтверждением.</p> : confirm ? <>
        <strong>Подтвердите действие</strong>
        <p>Причина · {reason.trim()}</p>
        <Button onClick={(): void => submit({...draft, reason: reason.trim()})}>Подтвердить</Button>
      </> : <>
        <label>Причина<textarea value={reason} onChange={(event: ChangeEvent<HTMLTextAreaElement>): void => setReason(event.target.value)} /></label>
        <Button disabled={!reason.trim()} onClick={(): void => setConfirm(true)}>Продолжить</Button>
      </>}
      <Button variant="secondary" onClick={(): void => {setConfirm(false); setDraft(undefined);}}>Отмена</Button>
    </>}
  </section>;
}
