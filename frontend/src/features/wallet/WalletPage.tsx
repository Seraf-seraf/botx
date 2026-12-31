import {sameLocalDay} from '../../shared/ui/local-time';
import {useCallback, useEffect, useState} from 'react';
import type {ReactElement, ReactNode} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, WalletPageData, WalletRecipient, WalletRef} from '../../shared/data/contracts';
import type {WalletHistoryItem} from '../../shared/data/wallet-contracts';
import {ApiError, bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import type {PendingDebit} from '../../shared/data/wallet-commands';
import {AppShell} from '../../shared/ui/AppShell';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {Pagination} from '../../shared/ui/Pagination';
import {formatTransferBc as formatBc} from './TransferConfirmation';
import styles from './TransferEntry.module.css';
import historyStyles from './TransferHistoryWallet.module.css';

export function latestConfirmedWalletOperation(snapshot: AppSnapshot): WalletHistoryItem | undefined {
  const latestId = snapshot.operations.find((operation) => snapshot.walletHistory?.some((item) => item.id === operation.id && item.status === 'confirmed'))?.id;
  return snapshot.walletHistory?.find((item) => item.id === latestId);
}

export function WalletPage({snapshot, source}: {snapshot: AppSnapshot; source: AppDataSource}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const latest = latestConfirmedWalletOperation(snapshot);
  const pending = snapshot.walletHistory?.find((item) => item.kind === 'transfer' && item.status === 'unknown');
  return <div className={styles.page}>
    <h1>Баланс</h1>
    {snapshot.transfer?.status === 'error' ? <>
      <div className={styles.center}><span className={`${styles.symbol} ${styles.negative}`}><Icon name="x" /></span><h2>Баланс не загрузился</h2></div>
      <Button onClick={() => { void source.reloadTransfer(); }}>Повторить</Button>
    </> : <>
      <Card className={styles.card ?? ''}><span className={styles.caption}>{pending ? 'Последний подтверждённый баланс' : 'Доступно'}</span><strong className={styles.amount}>{formatBc(snapshot.balance)}</strong>{pending ? <span className={styles.caption}>Обновляется после перевода</span> : <LockedBalance minor={snapshot.transfer?.blockedMinor} className={styles.caption} />}</Card>
      {pending ? <div className={historyStyles.pendingNotice}><strong>Результат ещё неизвестен</strong><span>Проверяем перевод {pending.label === 'maria' ? 'Марии' : pending.label} на {formatBc(pending.amountMinor)}. Номер {pending.number}.</span></div> : latest?.kind === 'transfer' && <><div className={historyStyles.successNotice}><strong>Перевод выполнен</strong><span>{latest.label === 'maria' ? 'Мария' : latest.label} {latest.recipientKind === 'bot' ? 'получил' : 'получила'} {formatBc(latest.amountMinor - (snapshot.operations.find((op) => op.id === latest.id)?.feeMinor ?? 0))}.</span></div><button className={styles.row} type="button" onClick={() => void navigate(`/transfers/${encodeURIComponent(latest.id)}`, {state: {walletOrigin: location.state?.origin}})}><span>Последняя операция <Icon name="chevron-right" /></span><span className={styles.caption}>−{formatBc(latest.amountMinor)} · {latest.label === 'maria' ? 'Марии' : latest.label}</span></button></>}
      <button className={styles.row} type="button" onClick={() => { void navigate('/wallet/history', {state: {origin: 'wallet', walletOrigin: location.state?.origin}}); }}><span>История операций <Icon name="chevron-right" /></span><span className={styles.caption}>{pending ? '1 операция ожидает результата' : latest && snapshot.walletHistory?.length === 1 && sameLocalDay(latest.createdAt, snapshot.now) ? 'Сегодня · 1 операция' : 'Переводы и награды'}</span></button>
      {pending ? <Button onClick={() => void navigate(`/transfers/${encodeURIComponent(pending.id)}`, {state: {walletOrigin: location.state?.origin}})}>Проверить статус</Button> : <Button onClick={() => { void navigate('/transfers/new', {state: {next: Boolean(latest), walletOrigin: location.state?.origin}}); }}>{latest ? 'Новый перевод' : 'Перевести BC'}</Button>}
    </>}
  </div>;
}

export function useWalletHome(): '/wallet' | '/balance' {
  const {state} = useLocation();
  return state?.origin === 'wallet' ? '/wallet' : '/balance';
}

export function balanceLabel(pending: boolean): string {
  return pending ? 'Последний подтверждённый баланс' : 'Доступно';
}

export function LockedBalance({minor, className}: {
  minor: string | number | undefined; className: string | undefined;
}): ReactElement | null {
  if (minor === undefined || minor === 0 || minor === '0') return null;
  return <span className={className}>Заблокировано {typeof minor === 'string' ? bc(minor) : formatBc(minor)}</span>;
}

export function ConnectedWallet({source}: {source: ServerSource}): ReactElement {
  const navigate = useNavigate();
  const {wallet, error} = source.snapshot();
  const pending = source.transfers.pendingTransfer();
  const open = (path: string): void => {void navigate(path, {state: {origin: 'wallet'}});};
  const back = (): void => {
    if (pending) source.showTransferRecovery(true);
    else void navigate('/profile', {replace: true});
  };
  return <WalletScreen back={back}>
    <h1>Баланс</h1>
    {wallet && !error ? (
      <Card className={styles.card ?? ''}>
        <span className={styles.caption}>{balanceLabel(source.balancePending)}</span>
        <strong className={styles.amount}>{bc(wallet.availableMinor)}</strong>
        <LockedBalance minor={wallet.lockedMinor} className={styles.caption} />
      </Card>
    ) : <>
      {error && <p role="alert">{error}</p>}
      <Button variant="secondary" onClick={(): void => {void source.refresh();}}>Обновить баланс</Button>
    </>}
    {pending && <PendingDebitNotice source={source} debit={pending} kind="transfer" />}
    <button className={styles.row} type="button" onClick={(): void => open('/wallet/history')}>
      <span>История операций <Icon name="chevron-right" /></span>
    </button>
    <button className={styles.row} type="button" onClick={(): void => open('/wallet/permissions')}>
      <span>Разрешения ботам <Icon name="chevron-right" /></span>
      <span className={styles.caption}>Лимиты переводов и отзыв доступа</span>
    </button>
    {!pending && <Button onClick={(): void => open('/transfers/new')}>Перевести BC</Button>}
  </WalletScreen>;
}

export function PendingDebitNotice({source, debit, kind}: {
  source: ServerSource;
  debit: PendingDebit;
  kind: 'transfer' | 'reward';
}): ReactElement {
  const check = (): void => {
    if (kind === 'transfer') source.showTransferRecovery(true);
    else source.showPaymentRecovery(true);
  };
  return <div className={historyStyles.pendingNotice}>
    <strong>{kind === 'transfer' ? 'Проверяем перевод' : 'Результат уточняется'}</strong>
    <span>{walletName(debit.recipient)} · {bc(debit.amountMinor)}</span>
    <span>Ответ задерживается. Проверьте статус перед повторной отправкой.</span>
    <Button variant="secondary" onClick={check}>К проверке статуса</Button>
  </div>;
}

const debitTitles = {transfer: 'Проверяем перевод', reward: 'Проверяем награду', payment: 'Проверяем платёж'};

export function PendingDebitDetails({debit, kind, retryable}: {
  debit: PendingDebit;
  kind: keyof typeof debitTitles;
  retryable: boolean;
}): ReactElement {
  const {invoice} = debit;
  return <>
    <h1>{debitTitles[kind]}</h1>
    <div className={styles.center}>
      <Icon name="help-circle" />
      <h2>Результат пока неизвестен</h2>
      <p className={styles.caption}>{retryable
        ? 'Сервер пока не нашёл операцию. Повтор отправит тот же запрос и может списать средства.'
        : 'Проверка статуса не списывает средства.'}</p>
    </div>
    <Card className={styles.card ?? ''}>
      <strong>{invoice?.purpose ?? 'Операция'}</strong>
      {invoice ? <>
        <WalletPair label="Счёт" value={'№' + invoice.id} />
        <WalletPair label="Поставщик" value={'@' + invoice.providerUsername + ' · ' + walletName(debit.recipient)} />
      </> : <WalletPair label="Получатель" value={walletName(debit.recipient)} />}
      {debit.message && <WalletPair label={kind === 'reward' ? 'За что' : 'Сообщение'} value={debit.message} />}
      <WalletPair label="Сумма" value={bc(debit.amountMinor)} />
      {debit.totalMinor && <WalletPair label="Сумма с комиссией" value={bc(debit.totalMinor)} />}
      {debit.sender.kind === 'bot' && <WalletPair label="Источник" value={walletName(debit.sender)} />}
    </Card>
  </>;
}

export function PendingWalletHistory({wallet, reward = false, leave}: {
  wallet: WalletRef | undefined;
  reward?: boolean;
  leave: (path: string) => void;
}): ReactElement | null {
  if (!wallet) return null;
  if (reward && wallet.kind === 'bot') {
    return <Button variant="secondary" onClick={(): void => leave('/owner/bots/' + wallet.id + '/rewards/history')}>
      История наград
    </Button>;
  }
  const history = '/wallet/history' + (wallet.kind === 'bot' ? '?botId=' + wallet.id : '');
  return <Button variant="secondary" onClick={(): void => leave(history)}>История операций</Button>;
}

export function WalletScreen({back, busy = false, children}: {
  back: () => void;
  busy?: boolean;
  children: ReactNode;
}): ReactElement {
  return <AppShell onBack={back} backDisabled={busy}>
    <section className={styles.page} style={{overflowWrap: 'anywhere', gridTemplateColumns: 'minmax(0, 1fr)'}}>
      {children}
    </section>
  </AppShell>;
}

type Read<T> = (signal: AbortSignal) => Promise<T>;

export function walletError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'Недостаточно прав.';
    if (error.status === 404) return 'Данные недоступны для этого аккаунта.';
    if (error.status === 400) return 'Проверьте введённые данные.';
    if (error.status === 413) return 'Слишком большой запрос. Сократите текст и повторите.';
    if (error.status === 409) return 'Запрос уже использован с другими параметрами. Проверьте историю.';
  }
  return 'Не удалось получить данные. Попробуйте ещё раз.';
}

