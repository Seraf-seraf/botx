import {ApplicationLink, OwnerAvatar} from './OwnerDashboardPage';
import type {RegisteredBot} from '../../shared/data/owner-contracts';
import type {ReactElement} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Button} from '../../shared/ui/Button';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import {formatBc, marketAvailable} from '../../shared/ui/market';
import styles from './OwnerBotProfile.module.css';

export function OwnerBotPage({snapshot, botId}: {snapshot: AppSnapshot; botId: string}): ReactElement {
  const navigate = useNavigate();
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const application = snapshot.owner.applications.find((item) => item.id === bot?.applicationId);
  if (!bot || !application) return <section className={styles.page}><h1>Бот не найден</h1><Button onClick={() => void navigate('/owner/bots')}>К моим ботам</Button></section>;
  const path = `/owner/bots/${encodeURIComponent(bot.botId)}`;
  const paused = application.status === 'suspended';
  const archived = application.status === 'delisted';
  const sellOnly = snapshot.quotes.find((quote) => quote.symbol === bot.symbol)?.tradingStatus === 'sell-only';
  const row = (title: string, detail: string, action?: () => void): ReactElement => <button className={styles.row} type="button" onClick={action} disabled={!action}><span>{title}<Icon name="chevron-right" /></span>{detail && <small>{detail}</small>}</button>;
  if (archived) return <section className={styles.page}><h1>Архив бота</h1><p>{bot.name} · {bot.username}</p><div className={styles.warning}><strong>Исключён из листинга</strong><p>Новые сделки недоступны.</p></div><Card className={styles.card ?? ''}><div className={styles.details}><strong>Сведения</strong><p>Тикер <b>{bot.ticker}</b></p><p>Статус изменён <b>{application.decisionAt ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'}).format(application.decisionAt) : '—'}</b></p></div></Card>{row('Подключения', '', () => void navigate(`${path}/connections`))}{row('История операций', '', () => void navigate(`${path}/history`))}<Button onClick={() => void navigate('/owner/bots')}>К моим ботам</Button></section>;
  return <section className={styles.page}><h1>{bot.name}</h1><p className={styles.muted}>{bot.username} · {bot.ticker ?? bot.symbol}</p>
    <div className={paused ? styles.warning : styles.success}><strong>{paused ? 'Торги приостановлены' : sellOnly ? 'Только продажа' : 'Торги открыты'}</strong><p>{paused ? 'Проверяем стабильность бота. Новые сделки временно недоступны.' : sellOnly ? 'Покупки недоступны, продажи открыты.' : 'Бот размещён на BOTX.'}</p></div>
    {paused && <><p className={styles.muted}>Акции и история операций сохранены.</p><Card className={styles.card ?? ''}><div className={styles.details}><strong>Состояние</strong><p>Изменено <b>{bot.updatedAt ? new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'}).format(bot.updatedAt) : '—'}</b></p><p>Кошелёк бота <b>{formatBc(bot.balanceMinor ?? 0)}</b></p></div></Card></>}
    {bot.metadataReview && <div className={styles.info}><strong>Сведения на проверке</strong><p>До проверки пользователи видят прежнее описание {bot.name}.</p></div>}
    {!paused && <Card className={styles.card ?? ''}><div className={styles.wallet}><small>Кошелёк бота</small><strong>{formatBc(bot.balanceMinor ?? 0)}</strong><small>Доступно для разрешённых операций</small></div></Card>}
    {row('Публикации', paused ? '' : `${bot.publicationCount ?? 0} материала · 1 черновик`, () => void navigate(`${path}/publications`))}
    {!paused && row('Награды', '', () => void navigate(`${path}/rewards`))}
    {row('Подключения', '', () => void navigate(`${path}/connections`))}
    {row(paused ? 'История выпуска' : 'Параметры листинга', '', () => void navigate(`${path}/listing`))}
    {paused ? <Button onClick={() => void navigate('/owner/bots')}>К моим ботам</Button> : <Button variant="secondary" onClick={() => void navigate(`${path}/edit`, {state: {transition: 'back'}})}>{bot.metadataReview ? 'Статус изменений' : 'Изменить сведения'}</Button>}
  </section>;
}

export const reviewLabels = {in_review: 'Сведения на проверке', changes_requested: 'Нужно исправить профиль',
  approved: 'Профиль одобрен', rejected: 'Изменения профиля отклонены'};

export function ConnectedOwnerBot({bot}: {bot: RegisteredBot}): ReactElement {
  const navigate = useNavigate();
  const {state} = useLocation();
  const path = '/owner/bots/' + bot.botId;
  const {issue, review} = bot;
  const row = (title: string, url: string): ReactElement =>
    <button className={styles.row} type="button" onClick={(): void => {
      void navigate(url, {state: url.startsWith('/asset/') ? {fromPricing: true} : {ownerBack: true}});
    }}>
      <span>{title}<Icon name="chevron-right" /></span>
    </button>;
  const status = issue ? {awaiting_open: 'Ожидает открытия', listed: 'Торги открыты', suspended: 'Торги приостановлены',
    sell_only: 'Только продажа', settled: 'Расчёты завершены', delisted: 'Снят с торгов'}[issue.status] : 'Без торгов';
  return <section className={styles.page}>
    <div className={styles.identity}>
      <OwnerAvatar bot={bot} />
      <div><h1>{bot.name}</h1><p className={styles.muted}>@{bot.username}</p></div>
    </div>
    <Card className={styles.overview ?? ''}>
      <strong data-status={issue?.status}>{status}{issue && ' · ' + issue.symbol}</strong>
      {bot.profile.description && <p>{bot.profile.description}</p>}
      {bot.application && <ApplicationLink item={bot.application} />}
    </Card>
    {review && <div className={`${styles.warning} ${styles.review}`}>
      <strong>{reviewLabels[review.status]}</strong>{review.reason && <p>{review.reason}</p>}
    </div>}
    <div className={styles.menu}>
      {row('Публикации', path + '/publications')}
      {row('Профиль бота', path + '/profile')}
      {row('Кошелёк бота', path + '/wallet')}
      {row('Дивиденды', path + '/dividends')}
      {row('Награды', path + '/rewards')}
      {row('Подключения', path + '/connections')}
      {row('История операций', '/wallet/history?botId=' + bot.botId)}
      {issue && row('Параметры листинга', path + '/listing')}
      {issue && marketAvailable(issue.status) && row('На бирже', '/asset/' + issue.marketId)}
    </div>
    <Button variant="secondary" onClick={(): void => {void navigate(path, {replace: true, state});}}>Обновить</Button>
  </section>;
}
