import {Pagination} from '../../shared/ui/Pagination';
import {MenuLink} from '../../shared/ui/MenuLink';
import type {MarketAction, MarketCommand, MarketEvent, MarketTrades, TradingMarket} from '../../shared/data/admin-contracts';
import type {TradingPage} from '../../shared/data/contracts';
import type {ServerSource} from '../../shared/data/server-source';
import {ApiError, bc} from '../../shared/data/economy-client';
import {ConnectedLimitFields, parseMarketLimit} from './AdminMarketLimitsPage';
import {useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate, useParams} from 'react-router-dom';
import type {AuditEvent} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, pluralCount, tradingLabels} from '../../shared/ui/market';
import styles from './AdminMarketPage.module.css';

interface Props { snapshot: AppSnapshot; source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void }
type Step = 'detail' | 'reason' | 'confirm' | 'pending' | 'result';

function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

export function AdminMarketPage({snapshot, source, backRef, onPendingChange}: Props): ReactElement {
  const {symbol} = useParams();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [step, setStep] = useState<Step>('detail');
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');
  const move = (next: Step, backwards = false): void => { setDirection(backwards ? 'back' : 'forward'); setStep(next); };
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [event, setEvent] = useState<AuditEvent>();
  const request = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const quote = snapshot.quotes.find((item) => item.symbol === symbol);
  const market = snapshot.admin.markets.find((item) => item.symbol === symbol);
  const paused = market?.status === 'paused';
  const back = (): void => {
    if (busy.current) return;
    if (!symbol) void navigate('/admin', {state: {transition: 'back'}});
    else if (step === 'confirm') move('reason', true);
    else if (step === 'reason') { setError(''); move('detail', true); }
    else if (step === 'result') void navigate('/admin', {state: {transition: 'back'}});
    else void navigate('/admin/markets', {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  if (!snapshot.admin.context.permissions.includes('economy')) return <section className={styles.page}><h1>Недостаточно прав</h1><p>Доступ ограничен</p><Button onClick={() => void navigate('/admin')}>К администрированию</Button></section>;
  if (!symbol) return <section className={styles.page}><h1>Рынки</h1><label className={styles.label}>Поиск<input value={query} onChange={(e) => setQuery(e.target.value)} /></label>
    {snapshot.quotes.filter((item) => `${item.name} ${item.symbol}`.toLowerCase().includes(query.trim().toLowerCase())).map((item) => <Link className={styles.row} key={item.symbol} to={`/admin/markets/${item.symbol}`}><span>{item.name} · {item.symbol}<Icon name="chevron-right" /></span><small>{item.tradingStatus === 'paused' ? 'Приостановлен' : item.tradingStatus === 'sell-only' ? 'Только продажи' : item.tradingStatus === 'delisted' ? 'Исключён' : 'Активен'} · {formatBc(item.price)}</small></Link>)}
  </section>;
  if (!quote || !market) return <section className={styles.page}><h1>Рынок не найден</h1><Button onClick={back}>К рынкам</Button></section>;
  const identity = `${quote.name} · ${quote.symbol}`;
  const action = paused ? 'Возобновить торги' : 'Приостановить торги';
  const begin = (): void => { setReason(''); setError(''); request.current = undefined; move('reason'); };
  const proceed = (): void => { if (!reason.trim()) { setError(paused ? 'Укажи причину возобновления' : 'Укажи причину приостановки'); return; } setError(''); move('confirm'); };
  const submit = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    onPendingChange(true);
    move('pending');
    request.current ??= crypto.randomUUID();
    await new Promise<void>((resolve) => { window.setTimeout(resolve, 0); });
    const result = await source.setMarketStatus(quote.symbol, paused ? 'active' : 'paused', reason, market.revision, request.current);
    busy.current = false;
    onPendingChange(false);
    if (result.ok) { setEvent(result.event); move('result'); }
    else { setError(result.reason === 'denied' ? 'Недостаточно прав для изменения рынка' : result.reason === 'conflict' ? 'Состояние рынка изменилось. Проверь данные и попробуй снова.' : result.reason === 'invalid' ? 'Проверь причину и повтори' : 'Не удалось сохранить изменение. Попробуй снова.'); if (result.reason === 'conflict') request.current = undefined; move('reason'); }
  };
  const resultPaused = event?.after.status === 'paused';
  const marketMetrics = source.getAdminMarketMetrics(quote.symbol);
  const issued = marketMetrics.ok ? marketMetrics.metrics.issuedShares : undefined;
  if (market.status === 'sell-only' && step === 'detail') return <section className={styles.page}><h1>{identity}</h1><div className={styles.card}><strong>Рынок</strong><Pair label="Статус" value="Только продажи" />{(!marketMetrics.ok || marketMetrics.metrics.heldShares > 0) && <Pair label="Цена акции" value={formatBc(quote.price)} />}<Pair label="У держателей" value={marketMetrics.ok ? `${marketMetrics.metrics.heldShares.toLocaleString('ru-RU')} ${symbol}` : 'Недоступно'} /><Pair label="Держатели" value={marketMetrics.ok ? marketMetrics.metrics.holders.toLocaleString('ru-RU') : '—'} /></div>
    {marketMetrics.ok && marketMetrics.metrics.heldShares === 0 && <div className={styles.delistActions}><Button onClick={() => void navigate(`/admin/markets/${encodeURIComponent(symbol)}/delist`)}>Завершить делистинг</Button><Button variant="secondary" onClick={() => void navigate('/admin/markets')}>К рынкам</Button></div>}
    {marketMetrics.ok && marketMetrics.metrics.heldShares > 0 && <p className={styles.caption}>Завершить делистинг можно после продажи всех акций держателями.</p>}
    <Link className={styles.row} to={`/admin/markets/${encodeURIComponent(symbol)}/metrics`}><span>Показатели рынка<Icon name="chevron-right" /></span>{marketMetrics.ok && <small>{pluralCount(marketMetrics.metrics.holders, ['держатель', 'держателя', 'держателей'])}</small>}</Link>
    {(!marketMetrics.ok || marketMetrics.metrics.heldShares > 0) && <Button disabled>Завершить делистинг</Button>}
    <Button variant="secondary" onClick={() => void navigate(`/admin/markets/${encodeURIComponent(symbol)}/delist?intent=resume`)}>Возобновить торги</Button></section>;
  return <section key={step} className={`${styles.page} ${direction === 'back' ? styles.back : styles.forward}`}>
    {step === 'detail' && <><h1>{identity}</h1><div className={styles.card}><strong>Рынок</strong><Pair label="Статус" value={paused ? 'Приостановлен' : market.status === 'sell-only' ? 'Только продажи' : market.status === 'delisted' ? 'Исключён' : 'Активен'} /><Pair label="Цена" value={formatBc(quote.price)} />{paused ? <Pair label="Причина" value={market.reason || '—'} /> : <>{issued !== undefined && <><Pair label="Выпуск" value={`${issued.toLocaleString('ru-RU')} ${quote.symbol}`} /><Pair label="Капитализация" value={formatBc(issued * quote.price)} /></>}<Pair label="Максимум сделки" value={market.maxOrderGrossMinor === undefined ? 'Не установлен' : formatBc(market.maxOrderGrossMinor)} /></>}</div>
      {paused ? <p className={styles.caption}>Активы и история держателей сохранены.</p> : <>{symbol === 'QST' && <Link className={styles.row} to={`/admin/markets/${encodeURIComponent(symbol)}/reserve`}><span>Резерв акций<Icon name="chevron-right" /></span><small>{marketMetrics.ok ? `${marketMetrics.metrics.reserveShares.toLocaleString('ru-RU')} ${symbol}` : 'Недоступен'}</small></Link>}<Link className={styles.row} to={`/admin/markets/${encodeURIComponent(symbol)}/metrics`}><span>Показатели рынка<Icon name="chevron-right" /></span></Link><Link className={styles.row} to={`/admin/markets/${encodeURIComponent(symbol)}/limits`}><span>Торговые ограничения<Icon name="chevron-right" /></span></Link><Link className={styles.row} to={`/admin/markets/${encodeURIComponent(symbol)}/delist`}><span>Делистинг<Icon name="chevron-right" /></span></Link></>}
      {(market.status === 'active' || paused) && <Button className={styles.action} onClick={begin}>{action}</Button>}</>}
    {step === 'reason' && <><h1>{action}</h1>{!paused && (error && !reason.trim() ? <div className={styles.card}><strong>Рынок</strong><Pair label="Бот" value={quote.name} /><Pair label="Тикер" value={quote.symbol} /><Pair label="Статус" value="Активен" /></div> : <div className={styles.notice}><strong>Новые сделки</strong><span>После приостановки новые сделки не исполняются.</span></div>)}<label className={styles.label}>Причина<textarea className={error && !reason.trim() ? styles.short : undefined} value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }} aria-invalid={Boolean(error)} aria-describedby={error ? 'market-error' : undefined} /></label>{error && <p role="alert" id="market-error" className={styles.error}>{error}</p>}<Button className={styles.action} disabled={Boolean(error && !reason.trim())} onClick={proceed}>Продолжить</Button></>}
    {step === 'confirm' && <><h1>Подтвердите {paused ? 'возобновление' : 'приостановку'}</h1><div className={styles.card}><strong>{identity}</strong><Pair label="Действие" value={action} /><Pair label="Причина" value={reason} /></div><div className={styles.actions}><Button onClick={() => { void submit(); }}>{paused ? 'Возобновить' : 'Приостановить'}</Button>{!paused && <Button variant="secondary" onClick={() => move('reason', true)}>Назад</Button>}</div></>}
    {step === 'pending' && <><h1>{paused ? 'Возобновляем торги' : 'Приостанавливаем торги'}</h1><div className={styles.state} role="status"><span className={styles.symbol}><Icon name="history" /></span><h2>{paused ? 'Возобновляем торги' : 'Приостанавливаем торги'}</h2><p>{identity}</p></div></>}
    {step === 'result' && event && <><h1>Торги {resultPaused ? 'приостановлены' : 'возобновлены'}</h1><div className={styles.state}><span className={`${styles.symbol} ${styles.success}`}><Icon name="check" /></span><h2>{resultPaused ? 'Готово' : 'Рынок активен'}</h2><p>Новые сделки {quote.name} {resultPaused ? 'недоступны' : 'снова доступны'}.</p></div>{resultPaused && <button className={styles.row} onClick={() => { move('detail'); setReason(''); }}><span>{identity}<Icon name="chevron-right" /></span><small>Торги приостановлены</small></button>}<div className={styles.card}><strong>{resultPaused ? 'Решение' : `Событие ${event.id}`}</strong><Pair label="Администратор" value={event.actorName} />{!resultPaused && <Pair label="Причина" value={event.reason} />}<Pair label="Время" value={new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(event.time)} />{resultPaused && <Pair label="Причина" value={event.reason} />}{resultPaused && <Pair label="Событие" value={event.id} />}</div><Button className={styles.action} onClick={() => void navigate('/admin')}>К администрированию</Button></>}
  </section>;
}

