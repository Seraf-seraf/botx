import {useNavigate} from 'react-router-dom';
import {ApiError, bc} from '../../shared/data/economy-client';
import {positiveInt64} from '../../shared/data/wire-values';
import type {ExecutionQuote} from '../../shared/data/contracts';
import type {ServerSource} from '../../shared/data/server-source';
import {Icon} from '../../shared/ui/Icon';
import ui from '../../shared/ui/ui.module.css';
import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {MAX_TRADE_QUANTITY} from '../../shared/data/contracts';
import type {FeeSettings, Operation, OperationResult, PaymentResult, PendingFinancialOperation, Quote, TradeSide} from '../../shared/data/contracts';
import type {WalletResult} from '../../shared/data/wallet-contracts';
import {tradePreview} from '../../shared/data/trade-preview';
import {Button} from '../../shared/ui/Button';
import {useRepeatPressGuard} from '../../shared/ui/useRepeatPressGuard';
import {Feedback} from '../../shared/ui/Feedback';
import {QuantityInput} from '../../shared/ui/QuantityInput';
import {Sheet, SheetClose} from '../../shared/ui/Sheet';
import {formatBc, shares} from '../../shared/ui/market';
import styles from './TradeSheet.module.css';

const START_QUANTITY = 3;
function money(amount: number): string { return formatBc(amount).replace(/,(\d) BC$/, ',$10 BC'); }

const errorMessages = {
  funds: 'Недостаточно BC. Уменьшите количество акций.',
  limit: 'Превышен лимит стоимости сделки. Уменьшите количество акций.',
  shares: 'Недостаточно акций для продажи.',
  'reserve-shares': 'В резерве недостаточно акций.',
  'reserve-bc': 'В системном резерве недостаточно BC.',
  stale: 'Данные устарели. Обновите котировку.',
  'price-changed': 'Курс обновился. Проверьте сумму и подтвердите сделку.',
  invalid: 'Проверьте количество акций.',
  storage: 'Не удалось сохранить операцию. Попробуйте ещё раз.',
  claimed: 'Бонус уже получен.',
  unknown: 'Нет подтверждения. Проверьте статус исходной сделки.',
} as const;

interface TradeProps {
  quote: Quote;
  side: TradeSide;
  balance: number;
  held: number;
  fees: FeeSettings;
  unknownTradeId?: string;
  unknownOperation?: Operation;
  initialQuantity?: number;
  onCheckTrade: (id: string) => Promise<OperationResult>;
  onCheckPayment: (id: string) => Promise<PaymentResult>;
  onCheckWallet: (id: string) => Promise<WalletResult>;
  onClose: () => void;
  onPortfolio?: () => void;
  onUnknownClose?: () => void;
  onPendingChange?: (pending: boolean) => void;
  onConfirm: (quantity: number, price: number, id: string, feeBps: number, quoteRevision?: string) => Promise<OperationResult>;
  onSuccess: (operation: Operation) => void;
}

