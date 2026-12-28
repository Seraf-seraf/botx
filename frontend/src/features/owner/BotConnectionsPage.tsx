import type {ReactElement} from 'react';
import {useNavigate} from 'react-router-dom';
import type {AppSnapshot} from '../../shared/data/contracts';
import {Icon} from '../../shared/ui/Icon';
import styles from './OwnerBotProfile.module.css';

export function BotConnectionsPage({snapshot, botId}: {snapshot: AppSnapshot; botId: string}): ReactElement {
  const navigate = useNavigate();
  const bot = snapshot.owner.bots.find((item) => item.botId === botId);
  const row = (title: string, connected: boolean, detail: string, path: string): ReactElement => <button className={styles.row} onClick={() => void navigate(path, {state: {ownerConnection: botId}})}><span>{title}<Icon name="chevron-right" /></span><small>{connected ? 'Подключён' : 'Не подключён'} · {detail}</small></button>;
  return <section className={styles.page}><h1>Подключения</h1><p className={styles.muted}>{bot?.name}</p>{row('HTTP API', snapshot.integrations.api.connected, 'Баланс и платежи', '/integrations/api')}{row('Bot2Bot MCP', snapshot.integrations.api.connected, 'Права бота · отдельная авторизация', '/integrations/api')}<div className={styles.info}><strong>Полномочия подключения</strong><p>Список разрешений и их отзыв доступны в настройках каждого подключения.</p></div></section>;
}
