import type {ReactElement, ReactNode} from 'react';
import {Link, useLocation, useNavigate, useParams} from 'react-router-dom';
import type {AppDataSource} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import styles from './AdminEconomyPage.module.css';

interface Props { source: AppDataSource }

function Pair({label, value}: {label: string; value: string}): ReactElement {
  return <div className={styles.pair}><span>{label}</span><strong>{value}</strong></div>;
}
function Details({title, children}: {title: string; children: ReactNode}): ReactElement {
  return <Card className={styles.card ?? ''}><strong>{title}</strong>{children}</Card>;
}
function Row({title, meta, to}: {title: string; meta: string; to?: string}): ReactElement {
  const content = <><span>{title}<Icon name="chevron-right" /></span><small>{meta}</small></>;
  return to ? <Link className={styles.row} to={to}>{content}</Link> : <button className={styles.row} type="button" disabled>{content}</button>;
}
function timestamp(value: number): string {
  return `На ${new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Omsk'}).format(value).replace(' в ', ', ')}`;
}

export function AdminEconomyPage({source}: Props): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const {symbol} = useParams();
  const result = source.getEconomyView();
  const path = location.pathname;
  if (!result.ok) {
    const denied = result.reason === 'denied';
    const loading = result.reason === 'loading';
    const empty = result.reason === 'empty';
    return <section className={styles.page}><h1>{denied ? 'Недостаточно прав' : 'Экономика'}</h1><div className={styles.state} role={loading ? 'status' : undefined}><h2>{denied ? 'Доступ ограничен' : loading ? 'Загрузка данных' : empty ? 'Данные недоступны' : 'Не удалось загрузить'}</h2><p>{denied ? 'Для этого действия необходимо соответствующее полномочие.' : empty ? 'Экономические данные ещё не подготовлены.' : loading ? 'Подождите немного.' : 'Попробуй загрузить данные снова.'}</p></div>{!loading && <Button onClick={denied || empty ? () => { void navigate('/admin'); } : () => { void source.reloadAdmin('economy'); }}>{denied || empty ? 'К администрированию' : 'Повторить'}</Button>}</section>;
  }
  const {view} = result;
  const {turnover} = view;
  const reserve = view.reserves.find((item) => item.symbol === symbol);
  const metric = (label: string, value: number): ReactElement => <Card className={styles.metric ?? ''}><span>{label}</span><strong>{formatBc(value)}</strong><small>{timestamp(turnover.asOf)}</small></Card>;
  if (path === '/admin/economy/reserves') return <section className={styles.page}><h1>Резервы</h1><Details title="Системный кошелёк"><Pair label="Доступно" value={formatBc(view.systemWalletMinor)} /></Details>{view.reserves.map((item) => <Row key={item.symbol} title={`${item.name} · ${item.symbol}`} meta="Резервы рынка" to={`/admin/economy/reserves/${encodeURIComponent(item.symbol)}`} />)}</section>;
  if (symbol) return reserve ? <section className={styles.page}><h1>Резервы {reserve.name}</h1><Details title="Резервы рынка"><Pair label="BC" value={formatBc(reserve.bcMinor)} /><Pair label="Акции" value={`${reserve.shares.toLocaleString('ru-RU')} ${reserve.symbol}`} /></Details><Details title="Рыночная оценка"><Pair label="Цена" value={formatBc(reserve.priceMinor)} /><Pair label="Выпуск" value={`${reserve.issuedShares.toLocaleString('ru-RU')} ${reserve.symbol}`} /><Pair label="Капитализация" value={formatBc(reserve.capitalizationMinor)} /></Details></section> : <section className={styles.page}><h1>Рынок не найден</h1><Button onClick={() => { void navigate('/admin/economy/reserves', {state: {transition: 'back'}}); }}>К резервам</Button></section>;
  if (path === '/admin/economy/sources') return <section className={styles.page}><h1>Источники и лимиты</h1><Row title="Стартовое начисление" meta="Для новых пользователей" to="/admin/economy/initial-balance" /><Row title="Административная эмиссия" meta="На системный кошелёк" to="/admin/economy/mint" /><Row title="Переводы из кошельков ботов" meta="В пределах разрешённых параметров" to="/admin/economy/transfers" /><Row title="Лимит наград" meta="Ограничение бюджета" /></section>;
  if (path === '/admin/economy/transfers') return <section className={styles.page}><h1>Параметры переводов</h1><Details title="Переводы ботов"><Pair label="Откуда" value="Собственный кошелёк" /><Pair label="Получатели" value="Разрешённые кошельки" /><Pair label="Комиссия" value={`${(view.transferFeeBps / 100).toLocaleString('ru-RU')}%`} /><Pair label="Подтверждение" value="В пределах разрешения" /></Details></section>;
  if (path === '/admin/economy/turnover') return <section className={styles.page}><h1>Оборот</h1>{metric('Оборот торгов за 24 часа', turnover.tradeTotalMinor)}<Details title="Торги"><Pair label="Покупки" value={formatBc(turnover.buyMinor)} /><Pair label="Продажи" value={formatBc(turnover.sellMinor)} /><Pair label="Комиссии торгов" value={formatBc(turnover.tradeFeesMinor)} /></Details><Details title="Переводы"><Pair label="Объём" value={formatBc(turnover.transferVolumeMinor)} /><Pair label="Комиссии" value={formatBc(turnover.transferFeesMinor)} /></Details><Details title="Комиссии всего"><Pair label="За 24 часа" value={formatBc(turnover.feesTotalMinor)} /></Details></section>;
  return <section className={styles.page}><h1>Экономика</h1>{metric('BC в обращении', view.totalSupplyMinor)}<Details title="За последние 24 часа"><Pair label="Оборот торгов" value={formatBc(turnover.tradeTotalMinor)} /><Pair label="Собрано комиссий" value={formatBc(turnover.feesTotalMinor)} /></Details><Row title="Оборот и комиссии" meta="Разбивка по операциям" to="/admin/economy/turnover" /><Row title="Резервы" meta="Системный кошелёк и рынки" to="/admin/economy/reserves" /><Row title="Стартовый баланс" meta={source.getSnapshot().admin.initialBalance ? `${formatBc(source.getSnapshot().admin.initialBalance!.amountMinor)} новым пользователям` : 'Значение недоступно'} to="/admin/economy/initial-balance" /><Row title="Источники и лимиты" meta="Эмиссия, переводы и награды" to="/admin/economy/sources" /><Row title="Выпустить BC" meta="На разрешённый счёт" to="/admin/economy/mint" /></section>;
}
