import {StrictMode} from 'react';
import {render, screen} from '@testing-library/react';
import {afterEach, it, expect, vi} from 'vitest';
import {App} from './App';
afterEach((): void => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});
it('does not fall back to demo or repeat Telegram login under StrictMode', async (): Promise<void> => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  const fetch = vi.fn(async (): Promise<Response> => Response.json({code: 'replay'}, {status: 409}));
  vi.stubGlobal('fetch', fetch);
  localStorage.setItem('balance', '12345');
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  expect(await screen.findByText(/откройте.*Telegram/i)).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/12345/)).toBeNull();
});

it('shows a restored admin receipt before allowing another command', async () => {
  vi.stubEnv('VITE_DATA_SOURCE', 'server');
  vi.stubGlobal('Telegram', {WebApp: {platform: 'web', initData: 'signed'}});
  sessionStorage.setItem('botx.pending.1', 'key');
  vi.stubGlobal('fetch', async (path: string): Promise<Response> => {
    if (path.endsWith('/telegram'))
      return Response.json({accessToken: 'token', user: {id: '1', roles: ['admin', 'player']}});
    if (path.endsWith('/requests/key'))
      return Response.json({
        requestId: 'key',
        kind: 'issuance',
        operationId: '34',
        status: 'confirmed',
        amountMinor: '500',
      });
    return Response.json({availableMinor: '0', lockedMinor: '0', granted: true, grantId: '10', ready: true});
  });
  window.location.hash = '#/balance';
  render(<App />);
  expect(await screen.findByText(/Восстановлен результат.*34/)).toBeInTheDocument();
});
