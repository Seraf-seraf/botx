import {useCallback, useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Navigate, useBlocker, useLocation, useMatch, useNavigate, useSearchParams} from 'react-router-dom';
import {ConnectedVoteDetails, ConnectedVoteList} from '../features/admin/AdminVotesPage';
import {ConnectedBotRating} from '../features/market/BotRatingPage';
import {MarketValue} from '../features/market/MarketMetricsPage';
import type {VotePage} from '../shared/data/admin-contracts';
import type {OwnVote, PublishedMarket} from '../shared/data/contracts';
import {ApiError} from '../shared/data/economy-client';
import {validMarketId} from '../shared/data/pricing-client';
import type {RatingAction, RatingReceipt} from '../shared/data/rating-client';
import type {ServerSource} from '../shared/data/server-source';
import {AppShell} from '../shared/ui/AppShell';
import {Button} from '../shared/ui/Button';
import {useMarketPath} from '../shared/ui/MarketNavigation';
import {Card} from '../shared/ui/Card';
import {useLiveData} from './ServerPricingRoutes';
import styles from '../pages/Pages.module.css';

interface Screen {
  source: ServerSource;
  submit: (action: RatingAction) => void;
}

function PlayerVote({source, submit, id}: {source: ServerSource; submit?: Screen['submit']; id: string}): ReactElement {
  const request = useCallback((signal: AbortSignal): Promise<[PublishedMarket, OwnVote]> =>
    Promise.all([source.pricing.market(id, signal), source.rating.own(id, signal)]), [source, id]);
  const {data, notice, viewedAt} = useLiveData(request);
  return <section className={styles.section}>
    {notice}
    {data && <ConnectedBotRating key={data[1].revision} quote={data[0]} vote={data[1]} viewedAt={viewedAt} submit={submit} />}
  </section>;
}

interface ModerationProps extends Screen {
  id: string | undefined;
  backRef: MutableRefObject<(() => void) | undefined>;
}

function Moderation({source, submit, id, backRef}: ModerationProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const {state} = useLocation();
  const request = useCallback((signal: AbortSignal): Promise<VotePage> =>
    source.rating.votes(id ? new URLSearchParams({voteId: id}) : params, signal), [id, source, params]);
  const {data, notice} = useLiveData(request);
  if (!id) return <ConnectedVoteList filters={params} page={data} notice={notice}
    change={(next: URLSearchParams): void => {void setParams(next, {replace: true, state});}} />;
  const vote = data?.items[0];
  return <section className={styles.section}>
    {notice}
    {vote ? <ConnectedVoteDetails vote={vote} submit={submit} backRef={backRef} /> : data && <p>Оценка не найдена.</p>}
  </section>;
}

const rejections: Record<string, string> = {
  stale: 'Данные изменились. Проверьте голос перед повтором.',
  blocked: 'Голосование за этого бота запрещено. Откройте оценку, чтобы узнать причину.',
  account_deleted: 'Аккаунт удалён. Голосование недоступно.',
  inactive: 'Действие больше недоступно. Проверьте актуальный статус.',
  not_found: 'Объект не найден.',
  invalid_value: 'Выберите оценку от 1 до 5.',
  reason_required: 'Укажите причину.',
  confirmation_required: 'Подтвердите действие.',
};

function errorMessage(error: unknown, pending: boolean): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return pending ? 'Недостаточно прав для проверки предыдущего действия.' :
      'Недостаточно прав. Проверьте доступ.';
    if (error.status === 429) return 'Слишком много запросов. Повторите через секунду.';
    if (!pending && error.status === 409) return 'Ключ уже использован для другого действия. Проверьте голос.';
  }
  return pending ? 'Результат пока неизвестен. Проверьте соединение и повторите проверку.' :
    'Не удалось отправить запрос. Проверьте данные.';
}

function Receipt({result}: {result: RatingReceipt}): ReactElement {
  if (result.status === 'rejected') return <>
    <h1>Изменение отклонено</h1>
    <p role="alert">{rejections[result.code ?? ''] ?? 'Проверьте голос и права доступа.'}</p>
  </>;
  const {vote, moderation, previousValue} = result;
  const titles = {
    set_vote: previousValue === undefined ? 'Оценка сохранена' : 'Оценка изменена',
    exclude_vote: 'Голос исключён',
    revoke_restriction: 'Запрет снят',
    exclude_deleted: 'Голоса аккаунта исключены',
  };
  return <>
    <h1>{titles[result.kind]}</h1>
    <Card className={styles.section ?? ''}>
      {vote && <>
        <MarketValue label="Рынок" value={'№' + vote.marketId} />
        {previousValue !== undefined && <MarketValue label="Было" value={previousValue + ' из 5'} />}
        <MarketValue label={previousValue === undefined ? 'Ваша оценка' : 'Стало'} value={vote.value + ' из 5'} />
      </>}
      {moderation && <>
        <MarketValue label="Игрок" value={'№' + moderation.userId} />
        {moderation.marketId && <MarketValue label="Рынок" value={'№' + moderation.marketId} />}
        {moderation.n !== undefined ? <MarketValue label="Действительных голосов" value={moderation.n} /> :
          <MarketValue label="Исключено голосов" value={moderation.excluded} />}
      </>}
      {result.kind === 'revoke_restriction' && <span>Игрок может проголосовать заново. Прежняя оценка не восстановлена.</span>}
      <span className={styles.caption}>Топ обновляется каждые 15 минут.</span>
    </Card>
  </>;
}