export function TradeSheet({quote, side, balance, held, fees, unknownTradeId, unknownOperation, initialQuantity, onCheckTrade, onCheckPayment, onCheckWallet, onClose, onPortfolio, onUnknownClose, onConfirm, onSuccess, onPendingChange}: TradeProps): ReactElement {
  const headingId = useId();
  const errorId = useId();
  const buying = side === 'buy';
  const limit = buying ? MAX_TRADE_QUANTITY : Math.min(held, MAX_TRADE_QUANTITY);
  const [quantity, setQuantity] = useState(Math.min(initialQuantity ?? START_QUANTITY, Math.max(1, limit)));
  const [preview, setPreview] = useState<{price: number; balance: number; held: number; feeBps: number}>();
  const [error, setError] = useState('');
  const [previousPrice, setPreviousPrice] = useState<number>();
  const [checking, setChecking] = useState(false);
  const [saleRefused, setSaleRefused] = useState<{quantity: number; amount: number}>();
  const [blocker, setBlocker] = useState<PendingFinancialOperation>();
  const job = useRef<object | null>(null);
  const {price, balance: available, held: availableShares} = preview ?? {price: buying ? quote.execution?.buyPriceMinor ?? quote.price : quote.execution?.sellPriceMinor ?? quote.price, balance, held};
  const quoteRevision = buying ? quote.execution?.buyRevision : quote.execution?.sellRevision;
  const feeBps = preview?.feeBps ?? (buying ? fees.buyBps : fees.sellBps);
  const {gross, fee, total: amount} = tradePreview(side, quantity, price, feeBps);
  const shortfall = buying ? Math.max(0, amount - available) : 0;
  const invalidQuantity = !Number.isSafeInteger(quantity) || quantity < 1 || quantity > limit;
  const preflightError = quote.execution?.maxGrossMinor !== undefined && gross > quote.execution.maxGrossMinor ? errorMessages.limit
    : buying && quote.execution?.reserveShares !== undefined && quantity > quote.execution.reserveShares ? errorMessages['reserve-shares']
      : !buying && quote.execution?.reserveBcMinor !== undefined && amount > quote.execution.reserveBcMinor ? errorMessages['reserve-bc'] : '';
  const preflightDetail = preflightError === errorMessages.limit && quote.execution?.maxGrossMinor !== undefined ? `Лимит одной сделки: ${money(quote.execution.maxGrossMinor)}`
    : preflightError === errorMessages['reserve-shares'] && quote.execution?.reserveShares !== undefined ? `Доступно к покупке: ${quote.execution.reserveShares} ${quote.symbol}` : undefined;
  const canSubmit = !invalidQuantity && shortfall === 0 && (!preflightError || preflightError === errorMessages['reserve-bc']) && !unknownTradeId && !blocker;
  const busy = preview !== undefined;
  const showingUnknown = Boolean(unknownTradeId) && (!busy || checking);

  useEffect(() => () => {
    job.current = null;
    onPendingChange?.(false);
  }, [onPendingChange]);

  async function finish(id: string, request: object): Promise<void> {
    let result: OperationResult;
    try {
      result = await onConfirm(quantity, price, id, feeBps, quoteRevision);
    } catch {
      result = {ok: false, reason: 'storage'};
    }
    if (job.current !== request) return;
    job.current = null;
    onPendingChange?.(false);
    setPreview(undefined);
    if (result.ok) onSuccess(result.operation);
    else if (result.reason === 'blocked') setBlocker(result.blocker);
    else if (result.reason === 'reserve-bc' && !buying) setSaleRefused({quantity, amount});
    else {
      if (result.reason === 'price-changed') setPreviousPrice(price);
      setError(result.reason === 'unknown' ? '' : errorMessages[result.reason]);
    }
  }

  async function checkStatus(): Promise<void> {
    if (!unknownTradeId || job.current) return;
    const request = {};
    job.current = request;
    setError('');
    setChecking(true);
    setPreview({price, balance: available, held: availableShares, feeBps});
    let result: OperationResult;
    try { result = await onCheckTrade(unknownTradeId); }
    catch { result = {ok: false, reason: 'storage'}; }
    if (job.current !== request) return;
    job.current = null;
    setChecking(false);
    setPreview(undefined);
    if (result.ok) onSuccess(result.operation);
    else setError(result.reason === 'blocked' ? 'Сначала проверьте предыдущую операцию.' : errorMessages[result.reason]);
  }

  async function checkBlocker(): Promise<void> {
    if (!blocker || job.current) return;
    const request = {};
    job.current = request;
    setError('');
    setPreview({price, balance: available, held: availableShares, feeBps});
    onPendingChange?.(true);
    try {
      const result = blocker.kind === 'payment' ? await onCheckPayment(blocker.id) : blocker.kind === 'trade' ? await onCheckTrade(blocker.id) : await onCheckWallet(blocker.id);
      if (job.current !== request) return;
      if (result.ok) setBlocker(undefined);
      else setError('Не удалось проверить предыдущую операцию. Попробуйте ещё раз.');
    } catch {
      if (job.current === request) setError('Не удалось проверить предыдущую операцию. Попробуйте ещё раз.');
    } finally {
      if (job.current === request) {
        job.current = null;
        setPreview(undefined);
        onPendingChange?.(false);
      }
    }
  }

  function confirm(): void {
    if (!canSubmit || job.current) return;
    const id = crypto.randomUUID();
    setError('');
    setPreview({price, balance: available, held: availableShares, feeBps});
    const request = {};
    job.current = request;
    onPendingChange?.(true);
    void finish(id, request);
  }

  function close(): void {
    if (!job.current) onClose();
  }

  if (saleRefused) return <Sheet className={`${styles.screen} ${styles.refused}`} headingId={headingId} topTitle="BOTX" onClose={close}><div className={styles.body}><h2 id={headingId}>Не удалось продать</h2><p>Биржа временно не может выкупить акции.</p><dl className={styles.summary}><dt><strong>{quote.name} {quote.symbol}</strong></dt><div><dt>Количество</dt><dd>{saleRefused.quantity} {quote.symbol}</dd></div><div><dt>К зачислению</dt><dd>{money(saleRefused.amount)}</dd></div><div><dt>Списано</dt><dd>0 {quote.symbol}</dd></div></dl><div className={styles.action}><Button onClick={onClose}>К акции</Button>{onPortfolio && <Button variant="secondary" onClick={onPortfolio}>К портфелю</Button>}</div></div></Sheet>;

  return (
    <Sheet className={`${styles.screen} ${styles.trade}`} headingId={headingId} topTitle="BOTX" closeDisabled={busy} onClose={close}>
      <form className={styles.body} onSubmit={(event) => {
        event.preventDefault();
        confirm();
      }}>
        <SheetClose className={styles.handle} aria-label="Закрыть форму сделки">
          <span aria-hidden="true" />
        </SheetClose>
        <h2 id={headingId}>{showingUnknown ? 'Проверяем операцию' : buying ? 'Покупка акций' : 'Продажа акций'}</h2>
        <p className={styles.caption}>{showingUnknown ? 'Связь прервалась.' : `${quote.name} · ${quote.symbol}`}</p>
        {showingUnknown ? <>
          <Feedback title="Результат пока неизвестен" description="Не повторяйте сделку до проверки статуса." />
          <dl className={styles.summary}>
            <div><dt>Актив</dt><dd>{unknownOperation?.symbol}</dd></div>
            <div><dt>Количество</dt><dd>{unknownOperation?.quantity} шт.</dd></div>
            <div><dt>Итого</dt><dd>{money(unknownOperation?.amount ?? 0)}</dd></div>
            <div><dt>Комиссия</dt><dd>{money(unknownOperation?.breakdown?.fee ?? 0)}</dd></div>
          </dl>
        </> : <>
        <div className={styles.quantity} data-symbol={quote.symbol}><QuantityInput
          value={quantity}
          max={Math.max(1, limit)}
          disabled={limit === 0 || busy}
          {...(shortfall || invalidQuantity ? {errorId} : {})}
          onChange={(value) => { setError(''); setQuantity(value); }}
        /></div>
        <dl className={styles.summary}>
          <dt><strong>Расчёт</strong></dt>
          <div><dt>Цена сделки</dt><dd>{money(price)}</dd></div>
          <div><dt>Стоимость акций</dt><dd>{money(gross)}</dd></div>
          <div><dt>Комиссия ({feeBps / 100}%)</dt><dd>{money(fee)}</dd></div>
          <div><dt>{buying ? 'К списанию' : 'К зачислению'}</dt><dd className={shortfall ? styles.loss : undefined}>{money(amount)}</dd></div>
          <div><dt>{buying ? 'Доступно' : 'Акций в портфеле'}</dt><dd>{buying ? money(available) : `${availableShares} шт.`}</dd></div>
        </dl>
        </>}
        <div className={styles.feedback}>
          {shortfall > 0 && <Feedback id={errorId} title={`Не хватает ${money(shortfall)}`} description="Уменьшите количество акций" />}
          {!unknownTradeId && invalidQuantity && limit > 0 && <Feedback {...(shortfall ? {} : {id: errorId})} title={!buying && Number.isSafeInteger(quantity) && quantity > held ? 'Недостаточно акций для продажи.' : `Введите целое количество от 1 до ${limit}`} {...(!buying && Number.isSafeInteger(quantity) && quantity > held ? {description: `В портфеле: ${held} ${quote.symbol}`} : {})} />}
          {limit === 0 && <Feedback title="У вас нет акций для продажи" />}
          {preflightError && <Feedback title={preflightError} {...(preflightDetail ? {description: preflightDetail} : {})} />}
          {error && (error === errorMessages['price-changed']
            ? <div className={styles.reprice} role="alert"><strong>Цена изменилась</strong><p>{previousPrice === undefined ? 'Старая котировка недействительна.' : `Было ${money(previousPrice)}, стало ${money(price)}.`} Проверьте новый расчёт.</p></div>
            : <Feedback title={error} />)}
          {blocker && <Feedback title="Сначала проверьте предыдущую операцию" description="Её результат пока не подтверждён." />}
          {busy && <div className={styles.pending} role="status"><strong>Операция выполняется</strong><p>Не отправляйте запрос повторно. Ожидаем подтверждение.</p></div>}
        </div>
        <div className={styles.action}>
          {blocker ? <Button key="blocker" busy={busy} type="button" onClick={() => void checkBlocker()}>Проверить предыдущую операцию</Button> : showingUnknown ? <Button key="check" busy={busy} type="button" onClick={(event) => { event.preventDefault(); void checkStatus(); }}>Проверить статус</Button> :
            <Button key="submit" busy={busy} disabled={!canSubmit} type="submit">
              {busy ? (buying ? 'Покупаем…' : 'Продаём…') : shortfall ? 'Недостаточно средств' : error === errorMessages['price-changed'] ? 'Подтвердить новую цену' : `${buying ? 'Купить' : 'Продать'} ${shares(quantity)}`}
            </Button>}
          {!busy && (showingUnknown ? <Button variant="secondary" onClick={onUnknownClose}>Вернуться на биржу</Button> : shortfall ?
            <Button variant="secondary" onClick={() => { setError(''); setQuantity(Math.max(1, quantity - 1)); }}>Уменьшить количество</Button> :
            <SheetClose className={styles.cancel}>Отмена</SheetClose>)}
        </div>
      </form>
    </Sheet>
  );
}

