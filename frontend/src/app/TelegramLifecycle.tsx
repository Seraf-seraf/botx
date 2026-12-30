import {useEffect, useState} from 'react';
import type {ReactElement, ReactNode} from 'react';
import {getTelegramApp, readTelegramSnapshot, setTelegramColors, startTelegram, subscribeTelegram} from '../shared/telegram/bridge';
import {TelegramContext} from '../shared/telegram/useTelegram';
import type {TelegramContextValue} from '../shared/telegram/useTelegram';

// A collapsed Telegram bar cannot fit even the tab bar and vertical page padding.
const shellChromeHeightPx = 80 + 22 + 24;

function readContext(): TelegramContextValue {
  const app = getTelegramApp(window);
  const viewport = window.visualViewport;
  const state = readTelegramSnapshot(app, !document.hidden);
  const chromeHeightPx = shellChromeHeightPx + state.insets.top + state.insets.bottom;
  const usable = (height: number | undefined): number | undefined =>
    height !== undefined && height > chromeHeightPx ? height : undefined;
  return {
    app,
    state: {...state, stableHeight: usable(state.stableHeight), expandedHeight: usable(state.expandedHeight)},
    visibleHeight: viewport?.height && viewport.scale === 1 ? viewport.height : undefined,
  };
}

export function TelegramLifecycle({children}: {children: ReactNode}): ReactElement {
  const [context, setContext] = useState(readContext);
  const {app} = context;

  useEffect(() => {
    let backgroundHeight: number | undefined;
    const refresh = (): void => {
      const next = readContext();
      const {active, stableHeight} = next.state;
      if (!active) backgroundHeight = stableHeight;
      // A late viewportChanged may still report the minimized bar after activation.
      // Keep the last usable size, capped by the browser when the keyboard opens.
      if (!stableHeight || stableHeight === backgroundHeight) {
        setContext(({state}) => state.stableHeight && (!stableHeight || state.stableHeight > stableHeight)
          ? {...next, state: {...next.state, stableHeight: state.stableHeight}}
          : next);
      } else {
        setContext(next);
      }
    };
    const viewport = window.visualViewport;
    const applyColors = (): void => {
      const color = getComputedStyle(document.documentElement).getPropertyValue('--botx-bg').trim();
      if (color) setTelegramColors(app, color);
    };
    const unsubscribe = subscribeTelegram(app, (event) => {
      if (event === 'viewportChanged') backgroundHeight = undefined;
      refresh();
      if (event === 'themeChanged') applyColors();
    });

    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('resize', refresh);
    viewport?.addEventListener('resize', refresh);
    applyColors();
    startTelegram(app);
    refresh();

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('resize', refresh);
      viewport?.removeEventListener('resize', refresh);
    };
  }, [app]);

  return <TelegramContext.Provider value={context}>{children}</TelegramContext.Provider>;
}
