import {useState} from 'react';
import type {ReactElement} from 'react';
import {Icon} from './Icon';
import styles from './ui.module.css';

export function BotAvatar({username}: {username: string}): ReactElement {
  const [failedUsername, setFailedUsername] = useState<string>();
  if (username === failedUsername) return <Icon name="robot" />;
  return <img key={username} className={styles.botAvatar} alt="" loading="lazy" referrerPolicy="no-referrer"
    src={`https://t.me/i/userpic/320/${username}.jpg`} onError={() => setFailedUsername(username)} />;
}
