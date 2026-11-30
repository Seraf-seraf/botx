import type {ReactElement} from 'react';
import {Link, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import type {AdminIdentity, AdminIdentityKind} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import {AdminResource} from './AdminHomePage';
import styles from './AdminIdentitiesPage.module.css';

interface Props { snapshot: AppSnapshot; source: AppDataSource; view: 'home' | 'users' | 'bots' | 'user' | 'bot' | 'owner' | 'connection' }

function Row({title, meta, to, fromOwner}: {title: string; meta: string; to?: string; fromOwner?: boolean}): ReactElement {
  const content = <><span>{title}<Icon name="chevron-right" /></span><small>{meta}</small></>;
  return to ? <Link className={styles.row} to={to} state={{identityBack: true, fromOwner}}>{content}</Link> : <button type="button" className={styles.row} disabled>{content}</button>;
}
function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}
function amount(value?: number): string { return value === undefined ? '—' : formatBc(value); }

export function AdminIdentitiesPage({snapshot, source, view}: Props): ReactElement {
  const {userId, botId} = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const query = params.get('q') ?? '';
  const setQuery = (value: string): void => { setParams(value ? {q: value} : {}, {replace: true}); };
  const status = snapshot.admin.context.permissions.includes('users') ? snapshot.admin.resources.users : 'denied';
  if (status !== 'ready' && status !== 'empty') return <AdminResource scope="users" status={status} snapshot={snapshot} source={source} />;
  if (view === 'home') return <section className={styles.page}><h1>Пользователи и боты</h1><Row title="Пользователи" meta="Профили и операции" to="/admin/users" /><Row title="Боты" meta="Подключения и разрешения" to="/admin/bots" /></section>;
  if (view === 'users' || view === 'bots') {
    const kind = view === 'users' ? 'user' : 'bot';
    const result = source.searchAdminIdentities(query, kind);
    const identities = result.ok ? result.identities : [];
    return <section className={styles.page}><h1>{view === 'users' ? 'Пользователи' : 'Боты'}</h1><label className={styles.label}>Поиск<input value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {identities.map((identity) => <Row key={identity.id} title={identity.name} meta={kind === 'user' ? `${identity.username} · ${identity.id} · Активен` : `${identity.username} · ${identity.status === 'connected' ? 'Подключён' : 'Статус неизвестен'}`} to={`/admin/${view}/${encodeURIComponent(identity.id)}`} />)}
      {identities.length === 0 && <p className={styles.empty}>Ничего не найдено</p>}
    </section>;
  }
  const kind: AdminIdentityKind = view;
  const result = source.getAdminIdentity(kind, userId ?? botId ?? '');
  if (!result.ok) return <section className={styles.page}><h1>Не найдено</h1><p>Профиль недоступен.</p></section>;
  const identity = result.identity;
  if (kind === 'user') return <section className={styles.page}><h1>{identity.name}</h1><Card className={styles.card ?? ''}><strong>Пользователь {identity.id}</strong><Pair label="Username" value={identity.username ?? '—'} /><Pair label="Статус" value="Активен" /><Pair label="Доступно" value={amount(identity.availableMinor)} /><Pair label="Заблокировано" value={amount(identity.blockedMinor)} /></Card><Row title="История операций" meta="Операции пользователя" to={`/admin/users/${encodeURIComponent(identity.id)}/activity`} /><Row title="Разрешения" meta="Действующие разрешения" to={`/admin/users/${encodeURIComponent(identity.id)}/permissions`} /><Button disabled={!identity.walletId} className={styles.action} onClick={() => { void navigate(`/admin/users/${encodeURIComponent(identity.id)}/adjustment`); }}>Корректировка баланса</Button></section>;
  if (kind === 'owner') {
    const bot = identity.botId ? source.getAdminIdentity('bot', identity.botId) : null;
    return <section className={styles.page}><h1>{identity.name}</h1><Card className={styles.card ?? ''}><strong>Владелец</strong><Pair label="Username" value={identity.username ?? '—'} /><Pair label="Аккаунт" value={identity.id} /><Pair label="Роль" value="Владелец бота" /></Card>{bot?.ok && <Row title={bot.identity.name} meta={[bot.identity.username, bot.identity.symbol].filter(Boolean).join(' · ')} to={`/admin/bots/${encodeURIComponent(bot.identity.id)}`} fromOwner />}</section>;
  }
  if (kind === 'connection') return <section className={styles.page}><h1>Полномочия {identity.name}</h1><Card className={styles.card ?? ''}><strong>{identity.transport?.join(' / ')}</strong><Pair label="Субъект" value={identity.name} /><Pair label="Статус" value="Подключён" /><Pair label="Баланс бота" value={identity.permissions?.balance === 'read' ? 'Чтение' : '—'} /><Pair label="Запросы оплаты" value={identity.permissions?.payments ? 'Разрешены' : 'Запрещены'} /><Pair label="Награды" value={identity.permissions?.rewards === 'bot-wallet' ? 'Из кошелька бота' : '—'} /><Pair label="Лимит наград" value={`${amount(identity.dailyLimitMinor)} / день`} /></Card><Row title="Параметры наград" meta="Кошелёк, лимит и остаток" /></section>;
  return <BotDetail identity={identity} source={source} snapshot={snapshot} />;
}

function BotDetail({identity, source, snapshot}: {identity: AdminIdentity; source: AppDataSource; snapshot: AppSnapshot}): ReactElement {
  const owner = identity.ownerId ? source.getAdminIdentity('owner', identity.ownerId) : null;
  const connection = source.getAdminIdentity('connection', identity.id);
  const budget = snapshot.reward.budgets[identity.id];
  return <section className={styles.page}><h1>{identity.name}</h1><Card className={styles.card ?? ''}><strong>{identity.name}</strong><Pair label="Username" value={identity.username ?? '—'} /><Pair label="Telegram ID" value={identity.telegramId ?? '—'} /><Pair label="Рынок" value={identity.symbol ?? '—'} /><Pair label="Статус" value={identity.status === 'connected' ? 'Подключён' : '—'} /><Pair label="Кошелёк" value={amount(identity.availableMinor)} /><Pair label="Заблокировано" value={amount(identity.blockedMinor)} /></Card>
    {owner?.ok && <Row title="Владелец" meta={`${owner.identity.name} · ${owner.identity.username}`} to={`/admin/owners/${encodeURIComponent(owner.identity.id)}`} />}
    <Row title="Разрешения бота" meta="Баланс, платежи и награды" {...(connection.ok ? {to: `/admin/bots/${encodeURIComponent(identity.id)}/connection`} : {})} /><Row title="История операций" meta={`Переводы и награды ${identity.name}`} to={`/admin/bots/${encodeURIComponent(identity.id)}/activity`} /><Row title="Лимит наград" meta={`${amount(budget?.dailyLimitMinor)} в день · Осталось ${budget?.remainingLimitMinor === undefined ? '—' : formatBc(budget.remainingLimitMinor).replace(/ BC$/, '')}`} {...(budget ? {to: `/admin/bots/${encodeURIComponent(identity.id)}/reward-limit`} : {})} />
  </section>;
}