const rejection: Record<string, string> = {
  quote_changed: 'Условия изменились. Проверьте новую сумму.',
  quote_expired: 'Котировка истекла. Сделка не выполнена. Зафиксируйте цену заново.',
  quote_used: 'Расчёт уже использован. Сверьте историю сделок.',
  insufficient_funds: 'Недостаточно BC для покупки.',
  insufficient_shares: errorMessages.shares,
  insufficient_reserve_shares: errorMessages['reserve-shares'],
  insufficient_reserve: errorMessages['reserve-bc'],
  trade_limit: 'Превышен общий лимит сделки.',
  market_limit: 'Превышен лимит сделки на этом рынке.',
  market_suspended: 'Торги приостановлены.',
  market_closed: 'Торги закрыты.',
  sell_only: 'Доступна только продажа.',
  trading_disabled: 'Торги отключены.',
  not_configured: 'Системный резерв пока не настроен.',
  overflow: 'Сумма слишком велика. Уменьшите количество акций.',
};

function quoteMessage(q: ExecutionQuote): string {
  if (q.code === 'insufficient_shares') {
    return q.positionQuantity === '0' ? 'У вас нет акций для продажи.' : 'Доступно для продажи: ' + q.positionQuantity + ' шт.';
  }
  if (q.code === 'insufficient_funds') {
    const shortage = BigInt(q.netMinor) - BigInt(q.availableMinor);
    if (shortage > 0n) return 'Не хватает ' + bc(String(shortage)) + '. Уменьшите количество акций.';
  }
  return rejection[q.code ?? ''] ?? 'Сделка недоступна.';
}

