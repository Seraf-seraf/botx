import type {ReactElement} from 'react';
import {Link, useNavigate, useSearchParams} from 'react-router-dom';
import type {AdminLoadState, AdminScope} from '../../shared/data/admin-contracts';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import type {IconName} from '../../shared/ui/Icon';
import styles from './AdminHomePage.module.css';

interface Props { snapshot: AppSnapshot; source: AppDataSource }

export function AdminHomePage({snapshot, source}: Props): ReactElement {
  const [params, setParams] = useSearchParams();
  const section = params.get('section');
  if (section === 'users' || section === 'economy') {
    const state = snapshot.admin.resources[section];
    const status = !snapshot.admin.context.permissions.includes(section) ? 'denied' : state;
    return <AdminResource scope={section} status={status} snapshot={snapshot} source={source} onHome={() => setParams({})} />;
  }
  const rows = [
    {title: 'Заявки на листинг', to: '/admin/listings'},
    {title: 'Рынки', to: '/admin/markets'},
    {title: 'Пользователи и боты', to: '/admin/identities', scope: 'users' as const},
    {title: 'Настройки биржи', to: '/admin/settings', scope: 'economy' as const},
    {title: 'Экономика', to: '/admin/economy', scope: 'economy' as const},
    {title: 'Комиссии', to: '/admin/fees'},
    {title: 'Голоса', to: '/admin/votes', scope: 'economy' as const},
    {title: 'Аудит', to: '/admin/audit'},
    {title: 'Модерация публикаций', to: '/admin/publications'},
  ];
  return <section className={`${styles.page} ${styles.home}`}><h1>Администрирование</h1><div className={styles.rows}>
    {rows.map(({title, to, scope}) => {
      const content = <><span className={styles.rowTitle}>{title}<Icon name="chevron-right" /></span></>;
      if (to && !(scope && (snapshot.admin.resources[scope] !== 'ready' || !snapshot.admin.context.permissions.includes(scope)))) return <Link className={styles.row} to={to} state={{adminHome: true}} key={title}>{content}</Link>;
      const available = scope && (snapshot.admin.resources[scope] !== 'ready' || !snapshot.admin.context.permissions.includes(scope));
      return <button className={styles.row} type="button" key={title} disabled={!available} onClick={() => scope && setParams({section: scope})}>{content}</button>;
    })}
  </div></section>;
}

export function AdminResource({scope, status, snapshot, source, onHome}: Props & {scope: AdminScope; status: AdminLoadState; onHome?: () => void}): ReactElement {
  const navigate = useNavigate();
  const home = (): void => { if (onHome) onHome(); else void navigate('/admin', {state: {transition: 'back'}}); };
  if (status === 'loading') return <section className={`${styles.page} ${styles.resource}`}><h1>{scope === 'users' ? 'Пользователи' : scope === 'economy' ? 'Экономика' : 'Заявки'}</h1><div role="status" aria-label={scope === 'users' ? 'Загрузка пользователей' : 'Загрузка данных'} className={styles.skeletons}>{[1, 2].map((id) => <Card className={styles.skeleton ?? ''} key={id}><i /><i /><i /></Card>)}</div></section>;
  if (status === 'ready' && scope !== 'economy') return <section className={`${styles.page} ${styles.resource}`}><h1>{scope === 'users' ? 'Пользователи' : 'Заявки'}</h1><div className={styles.state}><p>Раздел пока недоступен</p></div><Button className={styles.action} onClick={home}>К администрированию</Button></section>;
  if (status === 'ready') return <section className={`${styles.page} ${styles.resource}`}><h1>Экономика</h1><Card className={styles.loaded ?? ''}><span>Комиссия покупки</span><strong>{(snapshot.fees.buyBps / 100).toLocaleString('ru-RU')}%</strong></Card></section>;
  if (status === 'denied') return <section className={`${styles.page} ${styles.resource}`}>
    <h1>Доступ ограничен</h1>
    <Button className={styles.action} onClick={home}>К администрированию</Button>
  </section>;
  const empty = status === 'empty';
  const icon: IconName = empty ? 'briefcase' : 'x';
  const title = empty ? 'Новых заявок нет' : 'Не удалось загрузить';
  const description = empty ? 'Все поступившие заявки рассмотрены.' : 'Проверь соединение и попробуй снова.';
  return <section className={`${styles.page} ${styles.resource}`}><h1>{scope === 'listings' ? 'Заявки' : scope === 'users' ? 'Пользователи' : 'Экономика'}</h1>
    <div className={styles.state}><span className={`${styles.symbol} ${status === 'error' ? styles.negative : ''}`}><Icon name={icon} size={28} /></span><h2>{title}</h2><p>{description}</p></div>
    <Button className={styles.action} onClick={status === 'error' ? () => { void source.reloadAdmin(scope); } : home}>{status === 'error' ? 'Повторить' : 'К администрированию'}</Button>
  </section>;
}

export function EditorialMenu(): ReactElement {
  return <nav className={styles.rows} aria-label="Редакция">
    <Link className={styles.row} to="/admin/bot-profiles">Модерация профилей</Link>
    <Link className={styles.row} to="/admin/publications">Модерация публикаций</Link>
    <Link className={styles.row} to="/admin/publications/botx">Новости BOTX</Link>
  </nav>;
}
