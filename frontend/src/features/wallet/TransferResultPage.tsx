import {useEffect, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource} from '../../shared/data/contracts';
import type {Recipient, TransferResult, WalletQuote, WalletReceipt, WalletTerms} from '../../shared/data/wallet-contracts';
import {bc} from '../../shared/data/economy-client';
import {WalletPair, walletName} from './WalletPage';
import {Button} from '../../shared/ui/Button';
import {useScreenBackDisabled} from '../../shared/ui/useScreenBackDisabled';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatTransferBc} from './TransferConfirmation';
import {OperationReceipt} from './OperationReceipt';
import type {TransferDraft} from './TransferConfirmation';
import styles from './TransferExecution.module.css';

export function TransferResultPage({source, backRef}: {source: AppDataSource; backRef: MutableRefObject<(() => void) | undefined>}): ReactElement {
  const {requestId = ''} = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const draft = location.state?.draft as TransferDraft | undefined;
  const [result, setResult] = useState<TransferResult | null | undefined>(location.state?.result as TransferResult | undefined);
  const [recipient, setRecipient] = useState<Recipient | undefined>(draft?.recipient);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState(false);
  useEffect(() => { let active = true; void source.getTransfer(requestId).then((value) => { if (active) setResult((previous) => value?.status === 'rejected' && value.reason === 'storage' && previous?.status === 'unknown' ? previous : value ?? previous ?? null); }); return () => { active = false; }; }, [source, requestId]);
  useScreenBackDisabled(checking);
  const recipientId = result && (result.status === 'confirmed' || result.status === 'unknown') ? result.receipt.input.recipientId : draft?.recipient.id;
  useEffect(() => { if (!recipient && recipientId) void source.findTransferRecipients(recipientId).then((found) => { if (found.ok) setRecipient(found.recipients.find((item) => item.id === recipientId)); }); }, [source, recipient, recipientId]);
  const back = (): void => { if (checking) return; if (location.state?.fromHistory) { void navigate(`/wallet/history${location.state.historySearch ?? ''}`, {replace: true, state: {transition: 'back', origin: location.state.historyOrigin, walletOrigin: location.state.walletOrigin}}); return; } if (result?.status === 'unknown' || result?.status === 'confirmed') { void navigate('/wallet', {replace: true, state: {transferId: requestId, origin: location.state?.walletOrigin}}); return; } if (draft) void navigate('/transfers/new', {replace: true, state: result?.status === 'terms-changed' ? {draft: {...draft, quote: result.quote}, changed: true, walletOrigin: location.state?.walletOrigin} : {draft, walletOrigin: location.state?.walletOrigin}}); else void navigate('/wallet', {replace: true, state: {origin: location.state?.walletOrigin}}); };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const name = recipient ? `${recipient.label} · ${recipient.username}` : recipientId ?? '';
  if (result === undefined) return <div className={styles.page}><h1>Загружаем перевод</h1></div>;
  if (!result) return <div className={styles.page}><h1>Перевод не найден</h1><Button onClick={back}>К балансу</Button></div>;
  if (result.status === 'terms-changed' && draft) {
    const next = {...draft, quote: result.quote};
    return <div className={styles.page}><h1>Комиссия изменилась</h1><div className={styles.termsNotice}><strong>Проверь новый итог</strong><span>Комиссия перевода обновилась. Перевод ещё не отправлен.</span></div>
      <Card className={styles.card ?? ''}><strong>Новые условия</strong><div className={styles.pair}><span>Раньше · {new Intl.NumberFormat('ru-RU').format(draft.quote.feeBps / 100)}%</span><strong>{formatTransferBc(draft.quote.feeMinor)}</strong></div><div className={styles.pair}><span>Теперь · {new Intl.NumberFormat('ru-RU').format(result.quote.feeBps / 100)}%</span><strong>{formatTransferBc(result.quote.feeMinor)}</strong></div><div className={styles.pair}><span>Получатель получит</span><strong>{formatTransferBc(draft.input.amountMinor)}</strong></div><div className={styles.pair}><span>К списанию</span><strong>{formatTransferBc(result.quote.debitMinor)}</strong></div></Card>
      <Button onClick={() => { void navigate('/transfers/new', {replace: true, state: {draft: next, confirm: true, fromChanged: {draft, result}, walletOrigin: location.state?.walletOrigin}}); }}>Проверить перевод</Button><Button variant="secondary" onClick={() => { void navigate('/transfers/new', {replace: true, state: {draft: next, changed: true, walletOrigin: location.state?.walletOrigin}}); }}>Отменить</Button></div>;
  }
  if (result.status === 'confirmed') return <div className={styles.page}><h1>Перевод выполнен</h1><div className={styles.center}><span className={`${styles.symbol} ${styles.success}`}><Icon name="check" size={28} /></span><h2>{formatTransferBc(result.receipt.input.amountMinor)} отправлены</h2><p className={styles.caption}>{name}</p></div><OperationReceipt receipt={result.receipt} recipient={recipient?.kind === 'bot' ? `${recipient.label} · Бот` : name} /><Button onClick={() => void navigate('/wallet', {state: {transferId: requestId, origin: location.state?.walletOrigin}})}>К балансу</Button></div>;
  if (result.status === 'unknown') return <div className={styles.page}><h1>Проверяем перевод</h1><div className={styles.center}><span className={`${styles.symbol} ${styles.neutral}`}><Icon name="help-circle" size={28} /></span><h2>Ответ задерживается</h2><p className={styles.caption}>Перевод мог выполниться. Проверь его статус перед новой отправкой.</p></div><Card className={styles.card ?? ''}><strong>Операция</strong><div className={styles.pair}><span>Номер</span><strong>{result.receipt.number}</strong></div><div className={styles.pair}><span>Получатель</span><strong>{name}</strong></div><div className={styles.pair}><span>Сумма с комиссией</span><strong>{formatTransferBc(result.receipt.debitMinor)}</strong></div></Card>{checkError && <p role="alert" className={styles.caption}>Не удалось проверить статус. Попробуй ещё раз.</p>}<Button busy={checking} onClick={() => { setChecking(true); setCheckError(false); void source.checkTransfer(requestId).then((checked) => { if (checked.status === 'unknown' || checked.status === 'rejected' && checked.reason === 'storage') setCheckError(true); else setResult(checked); }).catch(() => setCheckError(true)).finally(() => setChecking(false)); }}>Проверить статус</Button><Button variant="secondary" onClick={() => void navigate('/wallet/history', {state: {origin: 'wallet', walletOrigin: location.state?.walletOrigin}})}>К истории</Button></div>;
  return <div className={styles.page}><h1>Перевод не выполнен</h1><div className={styles.center}><span className={`${styles.symbol} ${styles.negative}`}><Icon name="x" size={28} /></span><h2>Сумма не списана</h2><p className={styles.caption}>{result.status === 'blocked' ? 'Сначала проверь незавершённую операцию.' : 'reason' in result && result.reason === 'recipient' ? 'Получатель временно не принимает переводы. Проверь данные перед новой попыткой.' : 'Не удалось выполнить перевод. Проверь данные перед новой попыткой.'}</p></div><Card className={styles.card ?? ''}><strong>Операция</strong>{'number' in result && result.number && <div className={styles.pair}><span>Номер</span><strong>{result.number}</strong></div>}<div className={styles.pair}><span>Статус</span><strong>Отклонена</strong></div><div className={styles.pair}><span>Списано</span><strong>0 BC</strong></div><div className={styles.pair}><span>Комиссия</span><strong>0 BC</strong></div></Card><Button onClick={back}>Изменить перевод</Button></div>;
}