export function Calculation({quote: q, activeHold = q.state === 'active'}: {quote: ExecutionQuote; activeHold?: boolean}): ReactElement {
  const buying = q.side === 'buy';
  const availableAfterHold = BigInt(q.availableMinor) - (buying && activeHold ? BigInt(q.netMinor) : 0n);
  const sharesAfterHold = BigInt(q.positionQuantity) - (!buying && activeHold ? BigInt(q.quantity) : 0n);
  return <dl className={styles.summary}>
    <div><dt>{q.priceBasis === 'average' ? 'Средняя цена акции' : 'Цена акции'}</dt><dd>{bc(q.priceMinor)}</dd></div>
    {q.priceBasis === 'average' && <div><dt>Цена после сделки</dt><dd>{bc(q.afterPriceMinor)}</dd></div>}
    <div><dt>Стоимость акций</dt><dd>{bc(q.grossMinor)}</dd></div>
    <div><dt>Комиссия ({q.rate.replace('.', ',')}%)</dt><dd>{bc(q.feeMinor)}</dd></div>
    <div><dt>{buying ? 'К списанию' : 'К зачислению'}</dt><dd>{bc(q.netMinor)}</dd></div>
    {buying && <div><dt>Баланс до резерва</dt><dd>{bc(q.availableMinor)}</dd></div>}
    {activeHold && buying && <div><dt>Удержано</dt><dd>{bc(q.netMinor)}</dd></div>}
    {buying && activeHold && <div><dt>Доступно после резерва</dt><dd>{bc(String(availableAfterHold))}</dd></div>}
    {!q.code && buying && <div><dt>Баланс после сделки</dt><dd>
      {bc(String(BigInt(q.availableMinor) - BigInt(q.netMinor)))}
    </dd></div>}
    {!buying && <div><dt>Доступно к продаже</dt><dd>{activeHold ? String(sharesAfterHold) : q.positionQuantity} шт.</dd></div>}
    {q.tradeLimitMinor && <div><dt>Лимит сделки</dt><dd>{bc(q.tradeLimitMinor)}</dd></div>}
    {q.maxOrderGrossMinor && <div><dt>Лимит выпуска</dt><dd>{bc(q.maxOrderGrossMinor)}</dd></div>}
  </dl>;
}

