import {useCallback, useEffect, useId, useRef, useState} from 'react';
import type {ReactElement} from 'react';
import {MAX_FEE_BPS} from '../../shared/data/contracts';
import type {AppSnapshot, OperationResult, PaymentRequest, PaymentResult, PendingFinancialOperation, WalletRecipient} from '../../shared/data/contracts';
import {useNavigate} from 'react-router-dom';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {minorUnits, trimWalletText} from '../../shared/data/wallet-values';
import {positiveInt64 as validId} from '../../shared/data/wire-values';
import {AmountField, useWalletData, WalletChooser, walletError, walletName, WalletPair, WalletScreen} from '../wallet/WalletPage';
import fields from '../wallet/TransferEntry.module.css';
import type {BotBalance, Invoice, PaymentOutcome, WalletResult} from '../../shared/data/wallet-contracts';
import {Button} from '../../shared/ui/Button';
import {useRepeatPressGuard} from '../../shared/ui/useRepeatPressGuard';
import {Card} from '../../shared/ui/Card';
import {Feedback} from '../../shared/ui/Feedback';
import {Icon} from '../../shared/ui/Icon';
import {Sheet} from '../../shared/ui/Sheet';
import {formatBc} from '../../shared/ui/market';
import {useInvoiceExpired} from './useInvoiceExpired';
import styles from './PaymentPage.module.css';

function money(amount: number): string { return formatBc(amount).replace(/,(\d) BC$/, ',$10 BC'); }

interface PaymentProps {
  request?: PaymentRequest | undefined;
  snapshot: AppSnapshot;
  onPay(id: string, requestId: string, total: number): Promise<PaymentResult>;
  onCancel(id: string): Promise<PaymentResult>;
  onCheck(requestId: string): Promise<PaymentResult>;
  onCheckTrade(id: string): Promise<OperationResult>;
  onCheckWallet(id: string): Promise<WalletResult>;
  onDone(): void;
  onPendingChange(pending: boolean): void;
  onConfirmationChange?(open: boolean): void;
}

