import {act, renderHook} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {useInvoiceExpired} from './useInvoiceExpired';

afterEach((): void => {
  vi.useRealTimers();
});

it('expires a visible invoice after a wall clock jump without a visibility event', (): void => {
  vi.useFakeTimers();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const {result} = renderHook((): boolean => useInvoiceExpired(expiresAt));
  expect(result.current).toBe(false);
  vi.setSystemTime(Date.parse(expiresAt));
  act((): void => {vi.advanceTimersByTime(1_000);});
  expect(result.current).toBe(true);
});

it('honours the last fraction of a second and cancels the previous invoice timer', (): void => {
  vi.useFakeTimers();
  const first = new Date(Date.now() + 50).toISOString();
  const second = new Date(Date.now() + 1_250).toISOString();
  const {result, rerender, unmount} = renderHook((time: string): boolean => useInvoiceExpired(time), {initialProps: first});
  rerender(second);
  act((): void => {vi.advanceTimersByTime(1_249);});
  expect(result.current).toBe(false);
  act((): void => {vi.advanceTimersByTime(1);});
  expect(result.current).toBe(true);
  rerender(new Date(Date.now() + 60_000).toISOString());
  expect(result.current).toBe(false);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
