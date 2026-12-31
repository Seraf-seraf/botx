import type {BotApplication, OwnedBot, RegisteredBot} from '../../shared/data/owner-contracts';
import {BotAvatar} from '../../shared/ui/BotAvatar';
import {Card} from '../../shared/ui/Card';
import formStyles from './ListingForm.module.css';
import {Fragment} from 'react';
import {botUsernameError, positiveId} from '../../shared/data/listing-contracts';
import type {ReactElement} from 'react';
import {Link, useNavigate} from 'react-router-dom';
import type {ListingDashboard, OwnerListingSource} from '../../shared/data/listing-contracts';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import {Icon} from '../../shared/ui/Icon';
import {OwnerBotCard} from './OwnerBotCard';
import styles from './OwnerDashboard.module.css';

export function OwnerDashboardPage({owner, source, now, readOnly}: {owner: ListingDashboard; source: Pick<OwnerListingSource, 'server' | 'reloadOwner'>; now: number; readOnly?: boolean}): ReactElement {
  const navigate = useNavigate();
  const add = (): void => { void navigate('/owner/applications/new', {state: {ownerBack: true}}); };
  const retry = (): void => { void source.reloadOwner(); };
  if (owner.status === 'loading') return <section className={styles.page}><h1>Мои боты</h1><div className={styles.skeletons} role="status" aria-label="Загрузка ботов"><div><i /><i /><i /></div><div><i /><i /><i /></div><div><i /><i /><i /></div></div></section>;
  if (owner.status === 'error' || owner.status === 'denied') {
    const denied = owner.status === 'denied';
    return <section className={styles.page}><h1>{denied ? 'Нет доступа' : 'Мои боты'}</h1><div className={`${styles.feedback} ${denied ? '' : styles.error}`}><EmptyState icon={denied ? 'help-circle' : 'x'} title={denied ? 'Управление недоступно' : 'Не удалось загрузить ботов'} description={denied ? 'У этого аккаунта нет прав владельца выбранного бота.' : 'Проверь соединение и попробуй снова.'}><Button onClick={retry}>{denied ? 'К своим ботам' : 'Повторить'}</Button></EmptyState></div></section>;
  }
  if (!owner.bots.length) return <section className={styles.page}><h1>Мои боты</h1><div className={styles.feedback}><EmptyState icon="briefcase" title="Добавь своего бота" description={source.server ? 'Подай заявку, чтобы разместить бота на BOTX.' : 'Подай заявку, чтобы разместить бота на BOTX и публиковать его обновления.'}>{!readOnly && <Button onClick={add}>Подать заявку</Button>}</EmptyState></div></section>;
  const entries = owner.bots.flatMap((bot) => {
    const application = owner.applications.find((item) => item.id === bot.applicationId);
    if (!application) return [];
    return [<Fragment key={application.id}>
      <OwnerBotCard bot={bot} application={application} now={now} />
      {source.server && application.managementVerification === 'verified' && bot.botId && positiveId(bot.botId) &&
        <Button variant="secondary" onClick={(): void => {void navigate('/owner/bots/' + bot.botId + '/wallet');}}>
          Кошелёк {bot.username}
        </Button>}
    </Fragment>];
  });
  const allListed = owner.bots.every((bot) => owner.applications.find((item) => item.id === bot.applicationId)?.status === 'listed');
  return <section className={styles.page}><h1>Мои боты</h1>{!allListed && <p className={styles.muted}>{source.server ? 'Заявки на листинг' : 'Публикации, баланс и заявки'}</p>}{entries}
    {!source.server && !allListed && <button className={styles.navigation} type="button" disabled><span>Публикации<Icon name="chevron-right" /></span></button>}
    {!readOnly && <div className={styles.actions}><Button onClick={add}>Добавить бота</Button></div>}
  </section>;
}

export function ApplicationLink({item, symbol, children}: {
  item: BotApplication; symbol?: string | undefined; children?: ReactElement | undefined;
}): ReactElement {
  const page = item.status !== 'draft' ? 'status' : item.verification === 'unverified' ? 'edit' : 'verification';
  const draft = {unverified: 'Черновик заявки', pending: 'Проверяем управление', failed: 'Нужно подтверждение',
    verified: 'Управление подтверждено'}[item.verification];
  const label = {draft, pending: 'На рассмотрении', revision: 'Нужны изменения', rejected: 'Заявка отклонена',
    approved: symbol ? 'Одобрен · ' + symbol : 'Одобрен'}[item.status];
  return <Link className={styles.application} to={'/owner/applications/' + item.id + '/' + page}>
    {children}
    <span>{label} · Заявка №{item.id}<Icon name="chevron-right" size={18} /></span>
  </Link>;
}

export function OwnerAvatar({bot}: {bot: RegisteredBot | undefined}): ReactElement {
  const username = bot?.username;
  const valid = typeof username === 'string' && username === username.trim() && !username.startsWith('@') && !botUsernameError(username);
  return <span className={styles.avatar}>{valid ? <BotAvatar username={username} /> : <Icon name="robot" />}</span>;
}

export function ConnectedOwnerDashboard({bots, listingPending}: {bots: OwnedBot[]; listingPending: boolean}): ReactElement {
  const navigate = useNavigate();
  const add = (): void => { void navigate('/owner/applications/new', {state: {ownerBack: true}}); };
  if (!bots.length) return <section className={styles.page}><h1>Мои боты</h1>
    <div className={styles.feedback}><EmptyState icon="briefcase" title="Добавь своего бота"
      description="Подтверди управление, чтобы публиковать новости и выдавать награды.">
      {!listingPending && <Button onClick={add}>Подать заявку</Button>}
    </EmptyState></div>
  </section>;
  return <section className={styles.page}>
    <h1>Мои боты</h1>
    {bots.map((bot: OwnedBot): ReactElement => {
      const account = 'botId' in bot ? bot : undefined;
      const path = '/owner/bots/' + account?.botId;
      const name = <div className={styles.identity}>
        <OwnerAvatar bot={account} />
        <div><strong>{bot.name || 'Новый бот'}</strong>{bot.username && <span>@{bot.username}</span>}</div>
      </div>;
      return <Card className={styles.botCard ?? ''} key={account ? path : 'application-' + bot.application?.id}>
        {account && <Link className={formStyles.cardLink} to={path} state={{ownerBack: true}}>{name}</Link>}
        {bot.application && <ApplicationLink item={bot.application} symbol={account?.issue?.symbol}>
          {account ? undefined : name}
        </ApplicationLink>}
        {account && <>
          <Button variant="secondary" onClick={(): void => {void navigate(path, {state: {ownerBack: true}});}}>В кабинет бота</Button>
          <Button variant="secondary" onClick={(): void => {void navigate(path + '/wallet');}}>Кошелёк @{bot.username}</Button>
        </>}
      </Card>;
    })}
    {!listingPending && <Button onClick={add}>Добавить бота</Button>}
  </section>;
}
