import type {ReactElement} from 'react';
import {Link, useParams, useSearchParams} from 'react-router-dom';
import type {AdminActivityItem, AdminActivityParty} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {AdminResource} from './AdminHomePage';
import styles from './AdminActivityPage.module.css';

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {day: 'numeric', month: 'long', timeZone: 'Asia/Omsk'};
const TIME_OPTIONS: Intl.DateTimeFormatOptions = {hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'};
function date(time: number): string { return new Intl.DateTimeFormat('ru-RU', DATE_OPTIONS).format(time); }
function clock(time: number): string { return new Intl.DateTimeFormat('ru-RU', TIME_OPTIONS).format(time); }
function party(person: AdminActivityParty, includeUsername = true): string {
  return includeUsername && person.username && person.kind !== 'bot' ? `${person.name} · ${person.username}` : person.name;
}
function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}

export function AdminActivityPage({snapshot, source, kind}: {snapshot: AppSnapshot; source: AppDataSource; kind: 'user' | 'bot' | 'detail'}): ReactElement {
  const {userId, botId, operationId} = useParams();
  const [params] = useSearchParams();
  const originKind = kind === 'detail' ? params.get('kind') : kind === 'user' ? 'users' : 'bots';
  const subjectId = kind === 'detail' ? params.get('subject') : userId ?? botId;
  const filter = kind === 'detail' ? params.get('filter') : params.get('kind');
  const filterKind = filter === 'transfer' || filter === 'reward' ? filter : undefined;
  const readState = kind === 'detail' ? source.getAdminActivityOperation(operationId ?? '') : source.selectAdminActivity(subjectId ?? '', {});
  if (!readState.ok && readState.reason === 'error') return <AdminResource scope="users" status="error" snapshot={snapshot} source={source} />;
  const status = snapshot.admin.context.permissions.includes('users') ? snapshot.admin.resources.users : 'denied';
  if (status !== 'ready' && status !== 'empty') return <AdminResource scope="users" status={status} snapshot={snapshot} source={source} />;
  const subjectKind = originKind === 'users' ? 'user' : originKind === 'bots' ? 'bot' : undefined;
  const identity = subjectId && subjectKind ? source.getAdminIdentity(subjectKind, subjectId) : undefined;
  const history = subjectId && subjectKind ? source.selectAdminActivity(subjectId, filterKind ? {kind: filterKind} : {}) : undefined;
  if (history && !history.ok && history.reason !== 'not-found') return <AdminResource scope="users" status={history.reason} snapshot={snapshot} source={source} />;
  if (kind !== 'detail' && (!identity?.ok || !history?.ok)) return <section className={styles.page}><h1>Не найдено</h1><p className={styles.caption}>История недоступна.</p></section>;
  if (kind === 'detail') {
    const detail = source.getAdminActivityOperation(operationId ?? '');
    if (!detail.ok && detail.reason !== 'not-found') return <AdminResource scope="users" status={detail.reason} snapshot={snapshot} source={source} />;
    const item = history?.ok ? history.items.find((entry) => entry.operation.id === operationId) : subjectId ? undefined : detail.ok ? detail.item : undefined;
    if (!item) return <section className={styles.page}><h1>Не найдено</h1><p className={styles.caption}>Операция недоступна.</p></section>;
    const operation = item.operation;
    const reward = operation.kind === 'reward';
    const botOrigin = originKind === 'bots';
    const title = botOrigin && reward ? 'Награда пользователю' : `${reward ? 'Награда' : 'Перевод'} ${identity?.ok ? identity.identity.name : ''}`.trim();
    return <section className={styles.page}><h1>{title}</h1><Card className={styles.details ?? ''}>
      <strong>{botOrigin && reward ? item.number : `${reward ? 'Награда' : 'Перевод'} ${item.number}`}</strong>
      <Pair label="Инициатор" value={party(item.initiator, false)} /><Pair label="Отправитель" value={party(item.sender)} /><Pair label="Получатель" value={party(item.recipient)} />
      <Pair label="Сумма" value={formatBc(operation.amountMinor!)} /><Pair label="Комиссия" value={formatBc(operation.feeMinor!)} />
      {!reward && <Pair label="Списано" value={formatBc(operation.debitMinor!)} />}
      <Pair label="Время" value={`${date(operation.date)}, ${clock(operation.date)}`} />
      {!botOrigin && item.balanceAfterMinor !== undefined && <Pair label="Остаток после" value={formatBc(item.balanceAfterMinor)} />}
      {item.reason && <Pair label="Причина" value={item.reason} />}<Pair label="Статус" value="Выполнено" />
    </Card></section>;
  }
  if (!identity?.ok || !history?.ok) return <section className={styles.page}><h1>Не найдено</h1></section>;
  const groups = new Map<string, AdminActivityItem[]>();
  for (const item of history.items) {
    const key = date(item.operation.date);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return <section className={styles.page}><h1>История {identity.identity.name}</h1>
    {kind === 'bot' && <Card className={styles.details ?? ''}><strong>Сегодня</strong><Pair label="Выдано наград" value={formatBc(history.issuedTodayMinor)} /></Card>}
    {groups.size === 0 && <p className={styles.caption}>Операций пока нет</p>}
    {[...groups].map(([day, items]) => <div className={styles.group} key={day}><p className={styles.caption}>{day}</p>{items.map((item) => {
      const operation = item.operation;
      const incoming = operation.destinationWalletId === (identity.identity.walletId ?? identity.identity.id);
      const other = incoming ? item.sender : item.recipient;
      const reward = operation.kind === 'reward';
      const title = kind === 'bot' ? `${other.name} · ${formatBc(item.displayAmountMinor)}` : reward ? `Награда от ${other.name}` : `Перевод ${other.name === 'Мария' ? 'Марии' : other.name}`;
      const meta = kind === 'bot' ? `${reward ? 'Награда' : 'Перевод'} · Выполнено · ${clock(operation.date)}` : `${incoming ? '+' : '−'}${formatBc(item.displayAmountMinor)} · Выполнено · ${clock(operation.date)}`;
      const query = new URLSearchParams({kind: kind === 'user' ? 'users' : 'bots', subject: identity.identity.id, ...(filterKind ? {filter: filterKind} : {})});
      return <Link key={operation.id} className={styles.row} to={`/admin/activity/${encodeURIComponent(operation.id)}?${query.toString()}`}><span className={styles.rowTitle}>{title}<Icon name="chevron-right" /></span><span className={styles.caption}>{meta}</span></Link>;
    })}</div>)}
  </section>;
}
