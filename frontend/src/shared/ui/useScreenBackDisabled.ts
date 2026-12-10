import {createContext, useContext, useLayoutEffect} from 'react';

export const ScreenBackContext = createContext<((disabled: boolean) => void) | undefined>(undefined);

export function useScreenBackDisabled(disabled: boolean): void {
  const setDisabled = useContext(ScreenBackContext);
  useLayoutEffect(() => {
    setDisabled?.(disabled);
    return () => setDisabled?.(false);
  }, [disabled, setDisabled]);
}
