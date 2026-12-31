import {useLayoutEffect, useState} from 'react';

// The system clock can advance while a browser timeout still has time left.
const CLOCK_RECHECK_MS = 1_000;

export function useInvoiceExpired(expiresAt: string | undefined): boolean {
  const [expired, setExpired] = useState<string>();
  useLayoutEffect((): (() => void) | undefined => {
    if (!expiresAt) return;
    const deadline = Date.parse(expiresAt);
    let timer: number | undefined;
    const check = (): void => {
      window.clearTimeout(timer);
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) setExpired(expiresAt);
      else timer = window.setTimeout(check, Math.min(remainingMs, CLOCK_RECHECK_MS));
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
