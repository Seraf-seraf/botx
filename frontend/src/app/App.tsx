import {ServerRoutes} from './ServerRoutes';
import {useEffect, useState} from 'react';
import type {ReactElement} from 'react';
import {createHashRouter, RouterProvider} from 'react-router-dom';
import type {AppDataSource} from '../shared/data/contracts';
import {createAppDataSource} from '../shared/data/createAppDataSource';
import {AppRoutes} from './routes';
import {TelegramLifecycle} from './TelegramLifecycle';

export function App({source}: {source?: AppDataSource}): ReactElement {
  return source ? <DemoApp source={source} /> : <ConfiguredApp />;
}

// The browser entry has no injected source. Keep its choice static so
// Vite can discard the demo router and fixtures from a server build.
export function ConfiguredApp(): ReactElement {
  if (import.meta.env.VITE_DATA_SOURCE === 'server')
    return (
      <TelegramLifecycle>
        <ServerRoutes />
      </TelegramLifecycle>
    );
  return <DemoApp />;
}

function DemoApp({source: suppliedSource}: {source?: AppDataSource}): ReactElement {
  const [source] = useState(() => suppliedSource ?? createAppDataSource());
  const [router, setRouter] = useState<ReturnType<typeof createHashRouter>>();
  useEffect(() => {
    const instance = createHashRouter([{path: '*', element: <AppRoutes source={source} />}]);
    // Router initialization registers listeners; the effect ensures StrictMode cleanup.
    // oxlint-disable-next-line react/set-state-in-effect -- Router creation and disposal are coupled.
    setRouter(instance);
    return () => instance.dispose();
  }, [source]);
  return <TelegramLifecycle>{router && <RouterProvider router={router} />}</TelegramLifecycle>;
}
