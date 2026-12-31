import {useLayoutEffect, useState} from 'react';

// Very long invoice lifetimes can exceed the browser's signed 32-bit timer.
const maxTimerMs = 2_147_483_647;

export function useInvoiceExpired(expiresAt: string | undefined): boolean {
  const [expired, setExpired] = useState<string>();
  useLayoutEffect((): (() => void) | undefined => {
    if (!expiresAt) return;
    let timer: number | undefined;
    const check = (): void => {
      window.clearTimeout(timer);
      const remainingMs = Date.parse(expiresAt) - Date.now();
      if (remainingMs <= 0) setExpired(expiresAt);
      else timer = window.setTimeout(check, Math.min(remainingMs, maxTimerMs));
    };
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    return (): void => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
    };
  }, [expiresAt]);
  return expiresAt !== undefined && expired === expiresAt;
}
