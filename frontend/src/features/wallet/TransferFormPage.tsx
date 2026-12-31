import {useCallback, useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import {formatTransferBc, TransferConfirmation} from './TransferConfirmation';
import type {TransferDraft} from './TransferConfirmation';
import type {AppDataSource, AppSnapshot, WalletRecipient} from '../../shared/data/contracts';
import type {BotBalance, Recipient, TransferPreviewResult, TransferResult, WalletQuote, WalletReceipt} from '../../shared/data/wallet-contracts';
import {parseTransferAmount} from '../../shared/data/wallet-operations';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {minorUnits} from '../../shared/data/wallet-values';
import {AmountField, LockedBalance, WalletChooser, WalletScreen, balanceLabel, useWalletData, useWalletHome, walletError, walletName} from './WalletPage';
import {ConnectedTransferResult, QuoteDetails, TransferRefusal} from './TransferResultPage';
import {Button} from '../../shared/ui/Button';
import {useRepeatPressGuard} from '../../shared/ui/useRepeatPressGuard';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {RecipientPicker} from './RecipientPicker';
import styles from './TransferEntry.module.css';

const PROCESSING_DISPLAY_MS = 350;

export function TransferFormPage({source, snapshot, backRef, onPendingChange}: {source: AppDataSource; snapshot: AppSnapshot; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}): ReactElement {
  const navigate = useNavigate();
  useEffect(() => () => onPendingChange(false), [onPendingChange]);
  const location = useLocation();
  const restored = location.state?.draft as TransferDraft | undefined;
  const changedForm = Boolean(location.state?.changed);
  const [confirmation, setConfirmation] = useState<TransferDraft | undefined>(location.state?.confirm ? restored : undefined);
  const [pending, setPending] = useState(false);
  const [pendingResult, setPendingResult] = useState<TransferResult>();
  const submitting = useRef(false);
  const scenario = new URL(window.location.href).searchParams.get('scenario');
  const [query, setQuery] = useState('');
  const [recipient, setRecipient] = useState<Recipient | undefined>(restored?.recipient);
  const [nextRecipients, setNextRecipients] = useState<readonly Recipient[]>([]);
  const next = Boolean(location.state?.next) || Boolean(snapshot.walletHistory?.length);
  const unknown = snapshot.walletHistory?.find((item) => item.kind === 'transfer' && item.status === 'unknown');
  useEffect(() => { let active = true; if (next && query.trim()) void source.findTransferRecipients(query).then((found) => { if (active) setNextRecipients(found.ok ? found.recipients : []); }); return () => { active = false; }; }, [next, query, source]);
  const [unavailable, setUnavailable] = useState(false);
  const [amount, setAmount] = useState(restored ? String(restored.input.amountMinor / 100).replace('.', ',') : scenario === 'transfer-insufficient' ? '4000' : '');
  const [message, setMessage] = useState(restored?.input.message ?? '');
  const [preview, setPreview] = useState<{key: string; result: TransferPreviewResult}>();
  const amountInput = useRef<HTMLInputElement>(null);
  const amountMinor = parseTransferAmount(amount);
  const previewKey = JSON.stringify([recipient?.id, amountMinor, message, snapshot.balance, snapshot.fees, snapshot.transfer]);
  const result = preview?.key === previewKey ? preview.result : undefined;
  useEffect(() => {
    let active = true;
    if (recipient && amountMinor !== null) void source.previewTransfer({recipientId: recipient.id, amountMinor, message}).then((value) => { if (active) setPreview({key: previewKey, result: value}); }).catch(() => { if (active) setPreview({key: previewKey, result: {ok: false, reason: 'storage'}}); });
    return () => { active = false; };
  }, [source, recipient, amountMinor, message, previewKey]);
  useEffect(() => { backRef.current = () => { if (submitting.current) return; if (confirmation) { if (location.state?.fromChanged) void navigate(`/transfers/${encodeURIComponent(location.state.fromChanged.result.requestId)}`, {replace: true, state: {...location.state.fromChanged, walletOrigin: location.state?.walletOrigin}}); else setConfirmation(undefined); return; } if (recipient || unavailable) { setRecipient(undefined); setUnavailable(false); } else void navigate('/wallet', {state: {transition: 'back', origin: location.state?.walletOrigin}}); }; return () => { backRef.current = undefined; }; }, [backRef, navigate, recipient, unavailable, confirmation, location.state]);
  useEffect(() => {
    if (!pending) return;
    window.history.pushState(window.history.state, '', window.location.href);
    const preventBack = (): void => { window.history.forward(); };
    const preventUnload = (event: BeforeUnloadEvent): void => { event.preventDefault(); };
    window.addEventListener('popstate', preventBack);
    window.addEventListener('beforeunload', preventUnload);
    return () => { window.removeEventListener('popstate', preventBack); window.removeEventListener('beforeunload', preventUnload); };
  }, [pending]);
  if (pending && confirmation) return <div className={styles.page}><h1>Отправляем перевод</h1><div className={styles.center}><span className={`${styles.symbol} ${styles.processing}`}><Icon name="history" size={28} /></span><h2>Отправляем {formatBc(confirmation.input.amountMinor)}</h2><p className={styles.caption}>{confirmation.recipient.label} · {confirmation.recipient.username}</p></div><Card className={styles.card ?? ''}><strong>Операция</strong>{pendingResult && (pendingResult.status === 'confirmed' || pendingResult.status === 'unknown') && <div className={styles.pair}><span>Номер</span><strong>{pendingResult.receipt.number}</strong></div>}<div className={styles.pair}><span>Сумма с комиссией</span><strong>{formatTransferBc(confirmation.quote.debitMinor)}</strong></div></Card><Button busy>Отправляем…</Button></div>;
  if (unknown) return <div className={styles.page}><h1>Результат ещё неизвестен</h1><p className={styles.caption}>Проверь перевод {unknown.number} перед новой отправкой.</p><Button onClick={() => void navigate(`/transfers/${encodeURIComponent(unknown.id)}`, {state: {walletOrigin: location.state?.walletOrigin}})}>Проверить статус</Button></div>;
  if (confirmation) return <TransferConfirmation draft={confirmation} changed={Boolean(restored)} onCancel={() => { if (restored) void navigate('/transfers/new', {replace: true, state: {draft: confirmation, changed: true, walletOrigin: location.state?.walletOrigin}}); else setConfirmation(undefined); }} onSubmit={() => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    onPendingChange(true);
    const requestId = crypto.randomUUID();
    const {input, quote} = confirmation;
    const operation = source.sendTransfer({...input, requestId, expectedFeeBps: quote.feeBps, expectedQuoteRevision: quote.quoteRevision});
    void operation.then(setPendingResult).catch(() => {});
    const display = new Promise<void>((resolve) => { window.setTimeout(resolve, PROCESSING_DISPLAY_MS); });
    void Promise.all([operation, display]).then(([transferResult]) => {
      void navigate(`/transfers/${encodeURIComponent(requestId)}`, {replace: true, state: {result: transferResult, draft: confirmation, walletOrigin: location.state?.walletOrigin}});
    }).catch(() => {
      void navigate(`/transfers/${encodeURIComponent(requestId)}`, {replace: true, state: {result: {status: 'rejected', requestId, reason: 'storage'}, draft: confirmation, walletOrigin: location.state?.walletOrigin}});
    });
  }} />;
  if (snapshot.transfer?.actor.kind === 'bot' && snapshot.transfer.permissions.every((item) => item.status !== 'active' || item.grantorWalletId !== 'user' || item.granteeBotId !== (snapshot.transfer?.actor.kind === 'bot' ? snapshot.transfer.actor.botId : ''))) return <div className={styles.page}>
    <h1>Перевод недоступен</h1><div className={styles.center}><span className={styles.symbol}><Icon name="help-circle" /></span><h2>Разрешение отозвано</h2><p className={styles.caption}>У подключения больше нет права отправлять BC от твоего имени.</p></div>
    <Card className={styles.card ?? ''}><strong>Результат</strong><div className={styles.pair}><span>Перевод</span><strong>Не выполнен</strong></div><div className={styles.pair}><span>Списано</span><strong>0 BC</strong></div><div className={styles.pair}><span>Комиссия</span><strong>0 BC</strong></div></Card>
    <Button variant="secondary" onClick={() => { void navigate('/wallet', {state: {origin: location.state?.walletOrigin}}); }}>К балансу</Button>
  </div>;
  if (next && !recipient) return <div className={styles.page}><h1>Новый перевод</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Доступно</span><strong className={styles.amount}>{formatTransferBc(snapshot.balance)}</strong><span className={styles.caption}>После {snapshot.walletHistory?.[0]?.kind === 'reward' ? 'награды' : 'перевода'} {snapshot.walletHistory?.[0]?.number}</span></Card><label className={styles.field}>Username или ID<span className={styles.inputWrap}><input value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" /></span></label>{(query.trim() ? nextRecipients : []).map((item) => <button className={styles.row} key={item.id} type="button" onClick={() => { if (item.available) setRecipient(item); else setUnavailable(true); }}><span>{item.label} · {item.username}</span></button>)}<label className={styles.field}>Получатель получит<span className={styles.inputWrap}><input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /><span>BC</span></span></label><label className={styles.field}>Сообщение · необязательно<span className={styles.inputWrap}><input value={message} onChange={(event) => setMessage(event.target.value)} /></span></label><Button disabled>Продолжить</Button></div>;
  if (unavailable) return <div className={styles.page}><h1>Перевод не выполнен</h1><div className={styles.center}><span className={`${styles.symbol} ${styles.negative}`}><Icon name="x" /></span><h2>Получатель недоступен</h2><p className={styles.caption}>Кошелёк получателя сейчас не принимает переводы.</p></div><Card className={styles.card ?? ''}><strong>Результат</strong><div className={styles.pair}><span>Перевод</span><strong>Не выполнен</strong></div><div className={styles.pair}><span>Списано</span><strong>0 BC</strong></div><div className={styles.pair}><span>Комиссия</span><strong>0 BC</strong></div></Card><Button onClick={() => setUnavailable(false)}>Выбрать другого</Button></div>;
  if (!recipient) return <RecipientPicker source={source} query={query} onQuery={(value) => { setQuery(value); setRecipient(undefined); }} onSelect={(value) => { if (value.available) setRecipient(value); else setUnavailable(true); }} />;
  const funds = result && !result.ok && result.reason === 'funds' ? result : undefined;
  const quote = result?.ok ? result.quote : undefined;
  const invalidAmount = Boolean(amount) && amountMinor === null;
  const zeroAmount = /^0+(?:[.,]0{1,2})?$/.test(amount.trim());
  const feeRate = new Intl.NumberFormat('ru-RU').format(snapshot.fees.transferBps / 100);
  return <div className={styles.page}>
    <h1>Перевод BC</h1>
    <strong>{recipient.label}</strong>
    <p className={styles.caption}>{recipient.kind === 'user' ? 'Пользователь' : 'Бот'} {recipient.username}</p>
    {recipient.kind !== 'bot' && !changedForm && !funds && !invalidAmount && <Card className={styles.card ?? ''}><span className={styles.caption}>Доступно</span><strong className={styles.amount}>{formatBc(snapshot.balance)}</strong><LockedBalance minor={snapshot.transfer?.blockedMinor} className={styles.caption} /></Card>}
    <label className={styles.field}>Получатель получит<span className={styles.inputWrap}><input ref={amountInput} inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /><span className={styles.caption}>BC</span></span></label>
    {invalidAmount && <p role="alert" className={styles.error}>{zeroAmount ? 'Введи сумму больше нуля' : 'Введи сумму с не более чем двумя знаками после запятой'}</p>}
    {funds && <p role="alert" className={styles.error}>Для перевода не хватает {formatBc(funds.shortfallMinor)}</p>}
    {!changedForm && !funds && !invalidAmount && <label className={styles.field}>Сообщение · необязательно<span className={styles.inputWrap}><input value={message} onChange={(event) => setMessage(event.target.value)} /></span></label>}
    {invalidAmount && <div className={styles.notice}><strong>Доступно {formatBc(snapshot.balance)}</strong><span>Комиссия будет показана до подтверждения.</span></div>}
    {quote && <Card className={styles.card ?? ''}><strong>{changedForm ? 'Текущие условия' : 'Расчёт'}</strong>{(changedForm || recipient.kind === 'bot') && <div className={styles.pair}><span>Доступно</span><strong>{formatBc(snapshot.balance)}</strong></div>}<div className={styles.pair}><span>Комиссия · {new Intl.NumberFormat('ru-RU').format(quote.feeBps / 100)}%</span><strong>{formatTransferBc(quote.feeMinor)}</strong></div><div className={styles.pair}><span>К списанию</span><strong>{formatTransferBc(quote.debitMinor)}</strong></div><div className={styles.pair}><span>Останется</span><strong>{formatTransferBc(quote.balanceAfterMinor)}</strong></div></Card>}
    {funds && <Card className={styles.card ?? ''}><strong>Расчёт</strong><div className={styles.pair}><span>Доступно</span><strong>{formatBc(funds.availableMinor)}</strong></div><div className={styles.pair}><span>Комиссия · {feeRate}%</span><strong>{formatBc(funds.requiredMinor - (amountMinor ?? 0))}</strong></div><div className={styles.pair}><span>К списанию</span><strong>{formatBc(funds.requiredMinor)}</strong></div></Card>}
    {result && !result.ok && result.reason !== 'funds' && <p role="alert" className={styles.error}>{result.reason === 'denied' ? 'Разрешение отозвано' : result.reason === 'recipient' ? 'Получатель недоступен' : 'Не удалось рассчитать перевод'}</p>}
    {!funds && <Button disabled={!quote || amountMinor === null} onClick={() => { if (quote && amountMinor !== null) setConfirmation({recipient, input: {recipientId: recipient.id, amountMinor, message}, quote}); }}>Продолжить</Button>}
    {(funds || invalidAmount) && <Button variant={funds ? "primary" : "secondary"} onClick={() => amountInput.current?.focus()}>Изменить сумму</Button>}
  </div>;
}

