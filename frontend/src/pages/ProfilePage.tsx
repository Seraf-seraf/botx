import {MenuButton, MenuLink} from '../shared/ui/MenuLink';
import {memo, useId, useState} from 'react';
import type {ReactElement} from 'react';
import {useLocation} from 'react-router-dom';
import {useTelegram} from '../shared/telegram/useTelegram';
import {Sheet, SheetClose} from '../shared/ui/Sheet';
import {Icon} from '../shared/ui/Icon';
import styles from './Pages.module.css';
import ownerStyles from '../features/owner/OwnerDashboard.module.css';

const achievements = [
  {title: 'Первая акция', icon: 'star', text: 'Купите первую акцию на бирже BOTX.'},
  {title: 'Серия 7 дней', icon: 'medal', text: 'Получайте ежедневный бонус семь дней подряд.'},
  {title: 'Рост портфеля', icon: 'trending-up', text: 'Стоимость ваших акций меняется вместе с котировками.'},
] as const;

const menu = [
  {title: 'Рейтинг игроков', icon: 'trophy', text: 'Рейтинг пока пуст.'},
  {title: 'Как играть', icon: 'help-circle', text: 'Выберите бота на бирже и купите его акции за виртуальные BC. Портфель показывает ваши акции, а ежедневный бонус можно забрать в разделе «Баланс».'},
  {title: 'Настройки', icon: 'settings', text: 'Данные игры сохраняются на этом устройстве.'},
] as const;

function ProfileLinks({admin}: {admin: boolean}): ReactElement {
  return <div>
    <MenuLink icon="receipt" to="/news" state={{newsBack: true}}>Новости</MenuLink>
    <MenuLink icon="briefcase" to="/owner/bots" state={{ownerBack: true}}>Мои боты</MenuLink>
    <MenuLink icon="settings" to="/integrations/mcp">Доступ агента (MCP)</MenuLink>
    {admin && <MenuLink icon="settings" to="/admin">Администрирование</MenuLink>}
  </div>;
}

export function ConnectedProfile({userId, admin}: {userId: string; admin: boolean}): ReactElement {
  const {state: {profile}} = useTelegram();
  return <div className={`${styles.page} ${styles.profile}`}>
    <h1>Профиль</h1>
    <div className={styles.profileName}>
      <strong>{profile.name || 'Игрок'}</strong>
      <span className={styles.caption}>BOTX №{userId}</span>
      {admin && <span className={styles.caption}>Администратор</span>}
    </div>
    <ProfileLinks admin={admin} />
  </div>;
}

export const ProfilePage = memo(function ProfilePage(): ReactElement {
  const {state: {profile}} = useTelegram();
  const location = useLocation();
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [info, setInfo] = useState<{title: string; text: string} | null>(null);
  const headingId = useId();
  const name = profile.name ?? '@username';

  return (
    <div className={`${styles.page} ${styles.profile} ${location.state?.ownerReturn === true ? ownerStyles.profileReturn : ''}`}>
      <h1>Профиль</h1>
      <div className={styles.profileIdentity}>
        <span className={styles.avatar}>
          {profile.avatar && !avatarFailed
            ? <img src={profile.avatar} referrerPolicy="no-referrer" alt="" onError={() => setAvatarFailed(true)} />
            : name === '@username' ? 'S' : name.replace(/^@/, '').slice(0, 1).toUpperCase()}
        </span>
        <div className={styles.profileName}>
          <strong>{name}</strong>
        </div>
      </div>
      <ProfileLinks admin />
      <section className={styles.section} aria-labelledby="achievements">
        <h2 id="achievements">Достижения</h2>
        <ul className={styles.achievements}>
          {achievements.map(({title, icon, text}) => (
            <li key={icon}>
              <button type="button" onClick={() => setInfo({title, text})}>
                <span><Icon name={icon} /></span>
                {title}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <ul className={styles.profileMenu}>
        {menu.map(({title, icon, text}) => (
          <li key={icon}>
            <MenuButton icon={icon} onClick={() => setInfo({title, text})}>{title}</MenuButton>
          </li>
        ))}
      </ul>
      {info && (
        <Sheet headingId={headingId} onClose={() => setInfo(null)}>
          <div className={styles.profileInfo}>
            <h2 id={headingId}>{info.title}</h2>
            <p>{info.text}</p>
            <SheetClose styled>Закрыть</SheetClose>
          </div>
        </Sheet>
      )}
    </div>
  );
});
