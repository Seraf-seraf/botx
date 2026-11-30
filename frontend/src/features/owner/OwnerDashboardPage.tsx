import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import type {AppDataSource} from '../../shared/data/contracts';
import type {OwnerState} from '../../shared/data/owner-contracts';
import {Button} from '../../shared/ui/Button';
import {EmptyState} from '../../shared/ui/EmptyState';
import {Icon} from '../../shared/ui/Icon';
import {OwnerBotCard} from './OwnerBotCard';
import styles from './OwnerDashboard.module.css';

export function OwnerDashboardPage({owner, source, now}: {owner: OwnerState; source: AppDataSource; now: number}): ReactElement {
  const navigate = useNavigate();
  const add = (): void => { void navigate('/owner/applications/new'); };
  const retry = (): void => { void source.reloadOwner(); };
  if (owner.status === 'loading') return <section className={styles.page}><h1>Мои боты</h1><div className={styles.skeletons} role="status" aria-label="Загрузка ботов"><div><i /><i /><i /></div><div><i /><i /><i /></div><div><i /><i /><i /></div></div></section>;
  if (owner.status === 'error' || owner.status === 'denied') {
    const denied = owner.status === 'denied';
    return <section className={styles.page}><h1>{denied ? 'Нет доступа' : 'Мои боты'}</h1><div className={`${styles.feedback} ${denied ? '' : styles.error}`}><EmptyState icon={denied ? 'help-circle' : 'x'} title={denied ? 'Управление недоступно' : 'Не удалось загрузить ботов'} description={denied ? 'У этого аккаунта нет прав владельца выбранного бота.' : 'Проверь соединение и попробуй снова.'}><Button onClick={retry}>{denied ? 'К своим ботам' : 'Повторить'}</Button></EmptyState></div></section>;
  }
  if (!owner.bots.length) return <section className={styles.page}><h1>Мои боты</h1><div className={styles.feedback}><EmptyState icon="briefcase" title="Добавь своего бота" description="Подай заявку, чтобы разместить бота на BOTX и публиковать его обновления."><Button onClick={add}>Подать заявку</Button></EmptyState></div></section>;
  const entries = owner.bots.flatMap((bot) => {
    const application = owner.applications.find((item) => item.id === bot.applicationId);
    return application ? [<OwnerBotCard key={bot.botId} bot={bot} application={application} now={now} />] : [];
  });
  const allListed = owner.bots.every((bot) => owner.applications.find((item) => item.id === bot.applicationId)?.status === 'listed');
  return <section className={styles.page}><h1>Мои боты</h1>{!allListed && <p className={styles.muted}>Публикации, баланс и заявки</p>}{entries}
    {!allListed && <button className={styles.navigation} type="button" disabled><span>Публикации<Icon name="chevron-right" /></span><small>Черновики и результаты проверки</small></button>}
    <div className={styles.actions}><Button onClick={add}>Добавить бота</Button></div>
  </section>;
}
