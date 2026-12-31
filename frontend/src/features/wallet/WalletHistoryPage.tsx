import {period} from '../dividends/DividendViews';
import {bc} from '../../shared/data/economy-client';
import {useCallback, useLayoutEffect} from 'react';
import type {WalletEntry} from '../../shared/data/wallet-contracts';
import type {ServerSource} from '../../shared/data/server-source';
import {Card} from '../../shared/ui/Card';
import {PendingDebitNotice, useWalletData, useWalletHome, WalletPair, WalletScreen, walletName} from './WalletPage';
import {TransferTerms} from './TransferResultPage';
import type {ReactElement} from 'react';
import {Link, useLocation, useNavigate, useSearchParams} from 'react-router-dom';
import type {AppSnapshot, WalletPageData} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Icon} from '../../shared/ui/Icon';
import {Pagination} from '../../shared/ui/Pagination';
import {formatTransferBc as formatBc} from './TransferConfirmation';
import styles from './TransferHistoryWallet.module.css';

export function WalletHistoryPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const filter = params.get('filter') === 'transfers' || params.get('filter') === 'rewards' ? params.get('filter') : 'all';
  const history = snapshot.walletHistory ?? [];
  const items = history.filter((item) => filter === 'all' || (filter === 'transfers' ? item.kind === 'transfer' : item.kind === 'reward'));
  const select = (value: string): void => { const next = new URLSearchParams(params); if (value === 'all') next.delete('filter'); else next.set('filter', value); setParams(next, {replace: true, state: location.state}); };
  return <div className={styles.page}>
    <h1>История операций</h1>
    {history.length > 0 && <div className={styles.filters} aria-label="Фильтр операций">{[['all', 'Все'], ['transfers', 'Переводы'], ['rewards', 'Награды']].map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => select(value!)}>{label}</button>)}</div>}
    {history.length === 0 ? <div className={styles.empty}><span className={styles.emptyIcon}><Icon name="briefcase" /></span><h2>Сегодня операций нет</h2><p>Новые переводы и награды появятся здесь.</p><Button onClick={() => void navigate('/wallet', {state: {origin: location.state?.walletOrigin ?? (location.state?.origin === 'balance' ? 'balance' : undefined)}})}>К балансу</Button></div> : items.length === 0 ? <div className={styles.empty}><span className={styles.emptyIcon}><Icon name="briefcase" /></span><h2>{filter === 'rewards' ? 'Наград пока нет' : 'Переводов пока нет'}</h2><p>{filter === 'rewards' ? 'За выбранный период награды не поступали.' : 'За выбранный период переводов не было.'}</p><Button onClick={() => select('all')}>Показать все операции</Button></div> : <>
      {items.map((item, index) => { const date = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'}).format(item.createdAt); const prior = items[index - 1]; const priorDate = prior ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'}).format(prior.createdAt) : ''; const time = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(item.createdAt); const title = item.kind === 'transfer' ? `${item.label === 'maria' ? 'Марии' : item.label} · ${item.status === 'confirmed' ? '−' : ''}${formatBc(item.amountMinor)}` : `Награда от ${item.label} · +${formatBc(item.amountMinor)}`; return <div key={item.id} className={styles.group}>{date !== priorDate && item.status === 'confirmed' && <p className={styles.caption}>{date}</p>}<button type="button" className={styles.row} onClick={() => void navigate(item.kind === 'transfer' ? `/transfers/${encodeURIComponent(item.id)}` : `/operations/${encodeURIComponent(item.id)}`, {state: {historySearch: location.search, historyOrigin: location.state?.origin, walletOrigin: location.state?.walletOrigin ?? (location.state?.origin === 'balance' ? 'balance' : undefined), fromHistory: true}})}><span>{title}<Icon name="chevron-right" /></span><span className={styles.caption}>{item.status === 'unknown' ? `Проверяем результат · ${item.number}` : item.kind === 'transfer' ? `Перевод · Выполнен · ${time}` : `${item.description} · ${time}`}</span></button></div>; })}
      {history.length === 1 && history[0]?.status === 'confirmed' && <p className={styles.caption}>Показаны операции за сегодня</p>}
    </>}
  </div>;
}