const commands: Record<MarketAction, {label: string; confirm: string; note: string}> = {
  open: {label: 'Открыть торги', confirm: 'Подтвердить открытие', note: 'Сервер опубликует первую цену для уже выпущенных акций.'},
  suspend: {label: 'Приостановить торги', confirm: 'Подтвердить паузу', note: 'Покупки и продажи остановятся.'},
  resume: {label: 'Возобновить торги', confirm: 'Подтвердить возобновление', note: 'Покупки и продажи снова будут доступны по правилам платформы.'},
  limits: {label: 'Лимит сделки', confirm: 'Подтвердить лимит', note: 'Ограничение применяется к стоимости акций до комиссии.'},
  'delisting/start': {label: 'Начать исключение', confirm: 'Подтвердить исключение', note: 'Покупки закроются сразу. Через 14 суток сервер выкупит оставшиеся акции, если хватит общего резерва.'},
  'delisting/finish': {label: 'Завершить исключение', confirm: 'Подтвердить завершение', note: 'Рынок будет исключён из торгов. История сделок сохранится.'},
};

const actionErrors: Record<string, string> = {
  stale: 'Данные рынка изменились. Сверьте новую ревизию и подтвердите заново.',
  outstanding_shares: 'У держателей остались акции. Дождитесь выкупа.',
  invalid_limit: 'Недопустимый лимит.',
  invalid_transition: 'Действие недоступно при текущем статусе.',
  overflow: 'Сумма превышает допустимую.',
};

