import {createContext, useContext, useState} from 'react';
import type {ReactElement} from 'react';
import {useLocation} from 'react-router-dom';

const MarketPath = createContext('/markets');

export function useMarketPath(): string {
  return useContext(MarketPath);
}

// Keep the last player list for links back to the exchange in this session.
// Direct URLs, including an explicit reset to /markets, always take precedence.
export function MarketNavigation({children}: {children: ReactElement}): ReactElement {
  const {pathname, search} = useLocation();
  const [path, remember] = useState('/markets');
  if (pathname === '/markets' && path !== pathname + search) remember(pathname + search);
  return <MarketPath value={path}>{children}</MarketPath>;
}