export function PaymentPage({request, snapshot, onPay, onCancel, onCheck, onCheckTrade, onCheckWallet, onDone, onPendingChange, onConfirmationChange}: PaymentProps): ReactElement {
  const headingId = useId();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [blocker, setBlocker] = useState<PendingFinancialOperation>();
  const active = useRef(false);
  const requestId = useRef<string | undefined>(undefined);
  const fee = request ? Math.round(request.amount * snapshot.fees.serviceBps / MAX_FEE_BPS) : 0;
  const total = request ? request.amount + fee : 0;
  const status = pending ? 'pending' : request?.status;

  useEffect(() => () => onConfirmationChange?.(false), [onConfirmationChange]);

  function setConfirmation(open: boolean): void {
    setConfirming(open);
    onConfirmationChange?.(open);
  }

  async function run(action: () => Promise<PaymentResult>): Promise<void> {
    if (active.current) return;
    active.current = true;
    setPending(true);
    onPendingChange(true);
    setError('');
    setConfirmation(false);
    let result: PaymentResult;
    try { result = await action(); }
    catch { result = {ok: false, reason: 'storage'}; }
    active.current = false;
    setPending(false);
    onPendingChange(false);
    if (!result.ok && result.reason === 'blocked') {
      setBlocker(result.blocker);
    } else if (!result.ok && result.reason !== 'unknown') {
      setError(result.reason === 'price-changed' ? 'Сумма изменилась. Проверьте расчёт и подтвердите платёж снова.' :
        result.reason === 'funds' ? 'Недостаточно средств для оплаты.' :
          result.reason === 'storage' ? 'Не удалось сохранить платёж. Попробуйте ещё раз.' : 'Запрос недействителен.');
      if (result.reason === 'price-changed') requestId.current = undefined;
    }
  }

  async function checkBlocker(): Promise<void> {
    if (!blocker || active.current) return;
    active.current = true;
    setPending(true);
    onPendingChange(true);
    setError('');
    try {
      const result = blocker.kind === 'trade' ? await onCheckTrade(blocker.id) : blocker.kind === 'payment' ? await onCheck(blocker.id) : await onCheckWallet(blocker.id);
      if (result.ok) setBlocker(undefined);
      else setError('Не удалось проверить предыдущую операцию. Попробуйте ещё раз.');
    } catch {
      setError('Не удалось проверить предыдущую операцию. Попробуйте ещё раз.');
    } finally {
      active.current = false;
      setPending(false);
      onPendingChange(false);
    }
  }

  function pay(): void {
    if (!request || active.current) return;
    requestId.current ??= crypto.randomUUID();
    void run(() => onPay(request.id, requestId.current ?? '', total));
  }

  if (!request) return <div className={styles.page}><h1>Запрос не найден</h1><Feedback title="Проверьте ссылку на оплату." /><Button onClick={onDone}>К балансу</Button></div>;

  return (
    <div className={styles.page} data-status={status} aria-live="polite">
      {status === 'open' && <>
        <div><h1>Запрос на оплату</h1><p className={styles.caption}>{request.recipient}</p></div>
        <Card className={styles.card ?? ''}><h2>{request.serviceName}</h2><dl>
          <div><dt>Стоимость</dt><dd>{money(request.amount)}</dd></div>
          <div><dt>Комиссия ({snapshot.fees.serviceBps / 100}%)</dt><dd>{money(fee)}</dd></div>
          <div><dt>К списанию</dt><dd>{money(total)}</dd></div>
          <div><dt>Доступно</dt><dd>{money(snapshot.balance)}</dd></div>
        </dl></Card>
        <div className={styles.note}><strong>Разовый платёж</strong><p>Оплата проводится только после подтверждения. Доступ к кошельку не выдаётся.</p></div>
        {error && <Feedback title={error} />}
        {blocker && <><Feedback title="Сначала проверьте предыдущую операцию" description="Её результат пока не подтверждён." /><Button onClick={() => void checkBlocker()}>Проверить предыдущую операцию</Button></>}
        <Button disabled={snapshot.balance < total || Boolean(blocker)} onClick={() => setConfirmation(true)}>Оплатить {money(total)}</Button>
        {snapshot.balance < total && <Feedback title="Недостаточно средств для оплаты." />}
        <Button variant="secondary" onClick={() => { void run(() => onCancel(request.id)); }}>Отказаться</Button>
      </>}
      {status === 'pending' && <>
        <div><h1>Выполняем платёж</h1><p className={styles.caption}>{request.recipient}</p></div>
        <Card className={styles.card ?? ''}><dl><div><dt>К списанию</dt><dd>{money(request.total ?? total)}</dd></div><div><dt>Статус</dt><dd className={styles.warning}>Ожидаем ответ</dd></div></dl></Card>
        <div className={styles.note}><strong>Не отправляйте повторно</strong><p>Статус платежа проверяется по тому же запросу.</p></div>
        <Button busy>Оплачиваем...</Button>
      </>}
      {status === 'unknown' && <>
        <div><h1>Проверяем платёж</h1><p className={styles.caption}>{request.recipient}</p></div>
        <div className={styles.note}><strong className={styles.warning}>Нет подтверждения</strong><p>Не оплачивайте повторно. Проверим результат исходного запроса.</p></div>
        <Card className={styles.amount ?? ''}><strong>{money(request.total ?? total)}</strong><p>Списание пока не подтверждено.</p></Card>
        {error && <Feedback title={error} />}
        <Button onClick={() => { if (request.requestId) void run(() => onCheck(request.requestId ?? '')); }}>Проверить статус</Button>
      </>}
      {status === 'paid' && <>
        <div className={styles.resultIcon}><Icon name="check" /></div><h1>Платёж выполнен</h1>
        <p className={styles.resultCaption}>Бот получает уведомление о завершённой операции.</p>
        <Card className={styles.card ?? ''}><dl><div><dt>Получатель</dt><dd>{request.recipient}</dd></div><div><dt>Списано</dt><dd>{money(request.total ?? total)}</dd></div><div><dt>Остаток</dt><dd>{money(request.balanceAfter ?? snapshot.balance)}</dd></div></dl></Card>
        <Button onClick={onDone}>Готово</Button>
      </>}
      {status === 'canceled' && <>
        <div className={`${styles.resultIcon} ${styles.neutral}`}><Icon name="help-circle" /></div><h1>Платёж отменён</h1>
        <p className={styles.resultCaption}>Средства не списаны. Для оплаты нужен новый действующий запрос.</p>
        <Card className={styles.card ?? ''}><dl><div><dt>Статус</dt><dd>Отменён</dd></div></dl></Card><Button onClick={onDone}>Готово</Button>
      </>}
      {status === 'expired' && <><div><h1>Запрос недействителен</h1><p className={styles.caption}>Срок оплаты истёк или запрос отозван.</p></div>
        <div className={styles.note}><strong className={styles.warning}>Средства не списаны</strong><p>Откройте бота и запросите новую оплату.</p></div><Button onClick={onDone}>Закрыть</Button></>}
      {confirming && <Sheet headingId={headingId} topTitle="Подтверждение" onClose={() => setConfirmation(false)}>
        <div className={styles.confirm}><h2 id={headingId}>Подтвердите оплату</h2><p>{request.recipient} · {money(total)}</p>
          <Button onClick={pay}>Подтвердить {money(total)}</Button><Button variant="secondary" onClick={() => setConfirmation(false)}>Отмена</Button></div>
      </Sheet>}
    </div>
  );
}

