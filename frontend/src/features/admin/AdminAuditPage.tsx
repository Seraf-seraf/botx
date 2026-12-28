import type {EconomyEvent} from '../../shared/data/economy-client';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import {useCallback, useState} from 'react';
import {useWalletData} from '../wallet/WalletPage';
import {Button} from '../../shared/ui/Button';
import panel from './AdminInitialBalancePage.module.css';
import {groups} from './EconomySettingsForm';
import type {ReactElement} from 'react';
import {Link, useLocation, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import {selectAuditEvent, selectAuditEvents} from '../../shared/data/admin-audit';
import type {AuditEvent} from '../../shared/data/admin-contracts';
import type {AppSnapshot} from '../../shared/data/contracts';
import {formatBc} from '../../shared/ui/market';
import {Card} from '../../shared/ui/Card';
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
      <span className={styles.rowTitle}>{title(item)}<Icon name="chevron-right" /></span><span className={styles.caption}>{item.id} · {dateTime(item.time)}</span>
    </Link>) : <p className={styles.caption}>Событий пока нет</p>}</> : event ? <Card className={styles.details ?? ''}>
      <strong>{event.action === 'emission' ? 'Эмиссия' : 'Событие'} {event.id}</strong>
      <Pair label="Инициатор" value={event.actorName} /><Pair label="Время" value={dateTime(event.time)} /><Pair label="Причина" value={event.reason} />
      {event.action === 'listing-approve' || event.action === 'listing-reject' ? <><Pair label="Заявка" value={event.subject} /><Pair label="Решение" value={event.action === 'listing-approve' ? 'Одобрена' : 'Отклонена'} /></> : event.action === 'listing-return' ? <><Pair label="Заявка" value={event.subject} /><Pair label="Решение" value="Возвращена на доработку" /></> : event.action === 'publication-moderation' ? <><Pair label="Публикация" value={event.subject} /><Pair label="Редакция" value={String(event.before.revisionId ?? '—')} /><Pair label="Решение" value={event.after.decision === 'approve' ? 'Одобрено' : event.after.decision === 'return' ? 'Возвращено' : 'Отклонено'} /></> : event.action === 'adjustment' ? <><Pair label="Отправитель" value="Системный кошелёк" /><Pair label="Получатель" value={event.subject} /><Pair label="Сумма" value={amount(event.after.amountMinor)} /><Pair label="Комиссия" value="0 BC" /><Pair label="Кошелёк после" value={amount(event.after.walletBalanceMinor)} /><Pair label="Баланс получателя после" value={amount(event.after.recipientBalanceMinor)} /><Pair label="BC в обращении" value={amount(event.after.totalSupplyMinor)} /></> : event.action === 'reward-limit' ? <><Pair label="Бот" value={event.subject} /><Pair label="Было" value={amount(event.before.amountMinor)} /><Pair label="Стало" value={amount(event.after.amountMinor)} /></> : event.action === 'initial-balance' || event.action === 'global-trading-limit' ? <><Pair label="Было" value={amount(event.before.amountMinor)} /><Pair label="Стало" value={amount(event.after.amountMinor)} /></> : event.action === 'permission-revoke' ? <><Pair label="Разрешение" value={event.subject} /><Pair label="Было" value="Действует" /><Pair label="Стало" value="Отозвано" /></> : event.action === 'emission' || event.action === 'reserve-setup' ? <><Pair label="Получатель" value={event.subject} /><Pair label="Выпущено" value={amount(event.after.amountMinor)} /><Pair label="Кошелёк после" value={amount(event.after.walletBalanceMinor)} />{event.after.totalSupplyMinor !== undefined && <Pair label="BC в обращении" value={amount(event.after.totalSupplyMinor)} />}</> : event.action === 'vote-exclude' ? <><Pair label="Рынок" value={event.subject} /><Pair label="Оценка" value={String(event.before.value)} /></> : event.action.startsWith('market-delist-') ? <><Pair label="Рынок" value={event.subject} /><Pair label="Статус" value={event.after.status === 'delisted' ? 'Исключён' : event.after.status === 'sell-only' ? 'Только продажи' : 'Активен'} /></> : event.action === 'market-status' ? <><Pair label="Рынок" value={event.subject} /><Pair label="Было" value={event.before.status === 'active' ? 'Активен' : 'Приостановлен'} /><Pair label="Стало" value={event.after.status === 'active' ? 'Активен' : 'Приостановлен'} /></> : <><Pair label="Рынок" value={event.subject} /><Pair label="Было" value={amount(event.before.limitMinor)} /><Pair label="Стало" value={amount(event.after.limitMinor)} /></>}
      <Pair label="Результат" value={event.result === 'completed' ? 'Выполнено' : 'Сохранено'} />
    </Card> : <p className={styles.caption}>Событие не найдено</p>}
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
function EventDetail({event}: {event: EconomyEvent}): ReactElement {
  const {result: r, parameters: p} = event;
  const before = Array.isArray(r.before) ? undefined : r.before;
  const after = Array.isArray(r.after) ? undefined : r.after;
  const balances = Array.isArray(r.before) ? r.before : [];
  const changed = [...Object.keys(p.values ?? {}), ...(p.clear ?? [])];
  return (
    <Card className={panel.card ?? ''}>
      <strong>
        {names[event.kind]} · №{event.id}
      </strong>
      <p>
        Администратор №{event.actorId} · {new Date(event.createdAt).toLocaleString('ru-RU')}
      </p>
      <p>Причина · {event.reason}</p>
      <p>{r.status === 'confirmed' ? 'Выполнено' : 'Отказ · ' + r.code}</p>
      <p>Версия настроек · {r.revision}</p>
      {p.target && (
        <p>
          {p.target === 'system' ? 'Резерв' : (p.target === 'user' ? 'Игрок №' : 'Бот №') + p.ownerId} ·{' '}
          {bc(p.amountMinor!)}
        </p>
      )}
      {changed.map((key) => {
        const field = Object.values(groups)
          .map((group) => group.fields)
          .flat()
          .find((f) => f[0] === key);
        const show = (v?: string): string =>
          !v
            ? 'Не задано'
            : key.endsWith('Minor')
              ? bc(v)
              : v === 'true'
                ? 'Разрешено'
                : v === 'false'
                  ? 'Запрещено'
                  : v;
        return (
          <p key={key}>
            {field?.[1] ?? key} · {show(before?.[key])} → {show(after?.[key] ?? p.values?.[key])}
          </p>
        );
      })}
      {Array.isArray(r.after) &&
        r.after.map((v) => {
          const previous = balances.find((item) => item.walletId === v.walletId);
          return <p key={v.walletId}>
            Кошелёк №{v.walletId} · {previous && bc(previous.availableMinor) + ' → '}{bc(v.availableMinor)}
          </p>;
        })}
      {r.operationId && r.feeMinor && <p>Комиссия · {bc(r.feeMinor)}</p>}
      {r.operationId && (
        <p>
          Операция №{r.operationId} · {bc(r.amountMinor)}
        </p>
      )}
    </Card>
  );
}
function RecordedReceipt({event}: {event: EconomyEvent}): ReactElement {
  const {result, parameters} = event;
  return <>
    <h1>Операция №{result.operationId} выполнена</h1>
    <Card className={panel.card ?? ''}>
      <strong>Квитанция</strong>
      <p>{names[event.kind]} · {bc(parameters.amountMinor ?? result.amountMinor)}</p>
      {result.feeMinor && <p>Комиссия · {bc(result.feeMinor)}</p>}
      {parameters.target && parameters.target !== 'system' &&
        <p>{parameters.target === 'bot' ? 'Бот' : 'Игрок'} №{parameters.ownerId}</p>}
      {Array.isArray(result.after) && result.after.map((balance) =>
        <p key={balance.walletId}>Кошелёк №{balance.walletId} · {bc(balance.availableMinor)}</p>)}
      <p>Администратор №{event.actorId}</p>
      <p>Причина · {event.reason}</p>
      <p>Время · {new Date(result.createdAt ?? event.createdAt).toLocaleString('ru-RU')}</p>
    </Card>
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
  return <section className={panel.page}>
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
      {fromReceipt && <>
        <p>Системный кошелёк · {bc(fromReceipt.reserveAfterMinor)}</p>
        <p>BC в обращении · {bc(fromReceipt.supplyAfterMinor)}</p>
      </>}
      {financial && <Button onClick={openReceipt}>К квитанции</Button>}
    </>)}
  </section>;
}