interface PreviewState {
  quote?: ExecutionQuote;
  until: number;
  message?: string;
}

function previewState(quote: ExecutionQuote, requested: number, message = ''): PreviewState {
  if (!quote.expiresAt || !quote.serverTime) return {quote, message, until: 0};
  const expiry = Date.parse(quote.expiresAt);
  const serverTime = Date.parse(quote.serverTime);
  const end = quote.deadline ? Math.min(expiry, Date.parse(quote.deadline)) : expiry;
  return {quote, message, until: requested + Math.max(0, end - serverTime)};
}

function requestError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'Недостаточно прав.';
    if (error.status === 404) return 'Рынок или котировка недоступны.';
    if (error.code === 'quote_capacity') return 'Резерв временно занят. Попробуйте зафиксировать цену позже.';
    if (error.code === 'rate_changed') return 'Комиссия изменилась. Проверьте новый расчёт.';
    if (error.code === 'quote_canceled') return 'Котировка отменена. Проверьте новый расчёт.';
    if (error.code === 'quote_used') return 'Котировка уже исполнена. Проверьте историю сделок.';
    if (error.code === 'quote_expired') return 'Котировка истекла. Сделка не выполнена.';
    if (error.status === 409) return 'Условия сделки изменились. Проверьте расчёт.';
  }
  return 'Не удалось получить расчёт. Повторите запрос.';
}

