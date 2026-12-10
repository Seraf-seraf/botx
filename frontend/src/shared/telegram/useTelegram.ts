import {createContext, useContext, useEffectEvent, useLayoutEffect, useRef} from 'react';
import {bindTelegramBack, readTelegramSnapshot} from './bridge';
import type {TelegramApp, TelegramSnapshot} from './bridge';

export interface TelegramContextValue {
  readonly app: TelegramApp | null;
  readonly state: TelegramSnapshot;
  readonly visibleHeight: number | undefined;
}

export const TelegramContext = createContext<TelegramContextValue>({
  app: null,
  state: readTelegramSnapshot(null, true),
  visibleHeight: undefined,
});

export function useTelegram(): TelegramContextValue {
  return useContext(TelegramContext);
}

export function useTelegramBack(
  onBack: (() => void) | undefined, {dialog = false, enabled = true}: {dialog?: boolean; enabled?: boolean} = {},
): void {
  const {app} = useTelegram();
  const hasBackAction = onBack !== undefined;
  const back = useEffectEvent(() => onBack?.());
  const isEnabled = useEffectEvent(() => enabled);
  const registration = useRef<ReturnType<typeof bindTelegramBack>>(undefined);
  useLayoutEffect(() => {
    if (!hasBackAction) return;
    const binding = bindTelegramBack(app, {onBack: () => back(), dialog, enabled: isEnabled()});
    registration.current = binding;
    return () => {
      binding?.dispose();
      registration.current = undefined;
    };
  }, [app, dialog, hasBackAction]);
  useLayoutEffect(() => {
    registration.current?.setEnabled(enabled);
  }, [enabled]);
}
