import {localDate, localTime, sameLocalDay} from '../../shared/ui/local-time';
import type {ReactElement} from 'react';
import {Link} from 'react-router-dom';
import type {OwnerApplication, OwnerCard} from '../../shared/data/listing-contracts';
import {Card} from '../../shared/ui/Card';
import {Icon} from '../../shared/ui/Icon';
import styles from './OwnerDashboard.module.css';
import formStyles from './ListingForm.module.css';

export function OwnerBotCard({bot, application, now}: {bot: OwnerCard; application: OwnerApplication; now: number}): ReactElement {
  const suffix = bot.symbol ? ` · ${bot.symbol}` : '';
  const status = application.status === 'draft' && application.managementVerification === 'pending' ? 'Проверяем управление' : application.status === 'draft' && application.managementVerification === 'verified' ? 'Управление подтверждено' : application.status === 'draft' && application.managementVerification === 'failed' ? 'Нужно подтверждение' : ({
    draft: 'Черновик заявки', pending: 'На рассмотрении', revision: 'Нужны изменения', approved: `Одобрен${suffix}`,
    listed: `Размещён${suffix}`, rejected: 'Заявка отклонена', suspended: `Торги приостановлены${suffix}`, delisted: 'Снят с торгов',
  } satisfies Record<OwnerApplication['status'], string>)[application.status];
  const date = application.submittedAt === undefined ? '' : localDate(application.submittedAt);
  const dateSuffix = date ? ` · ${date}` : '';
  const changed = bot.updatedAt === undefined ? '' : sameLocalDay(bot.updatedAt, now)
    ? `Изменён сегодня в ${localTime(bot.updatedAt)}`
    : `Изменён ${localDate(bot.updatedAt)}`;
  const balance = bot.balanceMinor === undefined ? '' : `${(bot.balanceMinor / 100).toLocaleString('ru-RU')} BC`;
  const listed = application.listedAt === undefined ? 'Торги открыты' : sameLocalDay(application.listedAt, now)
    ? 'Торги открыты сегодня' : `Торги открыты ${localDate(application.listedAt)}`;
  const approved = application.terms && 'id' in application.terms
    ? 'Заявка ' + (application.applicationNumber ?? application.id)
    : 'Торги ещё не открыты';
  const meta = application.status === 'draft' && application.managementVerification === 'pending' ? `Запрос ${application.applicationNumber ?? ''}${dateSuffix}`.trim() :
    application.status === 'draft' ? changed : application.status === 'pending' ? `Заявка ${application.applicationNumber ?? ''}${dateSuffix}`.trim() :
    application.status === 'approved' ? approved : application.status === 'suspended' ? [balance, 'Акции и история сохранены'].filter(Boolean).join(' · ') :
    application.status === 'listed' ? [balance, bot.publicationCount === undefined ? listed : `${bot.publicationCount} публикации`].filter(Boolean).join(' · ') :
    application.reason ?? '';
  const card = <Card className={styles.botCard ?? ''}>
    <div className={styles.identity}><span className={styles.robot}><Icon name="robot" size={32} /></span><div><strong>{bot.name || 'Новый бот'}</strong><span>{bot.username}</span></div></div>
    <strong className={styles.status}>{status}</strong>
    {meta && <p>{meta}</p>}
  </Card>;
  if (bot.botId && ['listed', 'suspended', 'delisted'].includes(application.status)) return <Link to={`/owner/bots/${encodeURIComponent(bot.botId)}`} className={formStyles.cardLink}>{card}</Link>;
  return application.status === 'draft' ? <Link to={`/owner/applications/${encodeURIComponent(application.id)}/${application.verification ? 'verification' : 'edit'}`} className={formStyles.cardLink}>{card}</Link> : (['pending', 'revision', 'rejected', 'approved'].includes(application.status) || application.status === 'listed' && Boolean(application.input)) ? <Link to={`/owner/applications/${encodeURIComponent(application.id)}/status`} className={formStyles.cardLink}>{card}</Link> : card;
}
