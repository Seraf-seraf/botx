import {useState} from 'react';
import type {ReactElement} from 'react';
import {Icon} from './Icon';
import styles from './ui.module.css';

export function BotAvatar({username}: {username: string}): ReactElement {
  const [photo, setPhoto] = useState<{username: string; loaded: boolean}>();
  const loaded = photo?.username === username ? photo.loaded : undefined;
  if (loaded === false) return <Icon name="robot" />;
  return <span className={styles.botAvatar}>
    {!loaded && <Icon name="robot" />}
    <img key={username} alt="" loading="lazy" referrerPolicy="no-referrer"
      src={`https://t.me/i/userpic/320/${username}.jpg`}
      onLoad={() => setPhoto({username, loaded: true})}
      onError={() => setPhoto({username, loaded: false})} />
  </span>;
}
