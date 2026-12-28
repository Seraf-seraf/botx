import {useCallback, useEffect, useRef, useState} from 'react';
import type {MutableRefObject, ReactElement} from 'react';
import {Link, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import type {AppDataSource, AppSnapshot, WalletPageData} from '../../shared/data/contracts';
import {bc} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';
import type {BotConnection} from '../../shared/data/integrations-client';
import {validMarketId as validId} from '../../shared/data/pricing-client';
import {apiFields} from '../integrations/ScopeFields';
import integration from '../integrations/Integrations.module.css';
import type {BotPermission, PermissionEvent} from '../../shared/data/wallet-contracts';
import {useWalletData} from '../wallet/WalletPage';
import {permissionLabels, TransferPermissionsPage} from '../wallet/TransferPermissionsPage';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {AdminResource} from './AdminHomePage';
import styles from './AdminPermissionsPage.module.css';

interface Props {snapshot: AppSnapshot; source: AppDataSource; view: 'list' | 'detail'; backRef: MutableRefObject<(() => void) | undefined>; onPendingChange: (pending: boolean) => void}
function Pair({label, value}: {label: string; value: string}): ReactElement { return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>; }

export function AdminPermissionsPage({snapshot, source, view, backRef, onPendingChange}: Props): ReactElement {
  const {userId = '', permissionId = ''} = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const [backwards, setBackwards] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [baselineRevision, setBaselineRevision] = useState<number>();
  const request = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const permission = snapshot.transfer?.permissions.find((item) => item.id === permissionId);
  const users = source.searchAdminIdentities('', 'user');
  const permissionOwner = permission && users.ok ? users.identities.find((item) => item.walletId === permission.grantorWalletId) : undefined;
  const ownerId = view === 'list' ? userId : params.get('user') ?? permissionOwner?.id ?? '';
  const ownerResult = source.getAdminIdentity('user', ownerId);
  const owner = ownerResult.ok ? ownerResult.identity : undefined;
  const botResult = permission ? source.getAdminIdentity('bot', permission.granteeBotId) : undefined;
  const bot = botResult?.ok ? botResult.identity : undefined;
  const eventId = params.get('result');
  const event = eventId ? snapshot.admin.auditEvents.find((item) => item.id === eventId && item.action === 'permission-revoke' && item.subject === permissionId) : undefined;
  const home = (): void => { void navigate('/admin', {state: {transition: 'back'}}); };
  const back = (): void => {
    if (busy.current) return;
    if (event) home();
    else if (confirm) { setBackwards(true); setConfirm(false); setError(''); }
    else if (view === 'detail') void navigate(ownerId ? `/admin/users/${encodeURIComponent(ownerId)}/permissions` : '/admin/users', {state: {transition: 'back'}});
    else void navigate(`/admin/users/${encodeURIComponent(userId)}`, {state: {transition: 'back'}});
  };
  useEffect(() => { backRef.current = back; return () => { backRef.current = undefined; }; });
  const submit = async (): Promise<void> => {
    if (busy.current || !permission || baselineRevision === undefined) return;
    if (!reason.trim()) { setError('Укажите причину отзыва.'); return; }
    busy.current = true; setPending(true); onPendingChange(true);
    request.current ??= crypto.randomUUID();
    const result = await source.revokeTransferPermission(permission.id, reason, baselineRevision, request.current);
    busy.current = false; setPending(false); onPendingChange(false);
    if (result.ok) { setBackwards(false); setConfirm(false); setParams({user: ownerId, result: result.event.id}, {replace: true}); }
    else { if (result.reason === 'conflict') request.current = undefined; setError(result.reason === 'invalid' ? 'Укажите причину отзыва.' : result.reason === 'denied' ? 'Недостаточно прав для отзыва.' : result.reason === 'conflict' ? 'Разрешение изменилось. Вернитесь и проверьте его состояние.' : 'Не удалось сохранить изменение. Попробуйте снова.'); }
  };
  const status = snapshot.admin.context.permissions.includes('users') ? snapshot.admin.resources.users : 'denied';
  if (status !== 'ready' && status !== 'empty') return <AdminResource scope="users" status={status} snapshot={snapshot} source={source} />;
  if (!owner) return <section className={styles.page}><h1>Не найдено</h1><p>Профиль недоступен.</p></section>;
  if (view === 'list') {
    const permissions = snapshot.transfer?.permissions.filter((item) => item.grantorWalletId === owner.walletId && owner.walletId !== undefined) ?? [];
    return <section className={styles.page}><h1>Разрешения {owner.name}</h1>{permissions.map((item) => {
      const found = source.getAdminIdentity('bot', item.granteeBotId);
      const name = found.ok ? found.identity.name : item.granteeBotId;
      return <Link key={item.id} className={styles.row} to={`/admin/permissions/${encodeURIComponent(item.id)}?user=${encodeURIComponent(owner.id)}`}><span>{name}<Icon name="chevron-right" /></span><small>Переводы от {owner.name} · {item.status === 'active' ? 'Действует' : 'Отозвано'}</small></Link>;
    })}{permissions.length === 0 && <p className={styles.caption}>Разрешений пока нет</p>}</section>;
  }
  if (!permission || permission.grantorWalletId !== owner.walletId || !bot) return <section className={styles.page}><h1>Не найдено</h1><p>Разрешение недоступно.</p></section>;
  const date = event ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(event.time).replace(' в ', ', ') : '';
  return <section key={event ? 'result' : confirm ? 'confirm' : 'detail'} className={`${styles.page} ${backwards ? styles.back : styles.forward}`}>
    {event ? <><h1>Разрешение отозвано</h1><div className={styles.success}><span className={styles.symbol}><Icon name="check" size={28} /></span><h2>Доступ отозван</h2><p>Новые операции по разрешению недоступны.</p></div><Card className={styles.card ?? ''}><strong>Событие {event.id}</strong><Pair label="Владелец средств" value={owner.name} /><Pair label="Право" value={`Переводы для ${bot.name}`} /><Pair label="Администратор" value={event.actorName} /><Pair label="Причина" value={event.reason} /><Pair label="Время" value={date} /></Card><Button className={styles.action} onClick={home}>К администрированию</Button></> : confirm ? <><h1>Отозвать разрешение</h1><label className={styles.label}>Причина<textarea value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }} /></label><div className={styles.notice}><strong>После отзыва</strong><span>Новые операции по разрешению будут отклонены.</span></div>{error && <p role="alert" className={styles.error}>{error}</p>}<Button className={styles.action} busy={pending} onClick={() => { void submit(); }}>Подтвердить отзыв</Button></> : <><h1>Разрешение {bot.name}</h1><Card className={styles.card ?? ''}><strong>Разрешение {owner.id} → {bot.name}</strong><Pair label="Владелец средств" value={owner.name} /><Pair label="Получатель права" value={bot.name} /><Pair label="Действие" value="Переводы" /><Pair label="Лимит операции" value={formatBc(permission.maxAmountMinor)} /><Pair label="Общий бюджет" value={formatBc(permission.remainingBudgetMinor)} /><Pair label="Статус" value={permission.status === 'active' ? 'Действует' : 'Отозвано'} /></Card><Button className={styles.action} disabled={permission.status !== 'active'} onClick={() => { request.current = undefined; setBaselineRevision(permission.revision); setBackwards(false); setConfirm(true); }}>Отозвать</Button></>}
  </section>;
}