interface ServerDraft {
  recipient: WalletRecipient;
  amountMinor: string;
  message: string;
}

export function ConnectedTransferForm({source, botId}: {source: ServerSource; botId: string}): ReactElement {
  const navigate = useNavigate();
  const walletHome = useWalletHome();
  const [correction] = useState(source.snapshot().transferCorrection);
  const original = correction?.debit;
  const [recipient, setRecipient] = useState<WalletRecipient | undefined>(
    original && {...original.recipient, username: ''});
  const [amount, setAmount] = useState(original ? bc(original.amountMinor).replace(/\s|BC/g, '') : '');
  const [message, setMessage] = useState(original?.message ?? '');
  useEffect((): void => {
    if (correction) source.showTransferRecovery(false);
  }, [source, correction]);
  const [draft, setDraft] = useState<ServerDraft>();
  const [guarded, guard] = useRepeatPressGuard();
  const [result, setResult] = useState<WalletReceipt>();
  const [error, setError] = useState(correction ? walletError(correction.reason) : '');
  const amountMinor = minorUnits(amount);
  const state = source.snapshot();
  const busy = Boolean(state.transferBusy);
  const readBot = useCallback((signal: AbortSignal): Promise<BotBalance> => source.transfers.bot(botId, signal), [botId, source]);
  const bot = useWalletData(botId ? readBot : undefined);
  const funds = botId ? bot.data : state.wallet;
  const balanceError = !botId && state.error;
  const read = useCallback((signal: AbortSignal): Promise<WalletQuote> => {
    if (!draft) throw Error('missing draft');
    const {id, kind} = draft.recipient;
    return source.transfers.quote({id, kind}, draft.amountMinor, draft.message, botId, signal);
  }, [source, draft, botId]);
  const {data, notice} = useWalletData(draft ? read : undefined);
  const changed = result?.code === 'quote_changed' && result.quote.confirmation && !result.quote.code;
  const quote = changed ? result.quote : data;
  const leave = (path: string): void => {
    if (path === '/transfers/new' + (botId ? '?botId=' + botId : '')) {
      if (botId) bot.refresh();
      setAmount('');
      setMessage('');
      setDraft(undefined);
      setRecipient(undefined);
      setResult(undefined);
      setError('');
    } else void navigate(path, {replace: true});
  };
  const back = (): void => {
    if (busy) return;
    setError('');
    if (result && !changed) leave(walletHome);
    else if (draft) {
      setResult(undefined);
      setDraft(undefined);
    } else if (recipient) setRecipient(undefined);
    else leave(bot.data ? '/owner/bots/' + botId + '/wallet' : walletHome);
  };
  const send = async (): Promise<void> => {
    if (busy || guarded || !quote?.confirmation || quote.code) return;
    setError('');
    try {
      const completed = await source.transfer({kind: 'transfer', quote});
      if ('quote' in completed) setResult(completed);
    } catch (reason: unknown) {
      setError(walletError(reason));
    }
  };

  return <WalletScreen back={back} busy={busy}>
    {busy ? <h1 role="status">Отправляем перевод…</h1> :
      result && !changed ? <ConnectedTransferResult receipt={result} leave={leave} /> :
      draft ? <>
        <h1>{changed ? 'Условия изменились' : 'Подтверждение перевода'}</h1>
        {notice}
        {changed && data && <p className={styles.notice}>
          Средства не списаны. Было {bc(data.totalMinor)} с комиссией {data.rate.replace('.', ',')}%. Проверьте новый расчёт.
        </p>}
        {quote?.code ? <>
          <TransferRefusal quote={quote} code={quote.code} />
          {quote.code === 'self_transfer' ? <Button disabled={guarded} onClick={(): void => {
            back();
            setRecipient(undefined);
          }}>Изменить получателя</Button> : <Button disabled={guarded} onClick={back}>Изменить сумму</Button>}
        </> : quote && <>
          {draft.recipient.username && <strong>@{draft.recipient.username}</strong>}
          <QuoteDetails quote={quote} />
          {error && <p role="alert">{error}</p>}
          <Button disabled={guarded} onClick={(event): void => {guard(event); void send();}}>
            {changed ? 'Подтвердить новые условия' : 'Подтвердить перевод'}
          </Button>
          <Button variant="secondary" disabled={guarded} onClick={back}>Изменить</Button>
        </>}
      </> : <>
        <h1>Новый перевод</h1>
        {error && <>
          <p role="alert">{error}</p>
          <Button onClick={(): void => setError('')}>Изменить</Button>
        </>}
        {bot.notice}
        {balanceError && <>
          <p role="alert">{balanceError}</p>
          <Button onClick={(): void => {void source.refresh();}}>Обновить баланс</Button>
        </>}
        {funds ? <>
          {!balanceError && <Card className={styles.card ?? ''}>
            <span className={styles.caption}>{bot.data ? '@' + bot.data.username + ' · Бот №' + botId : 'Личный кошелёк'}</span>
            <strong className={styles.availableAmount}>
              {balanceLabel(!botId && source.balancePending)} {bc(funds.availableMinor).replace(' BC', '\u00a0BC')}
            </strong>
            <LockedBalance minor={funds.lockedMinor} className={styles.caption} />
          </Card>}
          {recipient ? <>
            <button type="button" className={styles.row} onClick={back}>
              <span>{recipient.username && '@' + recipient.username + ' · '}{walletName(recipient)}</span>
              <span className={styles.caption}>Изменить получателя</span>
            </button>
            <AmountField label="Сумма получателю" value={amount} change={setAmount} />
            {amount && !amountMinor && <p role="alert">Введите положительную сумму до сотых BC.</p>}
            <label className={styles.field}>Сообщение · необязательно
              <span className={styles.inputWrap}><input value={message} onChange={(event): void => setMessage(event.target.value)} /></span>
            </label>
            <Button disabled={!amountMinor} onClick={(event): void => {
              if (!amountMinor) return;
              guard(event);
              setDraft({recipient, amountMinor, message});
            }}>Рассчитать</Button>
          </> : <>
            <h2>Получатель</h2>
            <WalletChooser source={source} select={setRecipient} />
          </>}
        </> : !botId && !balanceError && <p role="status">Обновляем баланс…</p>}
      </>}
  </WalletScreen>;
}