// Never expose the previous request's data while the search, wallet or cursor changes.
export function useWalletData<T>(read: Read<T> | undefined): {
  data: T | undefined;
  loading: boolean;
  notice: ReactElement | null;
  refresh: () => void;
} {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{read: Read<T>; version: number; data?: T; error?: string}>();
  useEffect((): (() => void) | undefined => {
    if (!read) return;
    const controller = new AbortController();
    const {signal} = controller;
    void read(signal).then((data: T): void => {
      if (!signal.aborted) setResult({read, version, data});
    }).catch((error: unknown): void => {
      if (!signal.aborted) setResult({read, version, error: walletError(error)});
    });
    return (): void => controller.abort();
  }, [read, version]);
  const refresh = (): void => setVersion((previous: number): number => previous + 1);
  const current = result?.read === read && result?.version === version ? result : undefined;
  const notice = !read ? null : !current ? <p role="status">Загружаем данные…</p> : current.error ? <>
    <p role="alert">{current.error}</p>
    <Button variant="secondary" onClick={refresh}>Повторить</Button>
  </> : null;
  return {data: current?.data, loading: !!read && !current, notice, refresh};
}

export function walletName(ref: WalletRef): string {
  return (ref.kind === 'bot' ? 'Бот №' : 'Игрок №') + ref.id;
}