export function ConnectedTradeSheet({source, id, side, recalculationQuantity}: {
  source: ServerSource;
  id: string;
  side: TradeSide;
  recalculationQuantity?: string;
}): ReactElement {
  const buying = side === 'buy';
  const navigate = useNavigate();
  const input = useId();
  const [quantity, setQuantity] = useState(positiveInt64(recalculationQuantity) ? recalculationQuantity : String(START_QUANTITY));
  const initialQuantity = useRef(!positiveInt64(recalculationQuantity));
  const confirmation = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<PreviewState>();
  const [now, setNow] = useState((): number => performance.now());
  const [busy, setBusy] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [fixingGuard, guardFix] = useRepeatPressGuard();
  const unknown = source.trading.unresolved && !busy;
  const [error, setError] = useState('');
  const actionLock = useRef(false);
  const cancelLock = useRef(false);
  const valid = positiveInt64(quantity);
  const q = preview?.quote;
  const remaining = Math.max(0, Math.ceil(((preview?.until ?? 0) - now) / 1000));
  const expired = Boolean(q?.quoteId) && (remaining === 0 || q?.state !== 'active');

  const quantityLocked = busy || unknown || expired || q?.agent;

  useLayoutEffect((): void => {
    if (q?.quoteId && (!q.agent || expired)) confirmation.current?.scrollIntoView?.({block: 'nearest', behavior: 'instant'});
  }, [q?.quoteId, q?.agent, expired]);

  useEffect((): (() => void) | undefined => {
    if (!valid || !positiveInt64(id) || canceling || unknown || source.trading.unresolved) return;
    const controller = new AbortController();
    const timer = window.setTimeout((): void => {
      const dispatched = performance.now();
      void (async (): Promise<void> => {
        try {
          const active = await source.trading.activeQuote(id, controller.signal);
          if (controller.signal.aborted) return;
          if (active) {
            if (active.marketId !== id) {
              setPreview({until: 0, message: 'Активная котировка относится к другому рынку. Откройте её из списка рынков.'});
              return;
            }
            if (active.side !== side) {
              void navigate('/asset/' + active.marketId + '/' + active.side, {replace: true});
              return;
            }
            setPreview(previewState(active, dispatched));
            if (active.quantity !== quantity) setQuantity(active.quantity);
            setNow(performance.now());
            return;
          }
          const value = await source.trading.preview(id, side, quantity, controller.signal);
          if (controller.signal.aborted) return;
          if (initialQuantity.current && !buying && value.code === 'insufficient_shares' &&
              positiveInt64(value.positionQuantity) && BigInt(value.positionQuantity) < BigInt(quantity)) {
            initialQuantity.current = false;
            setQuantity(value.positionQuantity);
            return;
          }
          initialQuantity.current = false;
          setPreview({quote: value, until: 0});
          setNow(performance.now());
        } catch (requestFailure: unknown) {
          if (!controller.signal.aborted) setPreview({until: 0, message: requestError(requestFailure)});
        }
      })();
    }, 180);
    return (): void => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [source, id, side, buying, valid, quantity, attempt, canceling, unknown, navigate]);

  useEffect((): (() => void) | undefined => {
    if (!q?.quoteId) return;
    const timer = window.setInterval((): void => setNow(performance.now()), 250);
    let pending: AbortController | undefined;
    const refresh = (): void => {
      pending?.abort();
      if (document.visibilityState !== 'visible' || busy) return;
      const controller = new AbortController();
      pending = controller;
      const dispatched = performance.now();
      setNow(dispatched);
      void source.trading.activeQuote(id, controller.signal).then((active: ExecutionQuote | undefined): void => {
        if (controller.signal.aborted) return;
        if (active) {
          if (active.marketId !== id) {
            setError('Активная котировка относится к другому рынку. Откройте её из списка рынков.');
            return;
          }
          if (active.side !== side) {
            void navigate('/asset/' + active.marketId + '/' + active.side, {replace: true});
            return;
          }
          setPreview(previewState(active, dispatched));
          if (active.quantity !== quantity) setQuantity(active.quantity);
        } else {
          setPreview((current: PreviewState | undefined): PreviewState | undefined => current?.quote?.quoteId === q.quoteId
            ? {...current, quote: {...q, state: 'released'}, until: 0} : current);
        }
        setNow(performance.now());
      }).catch((): void => setNow(performance.now()));
    };
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      pending?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [source, id, side, q, quantity, busy, navigate]);

  async function cancelQuote(quoteId: string): Promise<void> {
    if (cancelLock.current || actionLock.current || busy) return;
    cancelLock.current = true;
    setCanceling(true);
    setError('');
    try {
      await source.trading.cancelQuote(quoteId, new AbortController().signal);
      setPreview(undefined);
      setAttempt((value: number): number => value + 1);
    } catch (requestFailure: unknown) {
      setError(requestError(requestFailure));
      setPreview((current: PreviewState | undefined): PreviewState | undefined => current?.quote?.quoteId === quoteId
        ? {...current, quote: {...current.quote, state: 'released'}, until: 0} : current);
    } finally {
      cancelLock.current = false;
      setCanceling(false);
    }
  }

  function change(value: string): void {
    if (quantity === value || quantityLocked) return;
    initialQuantity.current = false;
    setError('');
    if (q?.quoteId) {
      setQuantity(value);
      if (!canceling) void cancelQuote(q.quoteId);
      return;
    }
    setPreview(undefined);
    setQuantity(value);
  }

  async function fixPrice(): Promise<void> {
    if (!preview || !q || q.quoteId || q.code || !valid || busy || canceling || actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setError('');
    guardFix();
    const dispatched = performance.now();
    const requestId = crypto.randomUUID();
    try {
      const quote = await source.trading.issueQuote(id, side, quantity, requestId, new AbortController().signal);
      setPreview(previewState(quote, dispatched));
      setNow(performance.now());
    } catch (requestFailure: unknown) {
      try {
        const active = await source.trading.activeQuote(id, new AbortController().signal);
        if (active) {
          if (active.marketId !== id) {
            setError('Активная котировка относится к другому рынку. Откройте её из списка рынков.');
          } else if (active.side !== side) {
            void navigate('/asset/' + active.marketId + '/' + active.side, {replace: true});
          } else {
            setPreview(previewState(active, dispatched));
            if (active.quantity !== quantity) {
              setError('Есть котировка на ' + active.quantity + ' акций. Отмените её, чтобы выбрать другое количество.');
            }
            setNow(performance.now());
          }
        } else setError(requestError(requestFailure));
      } catch {
        setError(requestError(requestFailure));
      }
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  async function submit(): Promise<void> {
    if (!canSubmit || !q?.quoteId || actionLock.current) return;
    const checkedAt = performance.now();
    if (checkedAt >= (preview?.until ?? 0)) {
      setNow(checkedAt);
      return;
    }
    actionLock.current = true;
    setBusy(true);
    setError('');
    try {
      if (q.marketId !== id || q.side !== side || q.quantity !== quantity) {
        setError('Котировка относится к другим условиям. Отмените её и получите новый расчёт.');
        return;
      }
      const result = await source.trade({quote: q, allowSlippage: false});
      if (result.kind !== 'trade') return;
      if (result.receipt) {
        void navigate('/trades/' + result.receipt.id, {replace: true});
        return;
      }
      if (result.code === 'quote_expired') {
        setPreview({quote: q, until: 0});
        return;
      }
      setError(rejection[result.code ?? ''] ?? 'Сделка не выполнена. Проверьте новый расчёт.');
      setPreview(undefined);
      setAttempt((value: number): number => value + 1);
    } catch (requestFailure: unknown) {
      if (!source.trading.unresolved) {
        if (requestFailure instanceof ApiError && requestFailure.code === 'quote_expired') {
          setPreview({quote: q, until: 0});
          return;
        }
        setError(requestError(requestFailure));
        setPreview(undefined);
        setAttempt((value: number): number => value + 1);
      }
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  function retryPreview(): void {
    setPreview(undefined);
    setError('');
    setAttempt((value: number): number => value + 1);
  }
  const availableShares = q?.code === 'insufficient_shares' && q.positionQuantity !== '0' && q.positionQuantity !== quantity
    ? q.positionQuantity : undefined;
  const canFix = Boolean(q && !q.code && !q.quoteId && valid && q.quantity === quantity && !busy && !canceling && !fixingGuard);
  const canSubmit = Boolean(q?.quoteId && !expired && !q.agent && q.quantity === quantity && !busy && !canceling && !unknown && !fixingGuard);

  return <section className={styles.trade} aria-labelledby="trade-title">
    <div className={styles.body + ' ' + styles.order}>
      <h1 id="trade-title">{buying ? 'Покупка' : 'Продажа'} {q?.ticker ?? 'акций'}</h1>
      <div className={styles.quantity}>
        <label htmlFor={input}>Количество акций</label>
        <div className={ui.stepper} style={{inlineSize: '100%', gridTemplateColumns: '48px minmax(0, 1fr) 48px'}}>
          <button type="button" aria-label="Уменьшить количество" disabled={quantityLocked || !valid || quantity === '1'}
            onClick={(): void => change(String(BigInt(quantity) - 1n))}><Icon name="minus" size={22} /></button>
          <input id={input} inputMode="numeric" value={quantity} disabled={quantityLocked} aria-invalid={!valid}
            onChange={(event): void => change(event.currentTarget.value)} />
          <button type="button" aria-label="Увеличить количество" disabled={quantityLocked || quantity === '9223372036854775807'}
            onClick={(): void => change(valid ? String(BigInt(quantity) + 1n) : '1')}><Icon name="plus" size={22} /></button>
        </div>
      </div>
      {valid && !unknown && q && !q.code && !q.quoteId && <p role="note" className={styles.caption}>
        Цена пока не зафиксирована. На подтверждение будет 3 секунды.
      </p>}
      {!valid ? <p role="alert">Введите целое число акций больше нуля.</p> :
        unknown ? <>
          <p role="alert">{error || 'Результат сделки пока неизвестен. Не отправляйте её повторно.'}</p>
          <div className={styles.action}>
            <Button busy={busy} onClick={(): void => source.showTradeRecovery(true)}>Проверить результат</Button>
            <Button disabled={busy} variant="secondary" onClick={(): void => {void navigate('/portfolio');}}>В портфель</Button>
          </div>
        </> : !preview ? <p role="status">Получаем расчёт…</p> : <>
          {preview.message && <p className={styles.reprice} role="alert">{preview.message}</p>}
          {error && <p className={styles.reprice} role="alert">{error}</p>}
          {q && q.priceMinor !== '0' && <Calculation quote={q} activeHold={Boolean(q.quoteId) && !expired} />}
          {q?.deadline && <p className={styles.caption}>Продажи до {new Date(q.deadline).toLocaleString('ru-RU')}</p>}
          {q?.code && <p className={styles.loss} role="alert">{quoteMessage(q)}</p>}
          {canceling && <p className={styles.pending} role="status">Отменяем фиксацию цены…</p>}
          <div className={styles.action} ref={confirmation}>
            {q?.quoteId && !canceling && !busy && <p className={styles.quoteTimer} role="status">
              {expired ? 'Срок фиксации истёк. Зафиксируйте цену заново.' : `Цена зафиксирована. Осталось ${remaining} с.`}
            </p>}
            {availableShares && <Button disabled={busy || canceling} variant="secondary"
              onClick={(): void => change(availableShares)}>Указать {availableShares} шт.</Button>}
            {expired && !busy && !canceling ? <Button key="recalculate" onClick={retryPreview}>Вернуться к расчёту</Button>
              : preview.message && !q ? <Button onClick={retryPreview}>Повторить расчёт</Button> : q?.quoteId ? <>
              {q.agent ? <Button variant="secondary" disabled={busy || canceling}
                onClick={(): void => {void navigate('/integrations/mcp');}}>К поручениям</Button> : <Button key="fixed" busy={busy} disabled={!canSubmit} onClick={(): void => {void submit();}}>
                {busy ? (buying ? 'Покупаем…' : 'Продаём…') : buying ? 'Подтвердить покупку' : 'Подтвердить продажу'}
              </Button>}
              {!q.agent && <Button disabled={busy || canceling} variant="secondary" onClick={(): void => {void cancelQuote(q.quoteId!);}}>
                Отменить фиксацию
              </Button>}
            </> : <Button busy={busy} disabled={!canFix} onClick={(): void => {void fixPrice();}}>
              {busy ? 'Фиксируем цену…' : 'Зафиксировать цену на 3 секунды'}
            </Button>}
          </div>
          {!expired && <div className={styles.action}>
            <Button disabled={busy || canceling} variant="secondary" onClick={(): void => {void navigate('/portfolio');}}>В портфель</Button>
          </div>}
        </>}
    </div>
  </section>;
}