const paymentErrors: Record<string, string> = {
  invalid_payer: 'Проверьте плательщика.',
  invalid_expiry: 'Укажите новый срок действия счёта.',
  payment_disabled: 'Оплата услуг временно отключена.',
  payment_paid: 'Счёт уже оплачен.',
  payment_canceled: 'Счёт отменён.',
  payment_expired: 'Срок действия истёк.',
  stale: 'Счёт изменился. Проверьте обновлённые условия.',
  quote_changed: 'Условия изменились. Проверьте новый расчёт.',
  insufficient_funds: 'Недостаточно средств.',
  overflow: 'Сумма с комиссией слишком велика.',
};

function invoiceMessage(code?: string): string {
  return paymentErrors[code ?? ''] ?? 'Счёт недоступен. Проверьте данные.';
}

function invoiceLink(id: string): string {
  return window.location.origin + window.location.pathname + '#/payments/' + id;
}

export function OpenInvoicePage(): ReactElement {
  const navigate = useNavigate();
  const [input, setInput] = useState('');
  const text = input.trim();
  const prefix = invoiceLink('');
  const id = text.startsWith(prefix) ? text.slice(prefix.length) : text.replace(/^№\s*/, '');
  const valid = validId(id);
  return <WalletScreen back={(): void => {void navigate('/balance', {replace: true});}}>
    <h1>Открыть счёт</h1>
    <form className={fields.page} onSubmit={(event): void => {
      event.preventDefault();
      if (valid) void navigate('/payments/' + id, {replace: true});
    }}>
      <label className={fields.field}>Номер или ссылка на счёт
        <span className={fields.inputWrap}>
          <input value={input} autoComplete="off" onChange={(event): void => setInput(event.target.value)} />
        </span>
      </label>
      {text && !valid && <p role="alert">Укажите номер счёта или ссылку из этого приложения BOTX.</p>}
      <Button type="submit" disabled={!valid}>Проверить счёт</Button>
    </form>
  </WalletScreen>;
}

function InvoiceLink({id, open}: {id: string; open: () => void}): ReactElement {
  return <>
    <label className={fields.field}>Ссылка для плательщика
      <span className={fields.inputWrap}>
        <input readOnly value={invoiceLink(id)} onFocus={(event): void => event.target.select()} />
      </span>
    </label>
    <Button onClick={open}>Открыть счёт</Button>
  </>;
}