const historyLabels: Record<string, string> = {
  grant: 'Стартовое начисление', issuance: 'Эмиссия', adjust: 'Корректировка',
  buy: 'Покупка акций', sell: 'Продажа или выкуп акций', transfer: 'Перевод', reward: 'Награда', payment: 'Оплата услуги',
  refund: 'Возврат', dividend: 'Дивиденды',
};

const historyScroll = new WeakMap<ServerSource, {key: string; top: number}>();

function WalletEntries({source, botId, kind, direction}: {
  source: ServerSource;
  botId: string;
  kind: string;
  direction: string;
}): ReactElement {
  const navigate = useNavigate();
  const {key, search} = useLocation();
  const [params] = useSearchParams();
  const cursor = params.get('cursor') ?? '';
  const read = useCallback((signal: AbortSignal): Promise<WalletPageData<WalletEntry>> =>
    source.transfers.history(botId, kind, direction, cursor, signal), [source, botId, kind, direction, cursor]);
  const {data, loading, notice} = useWalletData(read);
  useLayoutEffect((): (() => void) | undefined => {
    const main = document.getElementById('main-content');
    if (!data || !main) return;
    const saved = historyScroll.get(source);
    if (saved?.key === key) main.scrollTop = saved.top;
    return (): void => {
      historyScroll.set(source, {key, top: main.scrollTop});
    };
  }, [source, key, data]);
  const pending = (!kind || kind === 'transfer') && (!direction || direction === 'outgoing')
    ? source.transfers.pendingTransfer(botId) : undefined;
  return <>
    {pending && <PendingDebitNotice source={source} debit={pending} kind="transfer" />}
    <Pagination next={data?.nextCursor} scope={botId + '/' + kind + '/' + direction} loading={loading} />
    {data && !data.items.length && !pending && <p>Операций пока нет</p>}
    {data?.items.map((item: WalletEntry): ReactElement => {
      const label = historyLabels[item.kind] ?? 'Операция';
      const title = label + ' · №' + item.operationId;
      const incoming = !item.amountMinor.startsWith('-');
      const amount = (incoming ? '+' : '') + bc(item.amountMinor);
      const time = new Date(item.createdAt).toLocaleString('ru-RU');
      const trade = item.kind === 'buy' || item.kind === 'sell';
      const hasReceipt = item.transfer || item.dividend || trade;
      const details = item.transfer
        ? (incoming ? 'Отправитель' : 'Получатель') + ' · ' + walletName(incoming ? item.transfer.sender : item.transfer.recipient)
        : 'Остаток ' + bc(item.afterMinor);
      const row = <>
        <span>{title}{hasReceipt && <Icon name="chevron-right" />}</span>
        <span>{amount} · {details}</span>
        {item.dividend && <span>{item.dividend.ticker} · за {period(item.dividend.day)}</span>}
        <small className={styles.caption}>{time}{item.refundOperationId && ' · Возврат №' + item.refundOperationId}</small>
      </>;
      if (!hasReceipt) return <div key={item.operationId} className={styles.row}>{row}</div>;
      if (trade) return <Link key={item.operationId} className={styles.row}
        to={'/trades?operationId=' + item.operationId} state={{fromTrading: true}}
        aria-label={'Мой чек по операции №' + item.operationId}
        aria-description={`${label}, ${amount}, ${details}, ${time}`}>{row}</Link>;
      const to = '/operations/' + item.operationId + search;
      const state = {fromWallet: true, fromWalletHistory: true};
      if (item.dividend) return <Link key={item.operationId} className={styles.row} to={to} state={state}>{row}</Link>;
      return <button type="button" key={item.operationId} className={styles.row}
        onClick={(): void => {void navigate(to, {state});}}>{row}</button>;
    })}
    {notice}
  </>;
}

const kinds = [['', 'Все'], ['transfer', 'Переводы'], ['payment', 'Оплаты'], ['refund', 'Возвраты'], ['reward', 'Награды'], ['dividend', 'Дивиденды']] as const;
const directions = [['', 'Оба'], ['incoming', 'Входящие'], ['outgoing', 'Исходящие']] as const;