export function WalletPair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

export function AmountField({label, value, change, invalid, describedBy}: {
  label: string;
  value: string;
  change: (value: string) => void;
  invalid?: boolean;
  describedBy?: string | undefined;
}): ReactElement {
  return <label className={styles.field}>{label}
    <span className={styles.inputWrap}>
      <input inputMode="decimal" autoComplete="off" placeholder="0,00" value={value}
        aria-invalid={invalid || undefined} aria-describedby={describedBy}
        onChange={(event): void => change(event.target.value)} />
      <span>BC</span>
    </span>
  </label>;
}

export function WalletChooser({source, kind, select}: {
  source: ServerSource;
  kind?: WalletRef['kind'];
  select: (recipient: WalletRecipient) => void;
}): ReactElement {
  const [query, setQuery] = useState('');
  const [lookup, setLookup] = useState({query: '', cursor: ''});
  const read = useCallback((signal: AbortSignal): Promise<WalletPageData<WalletRecipient>> =>
    source.transfers.recipients(lookup.query, lookup.cursor, signal), [source, lookup]);
  const {data, loading, notice} = useWalletData(lookup.query ? read : undefined);
  const matches = data?.items.filter((r: WalletRecipient): boolean => !kind || r.kind === kind);
  return <>
    <form className={styles.page} onSubmit={(event): void => {
      event.preventDefault();
      if (query.trim()) setLookup({query: query.trim(), cursor: ''});
    }}>
      <label className={styles.field}>Username или ID
        <span className={styles.inputWrap}>
          <input value={query} autoComplete="off" autoCapitalize="none" onChange={(event): void => {
            setQuery(event.target.value);
            setLookup({query: '', cursor: ''});
          }} />
        </span>
      </label>
      <Button type="submit" disabled={!query.trim()}>Найти</Button>
    </form>
    {notice}
    <Pagination local cursor={lookup.cursor} next={data?.nextCursor} scope={lookup.query + '/' + (kind ?? '')}
      loading={loading}
      onChange={(cursor: string): void => setLookup({query: lookup.query, cursor})} />
    {matches?.length === 0 && <p role="status">Никого не нашли</p>}
    {matches?.map((r: WalletRecipient): ReactElement =>
      <button key={r.kind + r.id} className={styles.row} type="button" onClick={(): void => select(r)}>
        <span>{r.username ? '@' + r.username : 'Без username'} · {walletName(r)}<Icon name="chevron-right" /></span>
      </button>)}
  </>;
}