export function ConnectedInvoiceForm({source, botId}: {source: ServerSource; botId: string}): ReactElement {
  const navigate = useNavigate();
  const [payer, setPayer] = useState<WalletRecipient>();
  const [amount, setAmount] = useState('');
  const [purpose, setPurpose] = useState('');
  const [minutes, setMinutes] = useState('60');
  const [result, setResult] = useState<PaymentOutcome>();
  const [error, setError] = useState('');
  const busy = Boolean(source.snapshot().paymentBusy);
  const read = useCallback((signal: AbortSignal): Promise<BotBalance> => source.transfers.bot(botId, signal), [source, botId]);
  const {data, notice} = useWalletData(read);
  const leave = (path: string): void => {void navigate(path, {replace: true});};
  const back = (): void => leave('/owner/bots/' + botId + '/wallet');
  const amountMinor = minorUnits(amount);
  const ownWallet = payer?.kind === 'bot' && payer.id === botId;
  const validTime = /^[1-9]\d{0,8}$/.test(minutes);
  const valid = data && payer && !ownWallet && amountMinor && trimWalletText(purpose) && validTime;
  const create = async (): Promise<void> => {
    if (!valid || !amountMinor || !payer || busy) return;
    const expiresAt = new Date(Date.now() + Number(minutes) * 60000).toISOString();
    try {
      const outcome = await source.payment({kind: 'payment_create', botId, amountMinor, expiresAt,
        purpose, payer: {kind: payer.kind, id: payer.id}});
      if (outcome.status === 'confirmed') setResult(outcome);
      else setError(invoiceMessage(outcome.code));
    } catch (failure: unknown) {
      setError(walletError(failure));
    }
  };

  if (result) return <WalletScreen back={back}><ConnectedPaymentResult result={result} leave={leave} /></WalletScreen>;
  return <WalletScreen back={back} busy={busy}>
    <h1>Новый счёт</h1>
    {notice}
    {data && (busy ? <p role="status">Выставляем счёт…</p> : <>
      <p className={styles.caption}>Получатель · @{data.username}</p>
      <strong>Плательщик</strong>
      {payer ? <button className={fields.row} type="button" onClick={(): void => setPayer(undefined)}>
        <span>{payer.username && '@' + payer.username + ' · '}{walletName(payer)}</span>
        <span className={styles.caption}>Изменить плательщика</span>
      </button> : <WalletChooser source={source} select={setPayer} />}
      {ownWallet && <p role="alert">Выберите другой кошелёк для оплаты.</p>}
      <label className={fields.field}>Назначение
        <span className={fields.inputWrap}>
          <input value={purpose} onChange={(event): void => setPurpose(event.target.value)} />
        </span>
      </label>
      <AmountField label="Сумма" value={amount} change={setAmount} />
      {amount && !amountMinor && <p role="alert">Укажите положительную сумму с точностью до 0,01 BC.</p>}
      <label className={fields.field}>Срок действия, минут
        <span className={fields.inputWrap}>
          <input inputMode="numeric" value={minutes} onChange={(event): void => setMinutes(event.target.value)} />
        </span>
      </label>
      {!validTime && <p role="alert">Введите число минут от 1 до 999 999 999.</p>}
      <p className={styles.note}>Плательщик увидит комиссию и подтвердит разовую оплату при открытии счёта.</p>
      {error && <p role="alert">{error}</p>}
      <Button disabled={!valid} onClick={(): void => {void create();}}>Создать счёт</Button>
    </>)}
  </WalletScreen>;
}

function InvoiceDetails({invoice}: {invoice: Invoice}): ReactElement {
  const {quote, status} = invoice;
  const refunded = status === 'refunded';
  const terms = status === 'paid' || refunded ? invoice : quote;
  return <Card className={styles.card ?? ''}>
    <strong>{invoice.purpose}</strong>
    <WalletPair label="Счёт" value={'№' + invoice.id} />
    <WalletPair label="Поставщик" value={'@' + invoice.providerUsername + ' · Бот №' + invoice.providerBotId} />
    <WalletPair label="Плательщик" value={walletName(invoice.payer)} />
    <WalletPair label="Стоимость" value={bc(invoice.amountMinor)} />
    {status === 'open' && <WalletPair label="Оплатить до" value={new Date(invoice.expiresAt).toLocaleString('ru-RU')} />}
    {terms?.rate && terms.totalMinor !== '0' && <>
      <WalletPair label={'Комиссия · ' + terms.rate.replace('.', ',') + '%'} value={bc(terms.feeMinor)} />
      <WalletPair label={refunded ? 'Возвращено игроку' : status === 'paid' ? 'Списано' : 'К оплате'} value={bc(terms.totalMinor)} />
    </>}
    {quote && !quote.code && <>
      <WalletPair label="Доступно" value={bc(quote.availableMinor)} />
      <WalletPair label="Останется" value={bc(quote.afterMinor)} />
    </>}
    {!refunded && invoice.balanceAfterMinor !== undefined &&
      <WalletPair label="Остаток после операции" value={bc(invoice.balanceAfterMinor)} />}
    {invoice.operationId && <WalletPair label={refunded ? 'Оплата' : 'Операция'} value={'№' + invoice.operationId} />}
    {invoice.refundOperationId && <WalletPair label="Возврат" value={'№' + invoice.refundOperationId} />}
  </Card>;
}