export function TransferTerms({terms, refund = false}: {terms: WalletTerms; refund?: boolean}): ReactElement {
  return <>
    <WalletPair label="Отправитель" value={walletName(terms.sender)} />
    <WalletPair label="Получатель" value={walletName(terms.recipient)} />
    <WalletPair label={refund ? 'Списано с бота' : 'Сумма получателю'} value={bc(terms.amountMinor)} />
    <WalletPair label={(refund ? 'Возврат комиссии' : 'Комиссия') + ' · ' + terms.rate.replace('.', ',') + '%'} value={bc(terms.feeMinor)} />
    <WalletPair label={refund ? 'Возвращено игроку' : 'Сумма с комиссией'} value={bc(terms.totalMinor)} />
    {terms.message && <WalletPair label="Сообщение" value={terms.message} />}
  </>;
}

export function QuoteDetails({quote, completed = false}: {quote: WalletQuote; completed?: boolean}): ReactElement {
  return <Card className={styles.card ?? ''}>
    <TransferTerms terms={quote} />
    <WalletPair label={completed ? 'Остаток после операции' : 'Останется доступно'} value={bc(quote.afterMinor)} />
  </Card>;
}

const refusals: Record<string, string> = {
  self_transfer: 'Нельзя перевести средства на тот же кошелёк.',
  invalid_recipient: 'Получатель недоступен.',
  transfer_disabled: 'Переводы временно отключены.',
  transfer_limit: 'Сумма превышает лимит перевода.',
  transfer_budget: 'Исчерпан доступный бюджет переводов.',
  overflow: 'Сумма с комиссией слишком велика.',
  insufficient_funds: 'Недостаточно средств.',
  quote_changed: 'Условия изменились. Нужен новый расчёт.',
};

export function TransferRefusal({quote, code}: {quote: WalletQuote; code: string}): ReactElement {
  return <div className={styles.termsNotice} role="alert">
    <strong>{refusals[code] ?? 'Перевод недоступен.'}</strong>
    {quote.shortfallMinor && <>
      <WalletPair label="Доступно" value={bc(quote.availableMinor)} />
      <WalletPair label="Нужно с комиссией" value={bc(quote.totalMinor)} />
      <span>Не хватает {bc(quote.shortfallMinor)}</span>
    </>}
    <span>Средства не списаны.</span>
  </div>;
}

export function ConnectedTransferResult({receipt, leave}: {
  receipt: WalletReceipt;
  leave: (path: string) => void;
}): ReactElement {
  const {quote, operationId} = receipt;
  const query = quote.sender.kind === 'bot' ? '?botId=' + quote.sender.id : '';
  return <>
    {receipt.status === 'confirmed' ? <>
      <div className={styles.center}>
        <span className={`${styles.symbol} ${styles.success}`}><Icon name="check" size={28} /></span>
        <h1>Перевод выполнен</h1>
        <p>Операция №{operationId} · {new Date(receipt.createdAt).toLocaleString('ru-RU')}</p>
      </div>
      <QuoteDetails quote={quote} completed />
      <Button onClick={(): void => leave('/operations/' + operationId + query)}>Открыть чек</Button>
    </> : <>
      <h1>Перевод не выполнен</h1>
      <TransferRefusal quote={quote} code={receipt.code ?? ''} />
    </>}
    <Button variant="secondary" onClick={(): void => leave('/transfers/new' + query)}>Новый перевод</Button>
    <Button variant="secondary" onClick={(): void => leave('/wallet/history' + query)}>История операций</Button>
    <Button variant="secondary" onClick={(): void => leave('/balance')}>К балансу</Button>
  </>;
}
