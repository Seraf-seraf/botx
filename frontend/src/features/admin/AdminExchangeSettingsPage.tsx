import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {AppDataSource, AppSnapshot} from '../../shared/data/contracts';
import {selectAuditEvents} from '../../shared/data/admin-audit';
import {Icon} from '../../shared/ui/Icon';
import {formatBc} from '../../shared/ui/market';
import styles from './AdminHomePage.module.css';

export function AdminExchangeSettingsPage({source, snapshot}: {source: AppDataSource; snapshot: AppSnapshot}): ReactElement {
  const limit = source.getGlobalTradeLimit();
  if (!limit.ok) return <section className={styles.page}><h1>Настройки биржи</h1><p role="alert">{limit.reason === 'denied' ? 'Недостаточно прав.' : 'Не удалось загрузить настройки.'}</p></section>;
  const reserve = source.getReserveSetup();
  const economy = source.getEconomyView();
  const quotes = source.getExternalQuoteSnapshot();
  const audit = selectAuditEvents(snapshot.admin)[0];
  const clock = (at: number): string => new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'}).format(at);
  const rows = [
    {title: 'Системный резерв', meta: reserve.ok ? reserve.setup ? economy.ok ? formatBc(economy.view.systemWalletMinor) : 'Недоступен' : 'Не настроен' : reserve.reason === 'unknown' && economy.ok ? formatBc(economy.view.systemWalletMinor) : 'Недоступен', to: '/admin/settings/reserve'},
    {title: 'Стартовый баланс', meta: snapshot.admin.initialBalance ? formatBc(snapshot.admin.initialBalance.amountMinor) : 'Недоступен', to: '/admin/economy/initial-balance'},
    {title: 'Комиссии', meta: `Покупка ${snapshot.fees.buyBps / 100}% · Продажа ${snapshot.fees.sellBps / 100}%`, to: '/admin/fees'},
    {title: 'Торговые ограничения', meta: limit.setting ? `${formatBc(limit.setting.amountMinor)} / сделку` : 'Не установлен', to: '/admin/settings/limits'},
    {title: 'Источники и лимиты', meta: '', to: '/admin/economy/sources'},
    {title: 'Криптокотировки', meta: quotes.ok && quotes.snapshot.lastSuccessAt !== null ? `Bybit · ${clock(quotes.snapshot.lastSuccessAt)}` : 'Bybit', to: '/admin/settings/quotes'},
    {title: 'История изменений', meta: audit ? `${new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long'}).format(audit.time)}, ${clock(audit.time)}` : '', to: '/admin/audit'},
  ];
  return <section className={`${styles.page} ${styles.home} ${styles.exchangeSettings}`}><h1>Настройки биржи</h1><div className={styles.rows}>{rows.map((row) => <Link className={styles.row} to={row.to} state={{fromExchangeSettings: true}} key={row.to}><span className={styles.rowTitle}>{row.title}<Icon name="chevron-right" /></span>{row.meta && <span className={styles.meta}>{row.meta}</span>}</Link>)}</div></section>;
}

export const AdminExchangeSettingsPageFields = [
  ['issueSystem', 'Выпуск в резерв', 'flag'],
  ['issueUser', 'Выпуск игроку', 'flag'],
  ['issueBot', 'Выпуск подключённому боту', 'flag'],
] as const;
