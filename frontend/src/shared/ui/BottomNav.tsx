import {memo} from 'react';
import type {ReactElement} from 'react';
import {NavLink, useLocation} from 'react-router-dom';
import type {NavLinkProps} from 'react-router-dom';
import {Icon} from './Icon';
import type {IconName} from './Icon';
import {useMarketPath} from './MarketNavigation';
import styles from './AppShell.module.css';

interface Tab {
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

export const BottomNav = memo(function BottomNav({server}: {server: boolean}): ReactElement {
  const {pathname, search, state} = useLocation();
  const marketPath = useMarketPath();
  const items = server ? serverTabs : tabs;
  const target = (path: string): Pick<NavLinkProps, 'to' | 'state' | 'replace'> => {
    if (!server) return {to: path};
    if (path === pathname) return {to: {pathname, search}, state, replace: true};
    return {to: path === '/markets' ? marketPath : path, state: {fromTab: true}};
  };
  return (
    <nav className={styles.navigation} aria-label="Разделы BOTX">
      {items.map(({path, label, icon}) => (
        <NavLink key={path} {...target(path)} end className={() => styles.navLink}>
          <Icon name={icon} />
          {label}
        </NavLink>
      ))}
    </nav>
  );
});