function receiptPath(operationId: string, payer: Invoice['payer']): string {
  return '/operations/' + operationId + (payer.kind === 'bot' ? '?botId=' + payer.id : '');
}

export function ConnectedPaymentResult({result, leave}: {
  result: PaymentOutcome;
  leave: (path: string) => void;
}): ReactElement {
  if (result.status === 'rejected') {
    const id = 'payment' in result ? result.payment.id : result.quote.paymentId;
    return <>
      <h1>Запрос отклонён</h1>
      <p role="alert">{invoiceMessage(result.code)}</p>
      {id && id !== '0' && <Button onClick={(): void => leave('/payments/' + id)}>Проверить счёт</Button>}
      <Button variant="secondary" onClick={(): void => leave('/balance')}>К балансу</Button>
    </>;
  }
  if ('payment' in result) {
    const {payment} = result;
    return <>
      <h1>{result.kind === 'payment_create' ? 'Счёт выставлен' : 'Счёт отменён'}</h1>
      <InvoiceDetails invoice={payment} />
      {result.kind === 'payment_create' && <>
        <p className={styles.note}>Передайте номер или ссылку плательщику. В приложении BOTX он может открыть счёт с экрана баланса.</p>
        <InvoiceLink id={payment.id} open={(): void => leave('/payments/' + payment.id)} />
      </>}
      <Button variant="secondary" onClick={(): void => leave('/balance')}>К балансу</Button>
    </>;
  }
  const {quote} = result;
  return <>
    <span className={styles.resultIcon}><Icon name="check" size={28} /></span>
    <h1>Услуга оплачена</h1>
    <Card className={styles.card ?? ''}>
      <strong>{quote.message}</strong>
      <WalletPair label="Счёт" value={'№' + quote.paymentId} />
      <WalletPair label="Плательщик" value={walletName(quote.sender)} />
      <WalletPair label="Поставщик" value={walletName(quote.recipient)} />
      <WalletPair label="Стоимость" value={bc(quote.amountMinor)} />
      <WalletPair label="Комиссия" value={bc(quote.feeMinor)} />
      <WalletPair label="Списано" value={bc(quote.totalMinor)} />
      <WalletPair label="Остаток после операции" value={bc(quote.afterMinor)} />
      <WalletPair label="Операция" value={'№' + result.operationId} />
    </Card>
    <Button onClick={(): void => leave(receiptPath(result.operationId!, quote.sender))}>Открыть чек</Button>
    <Button variant="secondary" onClick={(): void => leave('/balance')}>К балансу</Button>
  </>;
}

const invoiceTitles = {
  open: 'Оплата услуги', paid: 'Услуга оплачена', refunded: 'Платёж возвращён',
  canceled: 'Счёт отменён', expired: 'Срок действия истёк', '': 'Счёт',
};

