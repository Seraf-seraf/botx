import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import * as integrations from '../../shared/data/integrations-client';
import {ExternalAgentRequest} from './McpAccessPage';

const hidden = Object.getOwnPropertyDescriptor(document, 'hidden');

beforeAll((): void => {
  Object.defineProperty(document, 'hidden', {configurable: true, value: false});
});

afterAll((): void => {
  if (hidden) Object.defineProperty(document, 'hidden', hidden);
  else Reflect.deleteProperty(document, 'hidden');
});

afterEach((): void => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ExternalAgentRequest', () => {
  it('retries a temporary network failure when the browser returns', async (): Promise<void> => {
    vi.useFakeTimers();
    const finish = vi.spyOn(integrations, 'finishAgentLogin')
      .mockRejectedValueOnce(new TypeError('Network unavailable')).mockResolvedValue(undefined);
    render(<ExternalAgentRequest code="agent-code" browser />);

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Ждём подтверждения в Telegram')).toBeVisible();
    await act(async () => { fireEvent.focus(window); await Promise.resolve(); });
    expect(finish).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Ждём подтверждения в Telegram')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('serializes overlapping resume events and runs one queued poll', async (): Promise<void> => {
    vi.useFakeTimers();
    let resolveFirst!: (url: string | undefined) => void;
    const pending = new Promise<string | undefined>((resolve) => {resolveFirst = resolve;});
    const finish = vi.spyOn(integrations, 'finishAgentLogin').mockReturnValueOnce(pending).mockResolvedValue(undefined);
    render(<ExternalAgentRequest code="agent-code" browser />);

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    fireEvent.focus(window);
    fireEvent(window, new Event('pageshow'));
    fireEvent(window, new Event('online'));
    expect(finish).toHaveBeenCalledTimes(1);
    await act(async () => { resolveFirst(undefined); await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(finish).toHaveBeenCalledTimes(2);
  });

  it('stops after a final authorization error', async (): Promise<void> => {
    vi.useFakeTimers();
    const finish = vi.spyOn(integrations, 'finishAgentLogin')
      .mockRejectedValue(new integrations.AgentLoginError(false, 403));
    render(<ExternalAgentRequest code="agent-code" browser />);

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось завершить подключение.');
    fireEvent.focus(window);
    fireEvent(window, new Event('pageshow'));
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it('aborts a pending request at the five-minute deadline', async (): Promise<void> => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T16:00:00Z'));
    let signal: AbortSignal | undefined;
    const finish = vi.spyOn(integrations, 'finishAgentLogin').mockImplementation((_code, requestSignal) => {
      signal = requestSignal;
      return new Promise(() => {});
    });
    render(<ExternalAgentRequest code="agent-code" browser />);

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(finish).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 2000); });
    expect(signal?.aborted).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent('Время подтверждения истекло.');
    expect(finish).toHaveBeenCalledOnce();
  });
});

describe('finishAgentLogin', () => {
  it.each([[400, false], [403, false], [410, false], [408, true], [429, true], [503, true]])(
    'classifies HTTP %i as retryable=%s', async (status, retryable): Promise<void> => {
      vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => new Response(null, {status})));
      await expect(integrations.finishAgentLogin('agent-code', new AbortController().signal))
        .rejects.toMatchObject({retryable});
    },
  );

  it.each([null, {}, {redirectUri: 'not a URL'}, {redirectUri: 'http://example.com/callback?code=x'}])(
    'treats a malformed or untrusted redirect response as final', async (body): Promise<void> => {
      vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => Response.json(body)));
      await expect(integrations.finishAgentLogin('agent-code', new AbortController().signal))
        .rejects.toMatchObject({retryable: false});
    },
  );

  it('keeps an approved HTTPS callback available for OAuth', async (): Promise<void> => {
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> =>
      Response.json({redirectUri: 'https://chatgpt.com/connector/oauth/callback?code=one-time-code'})));
    await expect(integrations.finishAgentLogin('agent-code', new AbortController().signal))
      .resolves.toBe('https://chatgpt.com/connector/oauth/callback?code=one-time-code');
  });
});
