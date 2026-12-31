import {localSettlementStart} from '../../shared/ui/local-time';
import {useCallback, useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, WalletRecipient} from '../../shared/data/contracts';
import type {Recipient, RewardPreviewResult, RewardPage, WalletReceipt} from '../../shared/data/wallet-contracts';
import {parseTransferAmount} from '../../shared/data/wallet-operations';
import {Button} from '../../shared/ui/Button';
import {useRepeatPressGuard} from '../../shared/ui/useRepeatPressGuard';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {Sheet} from '../../shared/ui/Sheet';
import {RewardPair} from './BotRewardsPage';
import {RewardConfirmation} from './RewardConfirmation';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {minorUnits, trimWalletText, walletFee} from '../../shared/data/wallet-values';
import {positiveInt64} from '../../shared/data/wire-values';
import {AmountField, useWalletData, WalletChooser, walletError, walletName, WalletScreen} from './WalletPage';
import {ConnectedRewardResult} from './RewardResultPage';
import styles from './RewardEntry.module.css';

const REWARD_RESULT_TRANSITION_MS = 220;

type View = 'form' | 'funds' | 'wallet' | 'confirm';
export function RewardFormPage({source, snapshot, botId, backRef, onPendingChange}: {source: AppDataSource; snapshot: AppSnapshot; botId: string; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}): ReactElement {
  const navigate = useNavigate();
  const path = `/owner/bots/${encodeURIComponent(botId)}`;
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const budget = snapshot.reward.budgets[botId];
  const [view, setView] = useState<View>('form');
  const [motion, setMotion] = useState<'forward' | 'back'>('forward');
  const move = (next: View, direction: 'forward' | 'back'): void => { setMotion(direction); setView(next); };
  const scenario = new URL(window.location.href).searchParams.get('scenario');
  const emptyInitial = scenario === 'reward-next' || snapshot.reward.history.some((item) => snapshot.operations.some((operation) => operation.id === item.id));
  const [edited, setEdited] = useState(emptyInitial);
  const [pending, setPending] = useState(false);
  useEffect(() => { onPendingChange(pending); return () => onPendingChange(false); }, [onPendingChange, pending]);
  const [submitError, setSubmitError] = useState('');
  const [operationNumber, setOperationNumber] = useState<string>();
  const transitionTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(transitionTimer.current), []);
  const submitting = useRef(false);
  const requestId = useRef<string | undefined>(undefined);
  const [recipient, setRecipient] = useState<Recipient>();
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<readonly Recipient[]>([]);
  const [searchError, setSearchError] = useState(false);
  const [amount, setAmount] = useState(emptyInitial ? '' : '50');
  const [reason, setReason] = useState(emptyInitial ? '' : 'Завершён командный квест');
  const [result, setResult] = useState<RewardPreviewResult>();
  const [failureAmount, setFailureAmount] = useState(0);
  const [preview, setPreview] = useState<{key: string; value: RewardPreviewResult}>();
  const amountInput = useRef<HTMLInputElement>(null);
  const amountMinor = parseTransferAmount(amount);
  const previewKey = JSON.stringify([botId, recipient?.id, amountMinor, reason, snapshot.reward, snapshot.owner]);
  useEffect(() => {
    if (!recipient || amountMinor === null || !reason.trim()) return;
    let active = true;
    void source.previewReward(botId, recipient.id, amountMinor, reason).then((value) => { if (active) setPreview({key: previewKey, value}); }).catch(() => { if (active) setPreview({key: previewKey, value: {ok: false, reason: 'storage'}}); });
    return () => { active = false; };
  }, [source, botId, recipient, amountMinor, reason, previewKey]);
  const currentPreview = preview?.key === previewKey ? preview.value : undefined;
  useEffect(() => { if (emptyInitial) return; let active = true; void source.findRewardRecipients('seraf').then((found) => { if (active && found.ok) setRecipient(found.recipients.find((item) => item.id === 'seraf')); }); return () => { active = false; }; }, [source, emptyInitial]);
  useEffect(() => { if (!picker) return; let active = true; void source.findRewardRecipients(query).then((found) => { if (active) { setSearchError(!found.ok); setResults(found.ok ? found.recipients : []); } }).catch(() => { if (active) setSearchError(true); }); return () => { active = false; }; }, [picker, query, source]);
  useEffect(() => { backRef.current = () => { if (pending) return; if (picker) { setPicker(false); return; } if (!snapshot.reward.canIssue) { void navigate(path, {state: {transition: 'back'}}); return; } if (view === 'wallet') move('funds', 'back'); else if (view === 'funds') { setEdited(true); setAmount(''); move('form', 'back'); } else if (view !== 'form') move('form', 'back'); else if (edited && result && !result.ok && (result.reason === 'funds')) move(result.reason, 'back'); else void navigate(`${path}/rewards`, {state: {transition: 'back'}}); }; return () => { backRef.current = undefined; }; }, [backRef, navigate, path, picker, view, snapshot.reward.canIssue, edited, result, pending]);
  if (!bot || !budget) return <div className={styles.page}><h1>Бот не найден</h1><Button onClick={() => void navigate(path)}>К боту</Button></div>;
  if (!snapshot.reward.canIssue) return <div className={styles.page}><h1>Выдача недоступна</h1><div className={styles.center}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Нет права выдачи</h2><p className={styles.caption}>Текущий аккаунт не может отправлять награды от имени {bot.name}.</p></div><Button onClick={() => void navigate(path)}>К боту</Button></div>;
  if (view === 'confirm' && recipient && amountMinor !== null) return <RewardConfirmation bot={bot.name} recipient={recipient} amountMinor={amountMinor} reason={reason} budget={budget} pending={pending} operationNumber={operationNumber} error={submitError} onCancel={() => move('form', 'back')} onConfirm={() => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setSubmitError('');
    requestId.current ??= crypto.randomUUID();
    const id = requestId.current;
    void source.grantReward({botId, recipientId: recipient.id, amountMinor, reason, requestId: id}).then((value) => {
      if (value.status === 'confirmed' || value.status === 'unknown') {
        setOperationNumber(value.receipt.number);
        const delayMs = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : REWARD_RESULT_TRANSITION_MS;
        transitionTimer.current = window.setTimeout(() => void navigate(`${path}/rewards/${encodeURIComponent(id)}`, {replace: true, state: {result: value}}), delayMs);
      } else {
        setSubmitError(value.status === 'blocked' ? 'Сначала проверь предыдущую операцию.' : 'Не удалось выдать награду. Проверь данные и попробуй снова.');
        requestId.current = undefined;
        submitting.current = false;
        setPending(false);
      }
    }).catch(() => { setSubmitError('Не удалось выдать награду. Попробуй снова.'); submitting.current = false; setPending(false); });
  }} />;
  const changeAmount = (): void => { setEdited(true); move('form', 'forward'); setAmount(''); window.setTimeout(() => amountInput.current?.focus(), 0); };
  if (view === 'funds' && result && !result.ok && result.reason === 'funds') return <div key={view} className={`${styles.page} ${styles.animated}`} data-motion={motion}><h1>Не хватает BC</h1><div className={styles.center}><span className={styles.symbol}><Icon name="help-circle" size={28} /></span><h2>Награда не выдана</h2><p className={styles.caption}>В кошельке {bot.name} недостаточно средств.</p></div><Card className={styles.card ?? ''}><strong>Расчёт</strong><RewardPair label="Награда" value={formatBc(failureAmount)} /><RewardPair label="Доступно" value={formatBc(result.availableMinor)} /><RewardPair label="Не хватает" value={formatBc(result.shortfallMinor)} /><RewardPair label="Списано" value={formatBc(0)} /></Card><div className={styles.actions}><Button onClick={changeAmount}>Изменить сумму</Button><Button variant="secondary" onClick={() => move('wallet', 'back')}>К кошельку бота</Button></div></div>;
  if (view === 'wallet') return <div key={view} className={`${styles.page} ${styles.animated}`} data-motion={motion}><h1>Награды {bot.name}</h1><Card className={styles.card ?? ''}><span className={styles.caption}>Кошелёк бота</span><strong className={styles.amount}>{formatBc(budget.walletAvailableMinor)}</strong><span className={styles.caption}>Доступно для выдачи наград</span></Card><Card className={styles.card ?? ''}><strong>Награды с {localSettlementStart(budget.dayKey)}</strong><RewardPair label="Выдано" value={formatBc(budget.usedTodayMinor)} /></Card><div className={`${styles.notice} ${styles.warning}`}><strong>На награду {formatBc(failureAmount)} не хватает средств</strong><p>Операция не выполнена. Из кошелька ничего не списано.</p></div><Button onClick={changeAmount}>Изменить сумму</Button></div>;
  const available = <Card className={styles.card ?? ''}><strong>Доступно</strong><RewardPair label="Кошелёк бота" value={formatBc(budget.walletAvailableMinor)} />{!edited && <RewardPair label="Комиссия" value={formatBc(0)} />}</Card>;
  return <div key={view} className={`${styles.page} ${styles.animated}`} data-motion={motion}><h1>{emptyInitial ? 'Новая награда' : `Награда от ${bot.name}`}</h1>{emptyInitial && <p className={styles.caption}>{bot.name}</p>}{edited && available}<div className={styles.field}>Получатель<button className={styles.row} type="button" onClick={() => setPicker(true)}>{recipient ? `${recipient.label} · ${recipient.username}` : 'Выбрать получателя'}</button></div><label className={styles.field}>Сумма награды<span className={styles.input}><input ref={amountInput} inputMode="decimal" value={amount} onChange={(event) => { setAmount(event.target.value); }} /><span className={styles.caption}>BC</span></span></label>{edited && <p className={styles.caption}>Можно выдать до {formatBc(budget.walletAvailableMinor)}</p>}<label className={styles.field}>За что<span className={styles.input}><input value={reason} onChange={(event) => { setReason(event.target.value); }} /></span></label>{!edited && available}{result && !result.ok && result.reason !== 'funds' && <p role="alert" className={styles.error}>{result.reason === 'recipient' ? 'Получатель недоступен' : result.reason === 'denied' ? 'Нет права выдачи' : 'Не удалось проверить награду'}</p>}<div className={styles.actions}><Button disabled={!currentPreview} onClick={() => { if (!currentPreview) return; if (currentPreview.ok) { move('confirm', 'forward'); return; } setResult(currentPreview); setFailureAmount(amountMinor ?? 0); if (currentPreview.reason === 'funds') move(currentPreview.reason, 'forward'); }}>Продолжить</Button></div>{picker && <Sheet headingId="reward-recipient-title" onClose={() => setPicker(false)}><div className={styles.sheet}><h2 id="reward-recipient-title">Выбрать получателя</h2><label className={styles.field}>Имя или username<span className={styles.input}><input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} /></span></label>{searchError ? <p role="alert" className={styles.error}>Не удалось найти получателя</p> : results.map((item) => <button className={styles.row} type="button" key={item.id} disabled={!item.available} onClick={() => { setRecipient(item); setPicker(false); }}>{item.label} · {item.username}</button>)}</div></Sheet>}</div>;
}

