import {useLayoutEffect, useRef, useState} from 'react';
import type {CSSProperties, ReactElement, ReactNode} from 'react';
import {useLocation, useNavigationType} from 'react-router-dom';
import {getTelegramBackButton} from '../telegram/bridge';
import {useTelegram, useTelegramBack} from '../telegram/useTelegram';
import {BottomNav, tabs, serverTabs} from './BottomNav';
import {Icon} from './Icon';
import {ScreenBackContext} from './useScreenBackDisabled';
import styles from './AppShell.module.css';

const tabPaths = new Set([...tabs, ...serverTabs].map(({path}): string => path));

interface AppShellProps {
  children: ReactNode;
  title?: string;
  onBack?: () => void;
  backInDialog?: boolean;
  backDisabled?: boolean;
  backHidden?: boolean;
  backIconSize?: 20 | 24;
  pausedAsset?: boolean;
  brand?: string;
  compactHeader?: boolean;
  navigation?: 'demo' | 'server' | null;
}

export function AppShell({
  children, title = 'BOTX', onBack, backInDialog = false, backDisabled = false, backHidden = false,
  backIconSize = 20, pausedAsset = false, brand = 'BOTX', compactHeader = false, navigation = onBack ? null : 'demo',
}: AppShellProps): ReactElement {
  const {pathname, state: routeState} = useLocation();
  const main = useRef<HTMLElement>(null);
  const previousPath = useRef(pathname);
  const navigationType = useNavigationType();
  const {app, state, visibleHeight} = useTelegram();
  const [screenBackDisabled, setScreenBackDisabled] = useState(false);
  const disabled = backDisabled || screenBackDisabled;
  useTelegramBack(onBack, {enabled: !disabled && !backHidden});
  const {insets, stableHeight, expandedHeight} = state;
  // Telegram can still report the minimized stable height after expanding.
  // The visual viewport stays an upper bound when the keyboard is open.
  const hostHeight = Math.max(stableHeight ?? 0, expandedHeight ?? 0);
  const height = Math.min(hostHeight || Infinity, visibleHeight ?? Infinity);
  const viewportStyle = {
    '--botx-viewport': Number.isFinite(height) ? `${height}px` : undefined,
    '--botx-telegram-top': `${insets.top}px`,
    '--botx-telegram-right': `${insets.right}px`,
    '--botx-telegram-bottom': `${insets.bottom}px`,
    '--botx-telegram-left': `${insets.left}px`,
  } as CSSProperties;

  useLayoutEffect(() => {
    const element = main.current;
    if (!element) return;
    const previous = previousPath.current;
    previousPath.current = pathname;
    if (previous === pathname) return;
    element.scrollTo(0, 0);
    const screen = (path: string): string => path.replace(/\/(buy|sell)$/, '');
    if (screen(previous) === screen(pathname)) return;
    const back = routeState?.transition === 'back' || navigationType === 'POP' ||
      navigationType === 'REPLACE' && (previous.startsWith('/asset/') && tabPaths.has(pathname) ||
        previous.startsWith('/payments/') && pathname === '/balance' ||
        (previous.startsWith('/admin/listings/') || previous === '/admin/fees') && pathname === '/admin/listings');
    const transition = tabPaths.has(previous) && tabPaths.has(pathname)
      ? 'tab' : back ? 'back' : 'forward';
    delete element.dataset.transition;
    void element.offsetWidth;
    element.dataset.transition = transition;
  }, [pathname, navigationType, routeState]);

  const localBack = onBack && !backInDialog && !backHidden ? (
    <button type="button" className={styles.back} aria-label="Назад" disabled={disabled} onClick={onBack}>
      <Icon name="arrow-left" size={backIconSize} />
    </button>
  ) : null;

  return (
    <div className={app ? `${styles.shell} ${styles.telegram}` : styles.shell} style={viewportStyle} data-app-shell="" data-telegram-theme={state.theme}>
      {!app && (
        <header className={`${styles.header} ${pausedAsset ? styles.pausedHeader : ''} ${compactHeader ? styles.compactHeader : ''}`} aria-hidden={backInDialog || undefined}>
          {localBack}
          <span>{title}</span>
          {pausedAsset && <span className={styles.brand}>{brand}</span>}
        </header>
      )}
      {app && localBack && !getTelegramBackButton(app) && <div className={styles.fallbackNavigation}>{localBack}</div>}
      <main ref={main} className={styles.main} id="main-content">
        <ScreenBackContext.Provider value={setScreenBackDisabled}>{children}</ScreenBackContext.Provider>
      </main>
      {navigation && <BottomNav server={navigation === 'server'} />}
    </div>
  );
}