export function isRatingRoute(path: string): boolean {
  return /^\/asset\/[^/]+\/vote$/.test(path) || path === '/rating/recovery' || path === '/admin/votes' || path.startsWith('/admin/votes/');
}

interface Submission {
  requestId: string;
  action: RatingAction;
}

export function ServerRatingRoutes({source, admin}: {source: ServerSource; admin: boolean}): ReactElement {
  const navigate = useNavigate();
  const marketPath = useMarketPath();
  const {state, pathname} = useLocation();
  const player = useMatch('/asset/:id/vote');
  const detail = useMatch('/admin/votes/:id');
  const internal = pathname.startsWith('/admin/');
  const denied = internal && !admin;
  const recovery = pathname === '/rating/recovery';
  const backRef = useRef<() => void>(undefined);
  const started = useRef(false);
  const [progress, setProgress] = useState(source.rating.unresolved ? 'Проверяем результат…' : '');
  const busy = progress !== '';
  const [error, setError] = useState('');
  const [retry, setRetry] = useState<Submission>();
  const [result, setResult] = useState<RatingReceipt>();
  useBlocker(busy && !denied);
  const execute = useCallback(async (submission?: Submission): Promise<void> => {
    setProgress(submission ? 'Сохраняем изменение…' : 'Проверяем результат…');
    setError('');
    setRetry(undefined);
    try {
      const outcome = submission ? await source.rating.submit(submission.action, submission.requestId) : await source.rating.recover();
      setResult(outcome);
    } catch (failure: unknown) {
      setError(errorMessage(failure, source.rating.unresolved));
      if (failure instanceof ApiError && failure.status === 429 && !source.rating.unresolved) setRetry(submission);
    } finally {
      setProgress('');
    }
  }, [source]);
  useEffect((): void => {
    if (denied || started.current || !source.rating.unresolved) return;
    started.current = true;
    void execute();
  }, [source, denied, execute]);

  if (denied) return <Navigate replace to="/balance" />;
  if (internal && !detail && pathname !== '/admin/votes') return <Navigate replace to="/admin/votes" />;
  if (detail && !validMarketId(detail.params.id)) return <Navigate replace to="/admin/votes" />;
  if (player && !validMarketId(player.params.id)) return <Navigate replace to={marketPath} />;
  const submit = (action: RatingAction): void => {
    if (!busy) void execute({action, requestId: crypto.randomUUID()});
  };
  const back = (): void => {
    if (backRef.current) backRef.current();
    else if (state?.fromRating) void navigate(-1);
    else if (player) void navigate('/asset/' + player.params.id, {replace: true});
    else if (detail) void navigate('/admin/votes', {replace: true});
    else void navigate(internal ? '/admin' : '/balance', {replace: true});
  };
  const check = (): void => {
    if (result?.vote && result.vote.marketId !== player?.params.id) {
      void navigate('/asset/' + result.vote.marketId + '/vote', {replace: true});
    } else if (recovery) void navigate(result?.moderation && admin ? '/admin/votes' : marketPath, {replace: true});
    else {
      setError('');
      setResult(undefined);
      setRetry(undefined);
    }
  };
  return <AppShell onBack={back} backDisabled={busy}>
    {busy ? <p role="status">{progress}</p> :
      result || error ? <section className={styles.page} style={{overflowWrap: 'anywhere'}}>
        {result ? <Receipt result={result} /> : <p role="alert">{error}</p>}
        {source.rating.unresolved ? <>
          {player && <PlayerVote source={source} id={player.params.id ?? ''} />}
          <Button onClick={(): void => {void execute();}}>Проверить результат</Button>
        </> :
          retry ? <Button onClick={(): void => {void execute(retry);}}>Повторить</Button> :
            <Button onClick={check}>{result?.vote ? 'Изменить оценку' : recovery ? 'Продолжить' : 'Проверить голос'}</Button>}
        <Button variant="secondary" onClick={back}>
          {detail ? 'К голосам' : state?.fromMetrics ? 'К показателям' : player ? 'К акции' : 'Вернуться'}
        </Button>
      </section> :
        player ? <PlayerVote source={source} id={player.params.id ?? ''} submit={submit} /> :
        internal ? <Moderation source={source} submit={submit} id={detail?.params.id} backRef={backRef} /> :
        <Navigate replace to="/balance" />}
  </AppShell>;
}