export function ConnectedRewardForm({source, botId}: {source: ServerSource; botId: string}): ReactElement {
  const navigate = useNavigate();
  const base = '/owner/bots/' + botId + '/rewards';
  const [recipient, setRecipient] = useState<WalletRecipient>();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [guarded, guard] = useRepeatPressGuard();
  const [receipt, setReceipt] = useState<WalletReceipt>();
  const [error, setError] = useState('');
  const busy = Boolean(source.snapshot().paymentBusy);
  const read = useCallback((signal: AbortSignal): Promise<RewardPage> =>
    source.payments.rewards(botId, '', signal), [source, botId]);
  const {data, notice, refresh} = useWalletData(read);
  const leave = (path: string): void => {void navigate(path, {replace: true});};
  const back = (): void => {
    if (confirm && !receipt) setConfirm(false);
    else leave(base);
  };
  if (receipt) return <WalletScreen back={back}><ConnectedRewardResult receipt={receipt} leave={leave} /></WalletScreen>;
  if (!data || !data.enabled) return <WalletScreen back={back}>
    <h1>Новая награда</h1>
    {notice}
    {data && <>
      <p role="status">Выдача наград временно отключена.</p>
      <Button onClick={refresh}>Обновить</Button>
    </>}
  </WalletScreen>;

  const amountMinor = minorUnits(amount);
  const fee = walletFee(amountMinor ?? '0', data.rewardRate);
  const total = BigInt(amountMinor ?? '0') + BigInt(fee);
  const after = BigInt(data.availableMinor) - total;
  const normalizedReason = trimWalletText(reason);
  const valid = recipient && amountMinor && normalizedReason && positiveInt64(String(total)) && after >= 0n;
  const submit = async (): Promise<void> => {
    if (!confirm || !valid || !recipient || !amountMinor || busy || guarded) return;
    try {
      const result = await source.payment({kind: 'reward', botId, amountMinor, recipientId: recipient.id,
        reason, expectedRate: data.rewardRate});
      if (!('quote' in result)) return;
      if (result.code === 'quote_changed' || result.code === 'insufficient_funds' || result.code === 'reward_disabled') {
        setError(result.code === 'quote_changed' ? 'Комиссия изменилась. Проверьте сумму ещё раз.' :
          'Доступность награды изменилась. Средства не списаны.');
        setConfirm(false);
        refresh();
      } else setReceipt(result);
    } catch (failure: unknown) {
      setError(walletError(failure));
      setConfirm(false);
      refresh();
    }
  };

  return <WalletScreen back={back} busy={busy}>
    <h1>{confirm ? 'Подтверждение награды' : 'Новая награда'}</h1>
    <Card className={styles.card ?? ''}>
      <strong>@{data.username}</strong>
      <RewardPair label="Доступно" value={bc(data.availableMinor)} />
      <RewardPair label={'Выдано с ' + localSettlementStart(data.dayKey)} value={bc(data.todayMinor)} />
    </Card>
    {error && <p role="alert">{error}</p>}
    {confirm && recipient && amountMinor ? <>
      <Card className={styles.card ?? ''}>
        <RewardPair label="Получатель" value={walletName(recipient)} />
        <RewardPair label="За что" value={normalizedReason} />
        <RewardPair label="Награда" value={bc(amountMinor)} />
        <RewardPair label={'Комиссия · ' + data.rewardRate.replace('.', ',') + '%'} value={bc(fee)} />
        <RewardPair label="Спишется у бота" value={bc(String(total))} />
        <RewardPair label="Останется" value={bc(String(after))} />
      </Card>
      <Button busy={busy} disabled={guarded} onClick={(): void => {void submit();}}>Подтвердить награду</Button>
      <Button variant="secondary" disabled={busy || guarded} onClick={back}>Изменить</Button>
    </> : <>
      <strong>Получатель</strong>
      {recipient ? <button className={styles.row} type="button" onClick={(): void => setRecipient(undefined)}>
        <span>{recipient.username && '@' + recipient.username + ' · '}{walletName(recipient)}</span>
        <span className={styles.caption}>Изменить получателя</span>
      </button> : <WalletChooser source={source} kind="user" select={setRecipient} />}
      <AmountField label="Сумма награды" value={amount} change={setAmount} />
      {amount && !amountMinor && <p role="alert">Укажите положительную сумму с точностью до 0,01 BC.</p>}
      <label className={styles.field}>За что
        <span className={styles.input}>
          <input value={reason} onChange={(event): void => setReason(event.target.value)} />
        </span>
      </label>
      {amountMinor && <RewardPair label="Сумма с комиссией" value={bc(String(total))} />}
      {after < 0n && <>
        <p role="alert">Не хватает {bc(String(-after))}</p>
        <Button variant="secondary" onClick={refresh}>Обновить баланс</Button>
      </>}
      <Button disabled={!valid} onClick={(event): void => {guard(event); setError(''); setConfirm(true);}}>Продолжить</Button>
    </>}
  </WalletScreen>;
}
