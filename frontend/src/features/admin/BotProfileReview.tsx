import type {ReactElement} from 'react';
import type {RegisteredBot, BotProfile} from '../../shared/data/owner-contracts';
import {Card} from '../../shared/ui/Card';
import {DecisionForm} from '../news/PublicationDecisionPage';
import type {DecisionProps} from '../news/PublicationDecisionPage';
import styles from './AdminPublicationModerationPage.module.css';

function Profile({heading, profile}: {heading: string; profile: BotProfile}): ReactElement {
  return <div className={styles.notice}>
    <strong>{heading}</strong>
    <p>{profile.category || 'Без категории'}</p>
    <p className={styles.body}>{profile.description || 'Нет описания'}</p>
    <p>{profile.links || 'Без ссылки'}</p>
  </div>;
}

export function BotProfileReview({bot, ...props}: DecisionProps & {bot: RegisteredBot}): ReactElement {
  if (!bot.review) return <p role="alert">Профиль недоступен.</p>;
  return <Card className={styles.card ?? ''}>
    <h2>{bot.name}</h2>
    <p className={styles.caption}>@{bot.username} · Бот №{bot.botId} · Версия {bot.revision}</p>
    <Profile heading="Опубликовано" profile={bot.profile} />
    <Profile heading="На проверке" profile={bot.review.profile} />
    <DecisionForm {...props} labels={{approve: 'Одобрить изменения', return: 'Вернуть изменения', reject: 'Отклонить изменения'}} />
  </Card>;
}
