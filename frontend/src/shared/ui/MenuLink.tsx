import type {ReactElement, ReactNode} from 'react';
import {Link} from 'react-router-dom';
import type {LinkProps} from 'react-router-dom';
import {Icon} from './Icon';
import type {IconName} from './Icon';
import styles from './ui.module.css';

interface MenuButtonProps {
  icon: IconName;
  children: ReactNode;
  onClick: () => void;
}

export function MenuButton({icon, children, onClick}: MenuButtonProps): ReactElement {
  return <button className={styles.menuLink} data-leading-icon={icon} type="button" onClick={onClick}>
    <Icon name={icon} size={20} />
    {children}
    <Icon name="chevron-right" size={18} />
  </button>;
}

export function MenuLink({icon, children, ...link}: LinkProps & {icon?: IconName}): ReactElement {
  return <Link {...link} className={styles.menuLink} data-leading-icon={icon}>
    {icon && <Icon name={icon} size={20} />}
    {children}
    <Icon name="chevron-right" size={18} />
  </Link>;
}
