import type {ReactElement} from 'react';
import {Link, useLocation, useParams} from 'react-router-dom';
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