export function ConnectedAudit({source}: {source: ServerSource}): ReactElement {
  const {eventId, operationId} = useParams();
  const {state} = useLocation();
  const [previous, setPrevious] = useState<EconomyEvent[]>([]);
  const cursor = previous.at(-1)?.id;
  const read = useCallback(async (signal: AbortSignal): Promise<EconomyEvent[]> => {
    const query = cursor ? '?cursor=' + cursor : '';
    const page = await source.api.request<{items: EconomyEvent[]}>('/admin/economy/audit' + query, 'GET', undefined, {signal});
    return page.items;
  }, [source, cursor]);
  const {data, notice} = useWalletData(!operationId && (!eventId || state?.fromAuditList) ? read : undefined);
  if (eventId) return <AuditDetail source={source} eventId={eventId} />;
  if (operationId) return <AuditDetail source={source} operationId={operationId} />;
  const items = data ? [...previous, ...data] : previous;
  return (
    <div className={panel.page}>
      <h1>Журнал аудита</h1>
      {data && !items.length && <p>Нет записей</p>}
      {items.map((e) => (
        <Link className={panel.row} key={e.id} to={'/admin/audit/' + e.id} state={{fromAuditList: true}}>
          <strong>
            {names[e.kind]} · №{e.id}
          </strong>
          {e.reason}
          <small>
            {new Date(e.createdAt).toLocaleString('ru-RU')} ·{' '}
            {e.result.status === 'confirmed' ? 'Выполнено' : 'Отказ'}
          </small>
        </Link>
      ))}
      {notice}
      {data?.length === 20 && <Button onClick={() => setPrevious(items)}>Показать ещё</Button>}
    </div>
  );
}
