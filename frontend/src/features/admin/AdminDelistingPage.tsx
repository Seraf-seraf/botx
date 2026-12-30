import {Pagination} from '../../shared/ui/Pagination';
import type {Delisting, MarketAction, Payout} from '../../shared/data/admin-contracts';
import {bc} from '../../shared/data/economy-client';
import {useEffect, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import type {DelistCommand, DelistResult} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot, Symbol} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import styles from './AdminMarketActions.module.css';

export function AdminDelistingPage({source, snapshot, backRef, onPendingChange}: {source: AppDataSource; snapshot: AppSnapshot; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}): ReactElement {
  const {symbol = ''} = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const market = snapshot.admin.markets.find((item) => item.symbol === symbol);
  const metrics = source.getAdminMarketMetrics(symbol as Symbol);
  const pendingRequest = source.getPendingDelist(symbol as Symbol);
  const [reason, setReason] = useState('');
  const intent = params.get('intent') === 'resume' ? 'resume' : 'finalize';
  const [step, setStep] = useState<'edit' | 'confirm' | 'pending' | 'unknown' | 'result'>(pendingRequest ? 'unknown' : 'edit');
  const [pendingId, setPendingId] = useState(pendingRequest);
  const [result, setResult] = useState<DelistResult>();
  const [command, setCommand] = useState<DelistCommand>();
  const [error, setError] = useState('');
  useEffect(() => {
    backRef.current = () => {
      if (step === 'confirm') setStep('edit');
      else if (step !== 'pending') {
        const target = market && metrics.ok && market.status !== 'delisted' ? `/admin/markets/${encodeURIComponent(symbol)}` : '/admin/markets';
        void navigate(target, {state: {transition: 'back'}});
      }
    };
    return () => { backRef.current = undefined; };
  });
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1></section>;
  if (!market || !metrics.ok) return <section className={styles.page}><h1>Рынок недоступен</h1><Link to="/admin/markets">К рынкам</Link></section>;
  const pendingEvent = pendingId ? snapshot.admin.auditEvents.find((item) => item.requestId === pendingId && item.subject === symbol) : undefined;
  const pendingAction = command?.action ?? (pendingEvent?.action === 'market-delist-start' ? 'start' : pendingEvent?.action === 'market-delist-finalize' ? 'finalize' : pendingEvent?.action === 'market-delist-resume' ? 'resume' : undefined);
  const action = pendingAction ?? (market.status === 'active' ? 'start' : intent);
  const available = market.status === 'active' || market.status === 'sell-only' && (intent === 'resume' || metrics.metrics.heldShares === 0);
  const actionLabel = action === 'start' ? 'Оставить только продажи' : action === 'resume' ? 'Возобновить торги' : 'Исключить из листинга';
  if (intent === 'finalize' && (step === 'edit' && market.status === 'sell-only' && metrics.metrics.heldShares > 0 || step === 'result' && result?.status === 'rejected' && result.reason === 'holders')) return <section className={styles.page}><h1>Делистинг недоступен</h1><p className={styles.error}>У держателей остались акции.</p><Card className={styles.card ?? ''}><strong>{metrics.metrics.name} · {symbol}</strong><div><span>Остаток</span><strong>{metrics.metrics.heldShares.toLocaleString('ru-RU')} {symbol}</strong></div><div><span>Держатели</span><strong>{metrics.metrics.holders.toLocaleString('ru-RU')}</strong></div><div><span>Торги</span><strong>Только продажи</strong></div></Card><Link className={`${styles.action} ${styles.primaryAction}`} to={`/admin/markets/${encodeURIComponent(symbol)}`}>К рынку</Link></section>;
  const submit = async (): Promise<void> => {
    if (!reason.trim()) { setError('Укажите причину'); return; }
    const next: DelistCommand = command ?? {symbol: market.symbol, action, reason: reason.trim(), expectedRevision: market.revision, requestId: crypto.randomUUID()};
    setCommand(next); setStep('pending'); onPendingChange(true);
    await new Promise<void>((resolve) => { window.setTimeout(resolve, 0); });
    const answer = await source.delistMarket(next);
    onPendingChange(false);
    setResult(answer); if (answer.status === 'unknown') { setPendingId(next.requestId); setStep('unknown'); } else setStep('result');
  };
  const check = async (): Promise<void> => { if (pendingId) { setStep('pending'); onPendingChange(true); setResult(await source.checkDelist(pendingId)); onPendingChange(false); setStep('result'); } };
  const unknownView = pendingAction === 'finalize' ? <><h1>Проверяем делистинг</h1><p>Результат операции ещё не известен.</p><Card className={styles.card ?? ''}><strong>Рынок</strong><div><span>Бот</span><strong>{metrics.metrics.name} · {symbol}</strong></div><div><span>У держателей</span><strong>{metrics.metrics.heldShares.toLocaleString('ru-RU')} {symbol}</strong></div></Card><div className={styles.buttons}><Button onClick={() => { void check(); }}>Проверить статус</Button><Button variant="secondary" onClick={() => void navigate('/admin/markets')}>К рынкам</Button></div></> : <><h1>Проверяем результат</h1><p>Проверьте статус перед повтором.</p><Button onClick={() => { void check(); }}>Проверить статус</Button></>;
  return <section className={styles.page}>
    {step === 'edit' && <><h1>{action === 'finalize' && available ? 'Исключить бота?' : 'Делистинг'}</h1><Card className={styles.card ?? ''}><strong>{metrics.metrics.name} · {symbol}</strong>{action === 'finalize' && available ? <div><span>Тикер</span><strong>{symbol}</strong></div> : <div><span>Держатели</span><strong>{metrics.metrics.holders.toLocaleString('ru-RU')}</strong></div>}<div><span>У держателей</span><strong>{metrics.metrics.heldShares.toLocaleString('ru-RU')} {symbol}</strong></div>{action === 'finalize' && available ? <div><span>Новые покупки</span><strong>Недоступны</strong></div> : <div><span>Торги</span><strong>{market.status === 'active' ? 'Открыты' : market.status === 'sell-only' ? 'Только продажи' : market.status === 'delisted' ? 'Завершены' : 'Приостановлены'}</strong></div>}</Card>
      {market.status === 'active' && <p>Новые покупки будут недоступны. Держатели смогут продать акции.</p>}{market.status === 'sell-only' && metrics.metrics.heldShares > 0 && intent === 'finalize' && <p>Завершить делистинг можно после продажи всех акций держателями.</p>}
      {action === 'finalize' && available && <p>История операций сохранится.</p>}
      {available && <><label>Причина<textarea value={reason} onChange={(event) => { setReason(event.target.value); setError(''); }} /></label>{error && <p role="alert">{error}</p>}<div className={styles.buttons}><Button onClick={() => reason.trim() ? setStep('confirm') : setError('Укажите причину')}>{actionLabel}</Button><Link className={styles.action} to={`/admin/markets/${encodeURIComponent(symbol)}`}>Отмена</Link></div></>}
      {!available && <Link className={styles.action} to={`/admin/markets/${encodeURIComponent(symbol)}`}>К рынку</Link>}</>}
    {step === 'confirm' && <><h1>{action === 'start' ? 'Ограничить торги?' : 'Подтвердите действие'}</h1><Card className={styles.card ?? ''}><strong>{metrics.metrics.name} · {symbol}</strong>{action === 'start' ? <><div><span>Покупка</span><strong>Недоступна</strong></div><div><span>Продажа</span><strong>Доступна</strong></div><div><span>У держателей</span><strong>{metrics.metrics.heldShares.toLocaleString('ru-RU')} {symbol}</strong></div></> : <div><span>Действие</span><strong>{actionLabel}</strong></div>}</Card><div className={styles.buttons}><Button onClick={() => { void submit(); }}>Подтвердить</Button><Button variant="secondary" onClick={() => setStep('edit')}>Отмена</Button></div><Card className={styles.card ?? ''}><div><span>Причина</span><strong>{reason}</strong></div></Card></>}
    {step === 'pending' && (action === 'finalize' ? <><h1>Исключаем бота</h1><Card className={styles.card ?? ''}><strong>Рынок</strong><div><span>Бот</span><strong>{metrics.metrics.name} · {symbol}</strong></div><div><span>У держателей</span><strong>{metrics.metrics.heldShares.toLocaleString('ru-RU')} {symbol}</strong></div></Card><Button busy>Исключаем…</Button></> : <><h1>Сохраняем изменение</h1><p role="status">Пожалуйста, подождите</p></>)}
    {step === 'unknown' && unknownView}
    {step === 'result' && result && (result.status === 'unknown' ? unknownView : <><h1>{result.status === 'confirmed' ? result.market.status === 'delisted' ? 'Бот исключён' : 'Изменение сохранено' : action === 'finalize' ? 'Не удалось исключить бота' : 'Не удалось сохранить'}</h1>{result.status === 'rejected' ? <><p role="alert" className={styles.error}>{result.reason === 'holders' ? 'У держателей ещё остались акции' : result.reason === 'denied' ? 'Недостаточно прав. Проверьте права доступа.' : result.reason === 'conflict' ? 'Состояние рынка изменилось. Проверьте состояние рынка и повторите.' : 'Проверьте состояние рынка и повторите.'}</p>{action === 'finalize' ? <><Link className={`${styles.action} ${styles.primaryAction}`} to={`/admin/markets/${encodeURIComponent(symbol)}`}>К рынку</Link><Link className={styles.action} to="/admin/markets">К рынкам</Link></> : <Button onClick={() => { setCommand(undefined); setStep('edit'); }}>Назад</Button>}</> : result.market.status === 'delisted' ? <><Card className={styles.card ?? ''}><strong>{metrics.metrics.name} · {symbol}</strong><div><span>Статус</span><strong>Исключён</strong></div><div><span>Время</span><strong>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(result.event.time)}</strong></div><div><span>Держатели</span><strong>0</strong></div></Card><Button onClick={() => void navigate('/admin/markets')}>К рынкам</Button><Link className={styles.action} to={`/admin/markets/${encodeURIComponent(symbol)}/history`}>История операций</Link></> : <><p>{result.market.status === 'sell-only' ? 'Покупки недоступны, продажи открыты.' : 'Торги возобновлены.'}</p><Link className={styles.action} to={`/admin/markets/${encodeURIComponent(symbol)}`}>К рынку</Link></>}</>)}
  </section>;
}