export function ConnectedHistory({source, botId}: {source: ServerSource; botId: string}): ReactElement {
  const navigate = useNavigate();
  const walletHome = useWalletHome();
  const {state} = useLocation();
  const [params, setParams] = useSearchParams();
  const kind = params.get('kind') ?? '';
  const direction = params.get('direction') ?? '';
  const select = (name: string, value: string): void => {
    if (value === (params.get(name) ?? '')) return;
    const next = new URLSearchParams(params);
    next.delete('cursor');
    if (value) next.set(name, value);
    else next.delete(name);
    void setParams(next, {replace: true, state: {...state, pagination: undefined}});
  };
  return <WalletScreen back={(): void => {void navigate(botId ? '/owner/bots/' + botId + '/wallet' : walletHome);}}>
    <h1>История операций</h1>
    {botId && <p>Кошелёк бота №{botId}</p>}
    <div className={styles.filters} role="group" aria-label="Вид операции">
      {kinds.filter(([key]) => !botId || key !== 'dividend').map(([key, label]): ReactElement => <button key={key} type="button" aria-pressed={kind === key}
        onClick={(): void => select('kind', key)}>{label}</button>)}
    </div>
    <div className={styles.filters} role="group" aria-label="Направление">
      {directions.map(([key, label]): ReactElement => <button key={key} type="button" aria-pressed={direction === key}
        onClick={(): void => select('direction', key)}>{label}</button>)}
    </div>
    <WalletEntries key={kind + '/' + direction + '/' + botId} source={source} botId={botId} kind={kind} direction={direction} />
  </WalletScreen>;
}

export function ConnectedOperation({source, operationId, botId}: {
  source: ServerSource;
  operationId: string;
  botId: string;
}): ReactElement {
  const navigate = useNavigate();
  const {state, search} = useLocation();
  const read = useCallback((signal: AbortSignal): Promise<WalletEntry> =>
    source.transfers.receipt(operationId, botId, signal), [source, operationId, botId]);
  const {data, notice} = useWalletData(read);
  const terms = data?.transfer;
  const relatedId = data?.originalOperationId ?? data?.refundOperationId;
  const rewards = botId && data?.kind === 'reward' ? '/owner/bots/' + botId + '/rewards' : undefined;
  const history = (): void => {
    if (state?.fromWalletHistory) void navigate(-1);
    else void navigate('/wallet/history' + search, {replace: true});
  };
  const back = (): void => {
    if (state?.fromWallet) void navigate(-1);
    else if (rewards) void navigate(rewards, {replace: true});
    else history();
  };
  return <WalletScreen back={back}>
    {notice}
    {data && <>
      <h1>Чек №{data.operationId}</h1>
      <h2>{historyLabels[data.kind] ?? 'Операция'}</h2>
      <p className={styles.caption}>{new Date(data.createdAt).toLocaleString('ru-RU')}</p>
      <Card className={styles.group ?? ''}>
        {terms && <>
          <TransferTerms terms={terms} refund={data.kind === 'refund'} />
          <WalletPair label="Инициатор" value={(terms.initiator === 'bot' ? 'Бот' : terms.initiator === 'owner' ?
            'Владелец бота' : 'Игрок') + ' №' + terms.initiatorId} />
          {terms.paymentId && <WalletPair label="Счёт" value={'№' + terms.paymentId} />}
        </>}
        {data.dividend && <>
          <WalletPair label="Акция" value={data.dividend.ticker} />
          <WalletPair label="За сутки" value={period(data.dividend.day)} />
          <WalletPair label="Базовая часть" value={bc(data.dividend.baseMinor)} />
          <WalletPair label="Бонус" value={bc(data.dividend.bonusMinor)} />
        </>}
        <WalletPair label="Изменение баланса" value={bc(data.amountMinor)} />
        <WalletPair label="Остаток после операции" value={bc(data.afterMinor)} />
      </Card>
      {relatedId && <Button onClick={(): void => {void navigate('/operations/' + relatedId + search, {replace: true, state});}}>
        {data.originalOperationId ? 'Исходный чек №' : 'Чек возврата №'}{relatedId}
      </Button>}
      {rewards && <Button onClick={(): void => {void navigate(rewards, {replace: true});}}>К наградам</Button>}
      <Button onClick={history}>История операций</Button>
    </>}
    <Button variant="secondary" onClick={(): void => {void navigate('/balance');}}>К балансу</Button>
  </WalletScreen>;
}
