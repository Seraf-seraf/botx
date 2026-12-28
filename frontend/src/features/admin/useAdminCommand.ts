import {useEffect, useEffectEvent, useRef, useSyncExternalStore} from 'react';
import type {Receipt} from '../../shared/data/economy-client';
import type {ServerSource} from '../../shared/data/server-source';

// An explicit status check belongs only to the form that submitted this request.
export function useAdminCommand(source: ServerSource, settle: (receipt: Receipt) => void): {
  busy: boolean;
  pending: boolean;
  send: (path: string, body: object, method?: string) => Promise<void>;
} {
  const {busy, pending, recovered} = useSyncExternalStore(source.subscribe, source.snapshot);
  const unresolved = useRef<string | undefined>(undefined);
  const onRecovery = useEffectEvent(settle);
  useEffect((): void => {
    if (!unresolved.current || recovered?.requestId !== unresolved.current) return;
    unresolved.current = undefined;
    onRecovery(recovered);
  }, [recovered]);

  async function send(path: string, body: object, method = 'POST'): Promise<void> {
    let result: Receipt;
    try {
      result = await source.command(path, body, method);
    } catch (error: unknown) {
      unresolved.current = source.pendingRequestId;
      throw error;
    }
    settle(result);
  }
  return {busy, pending, send};
}
