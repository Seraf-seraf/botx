import {memo} from 'react';
import type {ReactElement} from 'react';
import {NavLink} from 'react-router-dom';
import {Icon} from './Icon';
import type {IconName} from './Icon';
import styles from './AppShell.module.css';

export interface Tab {
  path: string;
  label: string;
  icon: IconName;
}

export const tabs: readonly Tab[] = [
  {path: '/', label: 'Биржа', icon: 'chart-line'},
  {path: '/portfolio', label: 'Портфель', icon: 'briefcase'},
  {path: '/balance', label: 'Баланс', icon: 'wallet'},
  {path: '/profile', label: 'Профиль', icon: 'user-circle'},
];

export const serverTabs = tabs.map((tab: Tab): Tab => tab.path === '/' ? {...tab, path: '/markets'} : tab);

export const BottomNav = memo(function BottomNav({items}: {items: readonly Tab[]}): ReactElement {
  return (
    <nav className={styles.navigation} aria-label="Разделы BOTX">
      {items.map(({path, label, icon}) => (
        <NavLink key={path} to={path} end className={() => styles.navLink}>
          <Icon name={icon} />
          {label}
        </NavLink>
      ))}
    </nav>
  );
});