function PermissionAudit({source, id}: {source: ServerSource; id: string}): ReactElement {
  const [cursor, setCursor] = useState('');
  const read = useCallback((signal: AbortSignal): Promise<WalletPageData<PermissionEvent>> =>
    source.transfers.audit(id, cursor, signal), [source, id, cursor]);
  const {data, notice} = useWalletData(read);
  return <>
    <h2>Журнал разрешения</h2>
    {notice}
    {data && !data.items.length && <p>Событий пока нет</p>}
    {data?.items.map((event: PermissionEvent): ReactElement => {
      const {previous, result} = event;
      return <Card className={styles.card ?? ''} key={event.id}>
        <strong>№{event.id} · {result.status === 'confirmed' ? permissionLabels[result.kind] : 'Отказ'}</strong>
        <Pair label="Инициатор" value={'№' + event.actorId} />
        <Pair label="Время" value={new Date(event.createdAt).toLocaleString('ru-RU')} />
        {event.reason && <Pair label="Причина" value={event.reason} />}
        {previous.status && <Pair label="Бюджет до изменения" value={bc(previous.budgetMinor)} />}
        <Pair label="Бюджет после" value={bc(result.permission.budgetMinor)} />
      </Card>;
    })}
    {data?.nextCursor && <Button onClick={(): void => setCursor(data.nextCursor ?? '')}>Следующая страница</Button>}
    {cursor && <Button variant="secondary" onClick={(): void => setCursor('')}>В начало журнала</Button>}
  </>;
}

export function ConnectedAdminPermissions({source}: {source: ServerSource}): ReactElement {
  return <TransferPermissionsPage source={source} audit={(permission: BotPermission): ReactElement =>
    <PermissionAudit source={source} id={permission.id} />} />;
}

export function AdminConnection({connection}: {connection?: BotConnection}): ReactElement {
  const navigate = useNavigate();
  const [id, setId] = useState(connection?.id ?? '');
  return <section className={integration.page}>
    <h1>Подключения ботов</h1>
    <form className={integration.group} onSubmit={(event): void => {
      event.preventDefault();
      if (validId(id)) void navigate('/admin/connections/' + id);
    }}>
      <label className={integration.fieldLabel}>Номер подключения
        <span className={integration.fieldInput}><input inputMode="numeric" value={id}
          onChange={(event): void => setId(event.target.value)} /></span>
      </label>
      <Button type="submit" disabled={!validId(id)}>Показать подключение</Button>
    </form>
    {connection && <div className={integration.card}>
      <strong>Бот №{connection.botId} · Владелец №{connection.ownerId}</strong>
      <p>Подключение №{connection.id} · {connection.revokedAt ? 'Отозвано' : 'Активно'}</p>
      <p>{connection.mask}</p>
      <p>{connection.scopes.map((s): string => apiFields[s]).join(', ') || 'Нет разрешений'}</p>
    </div>}
  </section>;
}