export function ConnectedDelisting({data: d, select}: {data: Delisting; select: (action: MarketAction) => void}): ReactElement {
  const m = d.market;
  const start = m.status === 'listed' || m.status === 'suspended';
  const canFinish = m.status === 'settled' && d.status === 'settled' && d.deficitMinor === '0' && m.reserveQuantity === m.issuedQuantity;
  const c = d.calculation;
  return <section className={styles.page}>
    <h1>Исключение и выкуп · {m.ticker}</h1>
    <Card className={styles.card ?? ''}>
      <strong>{m.status === 'delisted' ? 'Рынок исключён' : d.status === 'settled' ? 'Выкуп завершён' :
        d.status === 'pending_reserve' ? 'Ожидаем пополнения резерва' : d.status === 'scheduled' ?
          'Ожидаем выкупа' : 'Исключение не назначено'}</strong>
      <p>Акций у игроков · {String(BigInt(m.issuedQuantity) - BigInt(m.reserveQuantity))}</p>
      {d.reason && <p>Причина · {d.reason}</p>}
      {d.startedAt && <p>Начало · {new Date(d.startedAt).toLocaleString('ru-RU')}</p>}
      {m.deadline && <p>Срок продажи · до {new Date(m.deadline).toLocaleString('ru-RU')}</p>}
      {d.settledAt && <p>Расчёт · {new Date(d.settledAt).toLocaleString('ru-RU')}</p>}
      {d.operationId && <p>Операция №{d.operationId}</p>}
    </Card>
    {c && <Card className={styles.card ?? ''}>
      <strong>{d.status === 'pending_reserve' ? 'Предварительный расчёт' : 'Общий расчёт'}</strong>
      <p>{c.priceBasis === 'average' ? `${c.quantity} шт. · средняя цена ${bc(c.priceMinor)}` : `${c.quantity} шт.`} · {bc(c.grossMinor)}</p>
      <p>Комиссия {c.rate.replace('.', ',')}% · {bc(c.feeMinor)}</p>
      <p>К выплате · {bc(c.netMinor)}</p>
    </Card>}
    {d.status === 'pending_reserve' && <>
      <p role="alert" className={styles.error}>Не хватает {bc(d.deficitMinor)}. До пополнения выплат не будет.</p>
      <Link to="/admin/economy" className={styles.action}>Открыть системный резерв</Link>
    </>}
    <Pagination next={d.nextCursor} />
    {d.items.map((p: Payout): ReactElement => <Card key={p.receiptId} className={styles.card ?? ''}>
      <strong>Игрок №{p.playerId} · {p.quantity} шт.{p.priceBasis === 'average' && p.priceMinor ? ` · средняя ${bc(p.priceMinor)}` : ''}</strong>
      <p>Стоимость · {bc(p.grossMinor)} · Комиссия · {bc(p.feeMinor)}</p>
      <p>Выплачено · {bc(p.netMinor)} · Чек №{p.receiptId}</p>
    </Card>)}
    {start && <Button onClick={(): void => select('delisting/start')}>Начать исключение</Button>}
    {m.status === 'sell_only' && <Button variant="secondary" onClick={(): void => select('resume')}>Отменить исключение</Button>}
    {(m.status === 'sell_only' || m.status === 'settled') &&
      <Button disabled={!canFinish} onClick={(): void => select('delisting/finish')}>Завершить исключение</Button>}
    {m.status === 'awaiting_open' && <p>Торги ещё не открыты.</p>}
  </section>;
}
