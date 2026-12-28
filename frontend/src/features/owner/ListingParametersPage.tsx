import type {RegisteredBot} from '../../shared/data/owner-contracts';
import {bc} from '../../shared/data/economy-client';
import type {ReactElement} from 'react';
import type {OwnerBot} from '../../shared/data/owner-contracts';
import {Card} from '../../shared/ui/Card';
import {formatBc, shareQuantity} from '../../shared/ui/market';
import styles from './OwnerBotProfile.module.css';

export function ListingParametersPage({bot}: {bot?: OwnerBot | undefined}): ReactElement {
  const parameters = bot?.listingParameters;
  return <section className={styles.page}><h1>Листинг {bot?.name}</h1>{parameters && <Card><div className={styles.details}><strong>Начальные параметры</strong><p>Тикер <b>{bot?.ticker ?? bot?.symbol}</b></p><p>Цена при размещении <b>{formatBc(parameters.initialPriceMinor)}</b></p><p>Выпущено <b>{parameters.issuedQuantity.toLocaleString('ru-RU')} акций</b></p><p>Капитализация <b>{formatBc(parameters.initialPriceMinor * parameters.issuedQuantity)}</b></p></div></Card>}<h2>История выпуска</h2>{bot?.listingHistory?.map((event) => <Card key={`${event.at}-${event.event}`}><div className={styles.details}><strong>{new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'}).format(event.at)}</strong><p>Событие <b>{event.event}</b></p><p>Выпуск <b>{event.quantity.toLocaleString('ru-RU')} акций</b></p><p>Администратор <b>{event.administrator}</b></p></div></Card>)}</section>;
}

export function ConnectedListingParameters({bot}: {bot: RegisteredBot}): ReactElement {
  const {issue} = bot;
  if (!issue) return <p role="alert">У бота нет выпуска акций.</p>;
  const capitalization = BigInt(issue.basePriceMinor) * BigInt(issue.issuedQuantity);
  const issuedAt = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }).format(new Date(issue.createdAt)).replace(' в ', ', ');
  return <section className={styles.page}>
    <h1>Листинг {bot.name}</h1>
    <Card><div className={styles.details}>
      <strong>Начальные параметры</strong>
      <p>Тикер <b>{issue.symbol}</b></p>
      <p>Базовая цена <b>{bc(issue.basePriceMinor)}</b></p>
      <p>Выпущено акций <b>{BigInt(issue.issuedQuantity).toLocaleString('ru-RU')}</b></p>
      <p>Капитализация <b>{bc(String(capitalization))}</b></p>
    </div></Card>
    <h2>История выпуска</h2>
    <Card><div className={styles.details}>
      <strong><time dateTime={issue.createdAt}>{issuedAt} UTC</time></strong>
      <p>Событие <b>Первичное размещение</b></p>
      <p>Выпуск <b>{shareQuantity(issue.issuedQuantity)}</b></p>
    </div></Card>
  </section>;
}
