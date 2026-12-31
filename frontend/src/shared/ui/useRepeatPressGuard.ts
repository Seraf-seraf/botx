import {useEffect, useState} from 'react';
import type {MouseEvent} from 'react';

const REPEAT_PRESS_GUARD_MS = 350;

// A second tap can land on a different action when the next step replaces the button.
export function useRepeatPressGuard(): readonly [boolean, (event?: MouseEvent<HTMLButtonElement>) => void] {
  const [guarded, setGuarded] = useState(false);

  useEffect((): (() => void) | undefined => {
    if (!guarded) return;
    const timer = window.setTimeout((): void => setGuarded(false), REPEAT_PRESS_GUARD_MS);
    return (): void => window.clearTimeout(timer);
  }, [guarded]);

  function guard(event?: MouseEvent<HTMLButtonElement>): void {
    // Keyboard activation has no tap coordinates and does not follow a layout shift.
    if (event?.detail !== 0) setGuarded(true);
  }

  return [guarded, guard];
}