export function ConnectedMarketAction({source, market, action, done, cancel}: {
  source: ServerSource;
  market: TradingMarket;
  action: MarketAction;
  done: (message: string) => void;
  cancel: () => void;
}): ReactElement {
  const [reason, setReason] = useState('');
  const [value, setValue] = useState('');
  const [clear, setClear] = useState(false);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const limits = action === 'limits';
  const limit = parseMarketLimit(value);
  const valid = reason.trim() !== '' && (!limits || clear || Boolean(limit));
  const {label, note, confirm} = commands[action];
  const submit = async (): Promise<void> => {
    if (!valid || busy || !review) return;
    const cmd: MarketCommand = {marketId: market.marketId, action, reason: reason.trim(), expectedRevision: market.revision};
    if (limits && clear) cmd.clear = true;
    else if (limits && limit) cmd.maxOrderGrossMinor = limit;
    setBusy(true);
    try {
      const result = await source.trade(cmd);
      if (result.kind === 'trade') return;
      done(result.status === 'confirmed' ? 'Изменение сохранено. ' + tradingLabels[result.market.status] + '.' :
        actionErrors[result.code ?? ''] ?? 'Сервер отклонил изменение.');
    } catch (failure: unknown) {
      if (failure instanceof ApiError && failure.status === 403) {
        done('Недостаточно прав.');
        return;
      }
      setError('Не удалось выполнить команду. Проверьте данные и повторите.');
      setReview(false);
    } finally {
      setBusy(false);
    }
  };
  return <section className={styles.page}>
    <h1>{label} {market.ticker}</h1>
    <p className={styles.caption}>Рынок №{market.marketId}<br />Ревизия {market.revision}</p>
    <p className={styles.notice}>{action === 'resume' && market.status === 'sell_only' ?
      'Возобновление отменит запланированный выкуп и исключение рынка.' : note}</p>
    {review ? <div className={styles.card}>
      <Pair label="Текущий статус" value={tradingLabels[market.status]} />
      {limits && <Pair label="Новый лимит" value={clear ? 'Снять ограничение' : bc(limit!)} />}
      <Pair label="Причина" value={reason.trim()} />
    </div> : <>
      {limits && <ConnectedLimitFields value={value} clear={clear} current={market.maxOrderGrossMinor}
        change={setValue} toggle={setClear} />}
      <label className={styles.label}>Причина
        <textarea value={reason} onChange={(event): void => setReason(event.currentTarget.value)} />
      </label>
    </>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <Button disabled={!valid} busy={busy} onClick={(): void => {if (review) void submit(); else setReview(true);}}>
      {review ? confirm : 'Проверить'}
    </Button>
    <Button variant="secondary" disabled={busy} onClick={(): void => {if (review) setReview(false); else cancel();}}>
      {review ? 'Изменить' : 'Отмена'}
    </Button>
  </section>;
}

export function ConnectedMarketManagement({market: m, select}: {
  market: TradingMarket;
  select: (action: MarketAction) => void;
}): ReactElement {
  const root = '/admin/markets/' + m.marketId;
  return <section className={styles.page}>
    <h1>Рынок {m.ticker}</h1>
    <div className={styles.card}>
      <strong>{tradingLabels[m.status]}</strong>
      <Pair label="Выпуск" value={m.issuedQuantity + ' шт.'} />
      <Pair label="Резерв акций" value={m.reserveQuantity + ' шт.'} />
      {m.openingPriceMinor && <Pair label="Цена открытия" value={bc(m.openingPriceMinor)} />}
      {m.openingCapitalizationMinor && <Pair label="Капитализация при открытии" value={bc(m.openingCapitalizationMinor)} />}
      {m.openedAt && <Pair label="Открытие" value={new Date(m.openedAt).toLocaleString('ru-RU')} />}
      <Pair label="Лимит сделки" value={m.maxOrderGrossMinor ? bc(m.maxOrderGrossMinor) : 'Не задан'} />
      <Pair label="Ревизия" value={m.revision} />
    </div>
    {m.status === 'awaiting_open' && <Button onClick={(): void => select('open')}>Открыть торги</Button>}
    {m.status === 'listed' && <Button onClick={(): void => select('suspend')}>Приостановить торги</Button>}
    {(m.status === 'suspended' || m.status === 'sell_only') &&
      <Button onClick={(): void => select('resume')}>{m.status === 'sell_only' ? 'Отменить исключение' : 'Возобновить торги'}</Button>}
    <div>
      {m.status !== 'settled' && m.status !== 'delisted' && <MenuLink to={root + '/limits'}>Лимит сделки</MenuLink>}
      <MenuLink to={root + '/dividends'} state={{fromBotSettings: true}}>Дивиденды</MenuLink>
      <MenuLink to={root + '/delisting'}>Исключение и выкуп</MenuLink>
      <MenuLink to={root + '/trades'}>Сделки рынка</MenuLink>
      <MenuLink to={root + '/events'}>История изменений</MenuLink>
      <MenuLink to={root + '/metrics'} state={{fromPricing: true}}>Диагностика рынка</MenuLink>
      <MenuLink to="/admin/settings/limits">Торговля и общие лимиты</MenuLink>
      {m.status !== 'awaiting_open' && <MenuLink to={'/asset/' + m.marketId} state={{fromPricing: true}}>
        Карточка на бирже
      </MenuLink>}
    </div>
  </section>;
}

export function ConnectedMarketTrades({page, loading}: {page: MarketTrades; loading: boolean}): ReactElement {
  const ticker = page.items[0]?.ticker;
  return <section className={styles.trades}>
    <header>
      <h1>Сделки рынка</h1>
      {ticker && <p>{ticker}</p>}
    </header>
    <details className={styles.totals}>
      <summary>Итоги по рынку<Icon name="chevron-right" size={18} /></summary>
      <Pair label="Операции" value={page.count} />
      <Pair label="Игроки" value={page.players} />
      <Pair label="Оборот" value={bc(page.grossMinor)} />
      <Pair label="Комиссии" value={bc(page.feeMinor)} />
      <Pair label="Списано за покупки" value={bc(page.buyMinor)} />
      <Pair label="Зачислено за продажи" value={bc(page.sellMinor)} />
    </details>
    <Pagination next={page.nextCursor} loading={loading} />
    {!page.items.length && <p>Сделок пока нет.</p>}
    <div className={styles.tradeList}>
      {!loading && page.items.map((op): ReactElement => <details key={op.operationId} className={styles.trade}>
        <summary>
          <span>
            <strong>{op.runId ? 'Выкуп' : op.side === 'buy' ? 'Покупка' : 'Продажа'} №{op.operationId}</strong>
            <time dateTime={op.executedAt}>{new Date(op.executedAt).toLocaleString('ru-RU')}</time>
          </span>
          <span>
            <strong>{bc(op.netMinor)}</strong>
            <small>{op.side === 'buy' ? 'Списано' : 'Зачислено'}</small>
          </span>
          <Icon name="chevron-right" size={18} />
        </summary>
        <div>
          <Pair label="Количество" value={op.quantity + ' шт.'} />
          <Pair label={op.priceBasis === 'average' ? 'Средняя цена' : 'Цена за акцию'} value={bc(op.priceMinor)} />
          <Pair label="Стоимость" value={bc(op.grossMinor)} />
          <Pair label={'Комиссия ' + op.rate.replace('.', ',') + '%'} value={bc(op.feeMinor)} />
          {op.playerId ? <Pair label="Игрок" value={'№' + op.playerId} /> : <Pair label="Участников" value={op.players} />}
          {op.initiator !== 'user' && <Pair label="Инициатор" value={op.initiator === 'agent' ? 'Агент' : 'Администратор'} />}
        </div>
      </details>)}
    </div>
  </section>;
}

export function ConnectedMarketEvents({page, loading}: {page: TradingPage<MarketEvent>; loading: boolean}): ReactElement {
  return <section className={styles.page}>
    <h1>История изменений</h1>
    <Pagination next={page.nextCursor} loading={loading} />
    {!page.items.length && <p>Изменений пока нет.</p>}
    {!loading && page.items.map((e: MarketEvent): ReactElement => <article key={e.id} className={styles.card}>
      <strong>№{e.id} · {new Date(e.createdAt).toLocaleString('ru-RU')}</strong>
      <p>Администратор №{e.actorId} · {e.reason}</p>
      <p>{tradingLabels[e.previous.status]} → {tradingLabels[e.result.status]}</p>
      <Pair label="Ревизия" value={e.previous.revision + ' → ' + e.result.revision} />
      {e.kind === 'market_limits' && <Pair label="Лимит" value={
        (e.previous.maxOrderGrossMinor ? bc(e.previous.maxOrderGrossMinor) : 'Не задан') + ' → ' +
        (e.result.maxOrderGrossMinor ? bc(e.result.maxOrderGrossMinor) : 'Снят')} />}
      {e.result.deadline && <Pair label="Срок" value={new Date(e.result.deadline).toLocaleString('ru-RU')} />}
    </article>)}
  </section>;
}