export function ConnectedPaymentPage({source, paymentId}: {source: ServerSource; paymentId: string}): ReactElement {
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<'payment' | 'payment_cancel'>();
  const [guarded, guard] = useRepeatPressGuard();
  const [error, setError] = useState('');
  const [result, setResult] = useState<PaymentOutcome>();
  const busy = Boolean(source.snapshot().paymentBusy);
  const read = useCallback((signal: AbortSignal): Promise<Invoice> =>
    source.payments.invoice(paymentId, signal), [source, paymentId]);
  const {data, notice, refresh} = useWalletData(read);
  const expired = useInvoiceExpired(data?.status === 'open' ? data.expiresAt : undefined);
  const checkedExpiry = useRef('');
  useEffect((): void => {
    if (!expired || !data || busy || result || checkedExpiry.current === data.expiresAt) return;
    checkedExpiry.current = data.expiresAt;
    setConfirm(undefined);
    refresh();
  }, [expired, data, busy, result, refresh]);
  const leave = (path: string): void => {
    if (path.startsWith('/operations/')) void navigate(path, {state: {fromWallet: true}});
    else void navigate(path, {replace: true});
  };
  const back = (): void => {
    if (confirm && !result) setConfirm(undefined);
    else leave('/balance');
  };
  const submit = async (): Promise<void> => {
    if (!confirm || !data || busy || guarded) return;
    if (data.status !== 'open' || Date.parse(data.expiresAt) <= Date.now()) {
      checkedExpiry.current = data.expiresAt;
      setConfirm(undefined);
      refresh();
      return;
    }
    try {
      const outcome = await source.payment({kind: confirm, invoice: data});
      if (outcome.status === 'confirmed') {
        setResult(outcome);
        return;
      }
      setError(invoiceMessage(outcome.code));
    } catch (failure: unknown) {
      setError(walletError(failure));
    }
    setConfirm(undefined);
    refresh();
  };

  if (result) return <WalletScreen back={back}><ConnectedPaymentResult result={result} leave={leave} /></WalletScreen>;
  const paying = confirm === 'payment';
  const open = data?.status === 'open' && !expired;
  const quote = data?.quote;
  const receiptId = data?.refundOperationId ?? data?.operationId;
  return <WalletScreen back={back} busy={busy}>
    {notice}
    {data && <>
      <h1>{expired ? invoiceTitles.expired : open && confirm ? paying ? 'Проверьте оплату' : 'Отменить счёт?' : invoiceTitles[data.status]}</h1>
      <InvoiceDetails invoice={data} />
      {expired ? <>
        <Button variant="secondary" onClick={refresh}>Обновить</Button>
        <Button variant="secondary" onClick={(): void => leave('/balance')}>К балансу</Button>
      </> : open && source.payments.unresolved && !busy ? <>
        <p>Перед новой командой проверьте результат предыдущей операции.</p>
        <Button onClick={(): void => source.showPaymentRecovery(true)}>Проверить статус</Button>
        <Button variant="secondary" onClick={refresh}>Обновить</Button>
      </> : open && confirm ? <>
        <p className={styles.note}>{paying ? 'Разовая оплата не даёт боту права на другие списания.' :
          'После отмены оплатить этот счёт будет нельзя.'}</p>
        <Button busy={busy} disabled={guarded} onClick={(): void => {void submit();}}>{paying ? 'Подтвердить оплату' : 'Подтвердить отмену'}</Button>
        <Button variant="secondary" disabled={busy || guarded} onClick={back}>Вернуться к счёту</Button>
      </> : open ? <>
        {error && <p role="alert">{error}</p>}
        {!quote ? <p className={styles.note}>Ожидаем подтверждения плательщика.</p> : quote.code ? <>
          <p role="alert">{invoiceMessage(quote.code)}</p>
          {quote.shortfallMinor && <p>Не хватает {bc(quote.shortfallMinor)}</p>}
        </> : <Button onClick={(event): void => {guard(event); setConfirm('payment');}}>Оплатить</Button>}
        <Button variant="secondary" onClick={(event): void => {guard(event); setConfirm('payment_cancel');}}>Отменить счёт</Button>
        <Button variant="secondary" onClick={(): void => {setError(''); refresh();}}>Обновить</Button>
      </> : <>
        {receiptId ? <Button onClick={(): void => leave(receiptPath(receiptId,
          data.balanceAfterMinor !== undefined ? data.payer : {kind: 'bot', id: data.providerBotId}))}>
          {data.refundOperationId ? 'Открыть чек возврата' : 'Открыть чек'}
        </Button> : <p className={styles.note}>Средства не списаны.</p>}
        <Button variant="secondary" onClick={back}>К балансу</Button>
      </>}
    </>}
  </WalletScreen>;
}
