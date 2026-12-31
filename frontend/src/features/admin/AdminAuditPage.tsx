import type {EconomyEvent} from '../../shared/data/economy-client';
import {bc} from '../../shared/data/economy-client';
import {positiveInt64} from '../../shared/data/wire-values';
import {period} from '../dividends/DividendViews';
import type {ServerSource} from '../../shared/data/server-source';
import {useCallback, useState} from 'react';
import {useWalletData} from '../wallet/WalletPage';
import {Button} from '../../shared/ui/Button';
import {Pagination} from '../../shared/ui/Pagination';
import {groups} from './EconomySettingsForm';
import type {ReactElement} from 'react';
import {Link, useLocation, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import {selectAuditEvent, selectAuditEvents} from '../../shared/data/admin-audit';
import type {AuditEvent} from '../../shared/data/admin-contracts';
import type {AppSnapshot} from '../../shared/data/contracts';
import {formatBc} from '../../shared/ui/market';
import {Icon} from '../../shared/ui/Icon';
import styles from './AdminAuditPage.module.css';

function dateTime(time: number): string {
  const date = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'}).format(time);
  const clock = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(time);
  return `${date}, ${clock}`;
}

function amount(value: string | number | undefined): string {
  return typeof value === 'number' ? formatBc(value) : '—';
}

function title(event: AuditEvent): string {
  return event.action === 'vote-exclude' ? 'Исключение голоса' : event.action === 'market-delist-start' ? 'Ограничение торгов' : event.action === 'market-delist-finalize' ? 'Завершение делистинга' : event.action === 'market-delist-resume' ? 'Возобновление торгов' : event.action === 'listing-approve' ? 'Одобрение заявки' : event.action === 'listing-reject' ? 'Отклонение заявки' : event.action === 'listing-return' ? 'Возврат заявки на доработку' : event.action === 'publication-moderation' ? 'Модерация публикации' : event.action === 'reserve-setup' ? 'Создание резерва' : event.action === 'adjustment' ? 'Корректировка баланса' : event.action === 'reward-limit' ? 'Изменение лимита наград' : event.action === 'initial-balance' ? 'Изменение стартового баланса' : event.action === 'permission-revoke' ? 'Отзыв разрешения' : event.action === 'emission' ? event.reason : event.action === 'market-status' ? (event.after.status === 'paused' ? 'Приостановка торгов' : 'Возобновление торгов') : 'Изменение торгового лимита';
}

export function AdminAuditPage({snapshot}: {snapshot: AppSnapshot}): ReactElement {
  const {eventId} = useParams();
  const location = useLocation();
  const events = selectAuditEvents(snapshot.admin);
  const event = eventId ? selectAuditEvent(snapshot.admin, eventId) : undefined;
  const back = location.state?.transition === 'back';
  return <section className={`${styles.page} ${back ? styles.back : styles.forward}`}>
    <h1>{eventId ? 'Событие аудита' : 'Аудит'}</h1>
    {snapshot.admin.auditStatus === 'error' ? <p role="alert" className={styles.caption}>Не удалось загрузить историю аудита</p> : !eventId ? <><p className={styles.caption}>Последние события</p>{events.length ? events.map((item) => <Link key={item.id} to={`/admin/audit/${encodeURIComponent(item.id)}`} className={styles.row}>
      <span className={styles.rowTitle}>{title(item)}<Icon name="chevron-right" /></span><span className={styles.meta}><span>№{item.id}</span><time dateTime={new Date(item.time).toISOString()}>{dateTime(item.time)}</time></span>
    </Link>) : <p className={styles.caption}>Событий пока нет</p>}</> : event ? <div className={styles.details}>
      <strong>{event.action === 'emission' ? 'Эмиссия' : 'Событие'} {event.id}</strong>
      <Pair label="Инициатор" value={event.actorName} /><Pair label="Время" value={dateTime(event.time)} /><Pair label="Причина" value={event.reason} />
      {event.action === 'listing-approve' || event.action === 'listing-reject' ? <><Pair label="Заявка" value={event.subject} /><Pair label="Решение" value={event.action === 'listing-approve' ? 'Одобрена' : 'Отклонена'} /></> : event.action === 'listing-return' ? <><Pair label="Заявка" value={event.subject} /><Pair label="Решение" value="Возвращена на доработку" /></> : event.action === 'publication-moderation' ? <><Pair label="Публикация" value={event.subject} /><Pair label="Редакция" value={String(event.before.revisionId ?? '—')} /><Pair label="Решение" value={event.after.decision === 'approve' ? 'Одобрено' : event.after.decision === 'return' ? 'Возвращено' : 'Отклонено'} /></> : event.action === 'adjustment' ? <><Pair label="Отправитель" value="Системный кошелёк" /><Pair label="Получатель" value={event.subject} /><Pair label="Сумма" value={amount(event.after.amountMinor)} /><Pair label="Комиссия" value="0 BC" /><Pair label="Кошелёк после" value={amount(event.after.walletBalanceMinor)} /><Pair label="Баланс получателя после" value={amount(event.after.recipientBalanceMinor)} /><Pair label="BC в обращении" value={amount(event.after.totalSupplyMinor)} /></> : event.action === 'reward-limit' ? <><Pair label="Бот" value={event.subject} /><Pair label="Было" value={amount(event.before.amountMinor)} /><Pair label="Стало" value={amount(event.after.amountMinor)} /></> : event.action === 'initial-balance' || event.action === 'global-trading-limit' ? <><Pair label="Было" value={amount(event.before.amountMinor)} /><Pair label="Стало" value={amount(event.after.amountMinor)} /></> : event.action === 'permission-revoke' ? <><Pair label="Разрешение" value={event.subject} /><Pair label="Было" value="Действует" /><Pair label="Стало" value="Отозвано" /></> : event.action === 'emission' || event.action === 'reserve-setup' ? <><Pair label="Получатель" value={event.subject} /><Pair label="Выпущено" value={amount(event.after.amountMinor)} /><Pair label="Кошелёк после" value={amount(event.after.walletBalanceMinor)} />{event.after.totalSupplyMinor !== undefined && <Pair label="BC в обращении" value={amount(event.after.totalSupplyMinor)} />}</> : event.action === 'vote-exclude' ? <><Pair label="Рынок" value={event.subject} /><Pair label="Оценка" value={String(event.before.value)} /></> : event.action.startsWith('market-delist-') ? <><Pair label="Рынок" value={event.subject} /><Pair label="Статус" value={event.after.status === 'delisted' ? 'Исключён' : event.after.status === 'sell-only' ? 'Только продажи' : 'Активен'} /></> : event.action === 'market-status' ? <><Pair label="Рынок" value={event.subject} /><Pair label="Было" value={event.before.status === 'active' ? 'Активен' : 'Приостановлен'} /><Pair label="Стало" value={event.after.status === 'active' ? 'Активен' : 'Приостановлен'} /></> : <><Pair label="Рынок" value={event.subject} /><Pair label="Было" value={amount(event.before.limitMinor)} /><Pair label="Стало" value={amount(event.after.limitMinor)} /></>}
      <Pair label="Результат" value={event.result === 'completed' ? 'Выполнено' : 'Сохранено'} />
    </div> : <p className={styles.caption}>Событие не найдено</p>}
  </section>;
}

function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

const names: Record<string, string> = {
  settings: 'Настройки',
  adjust: 'Корректировка',
  reserve: 'Начальный резерв',
  issuance: 'Эмиссия BC',
};
export function operationAuditPath(kind: string, operationId: string): string {
  const base = kind === 'adjust' ? '/admin/adjustments' :
    kind === 'reserve' ? '/admin/settings/reserve' : '/admin/economy/mint';
  return base + '/' + encodeURIComponent(operationId);
}
function isBotSettings(event: EconomyEvent): boolean {
  return event.kind === 'settings' && positiveInt64(event.parameters?.botId);
}

function eventName(event: EconomyEvent): string {
  return isBotSettings(event) ? 'Настройки дивидендов' : names[event.kind] ?? 'Операция';
}

function AuditInitiator({event}: {event: EconomyEvent}): ReactElement {
  if (positiveInt64(event.actorBotId)) return <Pair label="Инициатор" value={'Бот №' + event.actorBotId} />;
  return <Pair label={isBotSettings(event) ? 'Инициатор' : 'Администратор'}
    value={event.actorId ? '№' + event.actorId : 'Не указан'} />;
}

function dividendValue(value?: string): string {
  if (!value) return 'По умолчанию';
  if (value === 'true') return 'Включено';
  if (value === 'false') return 'Выключено';
  return value.replace('.', ',');
}

function EventDetail({event}: {event: EconomyEvent}): ReactElement {
  const {result: r, parameters: p} = event;
  const botSettings = isBotSettings(event);
  const requestedOnly = botSettings && r.status === 'rejected';
  const rejection = botSettings ? (r.code === 'stale' ? 'Отказ (данные изменились)' : 'Отказ') :
    'Отказ (' + r.code + ')';
  const before = Array.isArray(r.before) ? undefined : r.before;
  const after = Array.isArray(r.after) ? undefined : r.after;
  const balances = Array.isArray(r.before) ? r.before : [];
  const changed = [...Object.keys(p.values ?? {}), ...(p.clear ?? [])];
  return <div className={styles.details}>
    <strong>{eventName(event)} · №{event.id}</strong>
    <AuditInitiator event={event} />
    {botSettings && event.actorBotId !== p.botId && <Pair label="Бот" value={'№' + p.botId} />}
    {botSettings && typeof p.expectedDividendDay === 'string' &&
      <Pair label={requestedOnly ? 'Дата в запросе' : 'Дата действия'} value={period(p.expectedDividendDay)} />}
    <Pair label="Время" value={new Date(event.createdAt).toLocaleString('ru-RU')} />
    <Pair label="Причина" value={event.reason} />
    <Pair label="Результат" value={r.status === 'confirmed' ? 'Выполнено' : rejection} />
    <Pair label="Версия настроек" value={String(r.revision)} />
    {p.target && <>
      <Pair label="Получатель" value={p.target === 'system' ? 'Резерв' : (p.target === 'user' ? 'Игрок №' : 'Бот №') + p.ownerId} />
      <Pair label="Сумма" value={bc(p.amountMinor!)} />
    </>}
    {requestedOnly && changed.length > 0 && <strong>Запрошенные значения</strong>}
    {changed.map((key: string): ReactElement => {
      const field = Object.values(groups).map((group) => group.fields).flat().find((field) => field[0] === key);
      const show = botSettings ? dividendValue : (value?: string): string => !value ? 'Не задано' : key.endsWith('Minor') ? bc(value) :
        value === 'true' ? 'Разрешено' : value === 'false' ? 'Запрещено' : value;
      return <Pair key={key} label={field?.[1] ?? (botSettings ? 'Параметр дивидендов' : key)}
        value={requestedOnly ? show(p.values?.[key]) : show(before?.[key]) + ' → ' + show(after?.[key] ?? p.values?.[key])} />;
    })}
    {Array.isArray(r.after) && r.after.map((balance) => {
      const previous = balances.find((item) => item.walletId === balance.walletId);
      const value = previous ? bc(previous.availableMinor) + ' → ' + bc(balance.availableMinor) : bc(balance.availableMinor);
      return <Pair key={balance.walletId} label={'Кошелёк №' + balance.walletId} value={value} />;
    })}
    {r.operationId && r.feeMinor && <Pair label="Комиссия" value={bc(r.feeMinor)} />}
    {r.operationId && <Pair label={'Операция №' + r.operationId} value={bc(r.amountMinor)} />}
  </div>;
}

function RecordedReceipt({event}: {event: EconomyEvent}): ReactElement {
  const {result, parameters} = event;
  const amountMinor = parameters.amountMinor ?? result.amountMinor;
  const amount = amountMinor ? bc(amountMinor) : undefined;
  return <>
    <h1>Операция №{result.operationId} выполнена</h1>
    <div className={styles.details}>
      <strong>Квитанция</strong>
      {amount && <Pair label={names[event.kind] ?? 'Операция'} value={amount} />}
      {result.feeMinor && <Pair label="Комиссия" value={bc(result.feeMinor)} />}
      {parameters.target && parameters.target !== 'system' &&
        <Pair label={parameters.target === 'bot' ? 'Бот' : 'Игрок'} value={'№' + parameters.ownerId} />}
      {Array.isArray(result.after) && result.after.map((balance) =>
        <Pair key={balance.walletId} label={'Кошелёк №' + balance.walletId} value={bc(balance.availableMinor)} />)}
      <AuditInitiator event={event} />
      <Pair label="Причина" value={event.reason} />
      <Pair label="Время" value={new Date(result.createdAt ?? event.createdAt).toLocaleString('ru-RU')} />
    </div>
  </>;
}

export function AuditDetail({source, eventId, operationId, fromReceipt}: {
  source: ServerSource;
  eventId?: string;
  operationId?: string;
  fromReceipt?: {reserveAfterMinor: string; supplyAfterMinor: string};
}): ReactElement {
  const navigate = useNavigate();
  const {state} = useLocation();
  const [params, setParams] = useSearchParams();
  const read = useCallback(async (signal: AbortSignal): Promise<EconomyEvent | null> => {
    const path = '/admin/economy/audit';
    if (eventId) return source.api.request<EconomyEvent>(path + '/' + encodeURIComponent(eventId), 'GET', undefined, {signal});
    const page = await source.api.request<{items: EconomyEvent[]}>(path + '?operationId=' + encodeURIComponent(operationId ?? ''), 'GET', undefined, {signal});
    return page.items.find((event) => event.result.operationId === operationId) ?? null;
  }, [source, eventId, operationId]);
  const {data: event, notice} = useWalletData(read);
  const financial = event?.result.status === 'confirmed' && Boolean(event.result.operationId);
  const showReceipt = !fromReceipt && financial && params.get('view') === 'receipt';
  const openReceipt = (): void => {
    if (fromReceipt) void navigate(-1);
    else void setParams({view: 'receipt'}, {state: {...state, fromAuditEvent: true}});
  };
  return <section className={styles.page}>
    {notice}
    {event === null && <p>Нет записей</p>}
    {event && (showReceipt ? <>
      <RecordedReceipt event={event} />
      <Button onClick={(): void => {
        if (state?.fromAuditEvent) void navigate(-1);
        else void setParams({}, {replace: true});
      }}>
        К событию аудита
      </Button>
    </> : <>
      <h1>Событие аудита</h1>
      <EventDetail event={event} />
      {fromReceipt && <div className={styles.details}>
        <Pair label="Системный кошелёк после операции" value={bc(fromReceipt.reserveAfterMinor)} />
        <Pair label="BC в обращении" value={bc(fromReceipt.supplyAfterMinor)} />
      </div>}
      {financial && <Button onClick={openReceipt}>К квитанции</Button>}
    </>)}
  </section>;
}

const auditPageSize = 20;

export function ConnectedAudit({source}: {source: ServerSource}): ReactElement {
  const {eventId, operationId} = useParams();
  const {state} = useLocation();
  const [cursor, setCursor] = useState('');
  const read = useCallback(async (signal: AbortSignal): Promise<EconomyEvent[]> => {
    const query = cursor ? '?cursor=' + cursor : '';
    const page = await source.api.request<{items: EconomyEvent[]}>('/admin/economy/audit' + query, 'GET', undefined, {signal});
    return page.items;
  }, [source, cursor]);
  const {data, loading, notice} = useWalletData(!operationId && (!eventId || state?.fromAuditList) ? read : undefined);
  if (eventId) return <AuditDetail source={source} eventId={eventId} />;
  if (operationId) return <AuditDetail source={source} operationId={operationId} />;
  const items = data ?? [];
  const next = data?.length === auditPageSize ? data.at(-1)?.id : undefined;
  return (
    <div className={styles.page}>
      <h1>Журнал аудита</h1>
      <Pagination local cursor={cursor} next={next} onChange={setCursor}
        loading={loading} scope="audit" />
      {data && !items.length && <p>Нет записей</p>}
      {items.map((e) => (
        <Link className={styles.row} key={e.id} to={'/admin/audit/' + e.id} state={{fromAuditList: true}}>
          <strong>{eventName(e)} · №{e.id}</strong>
          {isBotSettings(e) && <span>Бот №{e.parameters.botId}{e.actorBotId === e.parameters.botId && ' запросил изменение'}</span>}
          {e.reason && <span>{e.reason}</span>}
          <span className={styles.meta}>
            <time dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleString('ru-RU')}</time>
            <span>{e.result.status === 'confirmed' ? 'Выполнено' : 'Отказ'}</span>
          </span>
        </Link>
      ))}
      {notice}
    </div>
  );
}
