import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ExecutionQuote, PersonalReceipt} from './contracts';
import {EconomyClient} from './economy-client';
import {IntegrationsClient} from './integrations-client';
import type {AgentIntent} from './integrations-client';

const quoteId = '00000000-0000-4000-8000-000000000001';
const intentRequestId = '00000000-0000-4000-8000-000000000002';

function intent(status: AgentIntent['status'] = 'pending', mode: 'market' | 'fixed' = 'fixed'): AgentIntent {
  const now = Date.now();
  const serverTime = new Date(now).toISOString();
  const quote: ExecutionQuote = {
    marketId: '9', ticker: 'NEKO', side: 'buy', quantity: '3', quoteId,
    issuedAt: serverTime, serverTime, expiresAt: new Date(now + 3_000).toISOString(), state: 'active', agent: true,
    version: 'PriceStrategyV3', priceBasis: 'average', spreadPercent: '10', marketRevision: '2', policyRevision: '3',
    beforePriceMinor: '24800', afterPriceMinor: '25000', availableMinor: '328000',
    positionQuantity: '0', reserveQuantity: '95', priceMinor: '24800', grossMinor: '74400',
    rate: '10', feeMinor: '7440', netMinor: '81840',
  };
  const receipt: PersonalReceipt = {
    marketId: '9', ticker: 'NEKO', side: 'buy', quantity: '3', priceMinor: '25000', grossMinor: '75000',
    rate: '10', feeMinor: '7500', netMinor: '82500', priceBasis: 'average', id: '84', operationId: '155',
    quoteId, executionMode: mode, quotedGrossMinor: '74400', quotedFeeMinor: '7440', quotedNetMinor: '81840',
    ...(mode === 'fixed' ? {priceMinor: '24800', grossMinor: '74400', feeMinor: '7440', netMinor: '81840',
      balanceMinor: '246160', costMinor: '81840'} : {}),
    executedAt: serverTime, balanceMinor: '245500', costMinor: '82500', realizedMinor: '0',
    positionQuantity: '3', reserveQuantity: '92',
  };
  return {
    id: '71', requestId: intentRequestId, connectionId: '2', clientId: 'chatgpt', userId: '1',
    target: '9', revision: '4', expiresAt: quote.expiresAt!,
    audience: 'client', kind: 'buy_shares', quoteId, terms: quote,
    status,
    ...(status === 'confirmed' ? {decidedAt: serverTime, result: {
      requestId: intentRequestId, kind: 'trade' as const, status: 'confirmed' as const,
      createdAt: serverTime, receipt,
    }} : {}),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('bot dividend proposals', () => {
  const terms = {
    requestId: intentRequestId, botId: '23', username: 'market_bot', reason: 'Смена ставок',
    expectedRevision: '0', expectedDefaultRevision: '0', expectedDividendDay: '2027-01-03', before: {},
    resetValues: {dividendEnabled: 'true', dividendBaseRate: '1', dividendMaxBonusRate: '2', dividendCostShareRate: '66.67'},
    values: {dividendEnabled: 'false', dividendBaseRate: '100'},
  };
  const proposal = {
    id: '71', requestId: intentRequestId, connectionId: '2', clientId: 'chatgpt', userId: '1',
    target: '23', revision: '1', expiresAt: '2027-01-02T00:00:00Z', audience: 'admin',
    kind: 'set_bot_dividend_settings', status: 'pending', terms,
  };

  function read(changes: Record<string, unknown>, admin = true): Promise<{item: AgentIntent; active: boolean}> {
    const api = new EconomyClient(vi.fn());
    vi.spyOn(api, 'request').mockResolvedValueOnce({...proposal, terms: {...terms, ...changes}})
      .mockResolvedValueOnce({items: [{id: '2', ownerId: '1', revision: '1', clientId: 'chatgpt', audience: 'admin'}]});
    const client = new IntegrationsClient(api, vi.fn());
    client.open({id: '1', roles: admin ? ['admin'] : ['player']});
    return client.intent('71', new AbortController().signal);
  }

  it('accepts both initial revisions and a reset without replacements', async (): Promise<void> => {
    await expect(read({})).resolves.toMatchObject({active: true, item: proposal});
    await expect(read({expectedRevision: '1', before: {dividendBaseRate: '0'},
      values: undefined, clear: ['dividendBaseRate']})).resolves.toMatchObject({active: true});
  });

  it('denies a player the same proposal', async (): Promise<void> => {
    await expect(read({}, false)).rejects.toThrow('Invalid integration response');
  });

  it.each([
    {botId: '24'}, {username: '@invalid'}, {requestId: 'different'}, {expectedDefaultRevision: -1},
    {expectedRevision: '-1'}, {expectedDividendDay: '2027-02-29'}, {reason: ' '},
    {values: {}}, {before: null}, {resetValues: {dividendBaseRate: '1'}},
    {values: {sellRate: '1'}}, {values: {dividendEnabled: 'yes'}}, {values: {dividendCostShareRate: '100.0001'}},
    {clear: ['dividendMaxBonusRate']}, {before: {dividendBaseRate: '0'}, clear: ['dividendBaseRate']},
    {before: {dividendMaxBonusRate: '2'}, clear: ['dividendMaxBonusRate', 'dividendMaxBonusRate']},
    {publication: {}},
  ])('does not present malformed terms %j', async (changes: Record<string, unknown>): Promise<void> => {
    await expect(read(changes)).rejects.toThrow('Invalid integration response');
  });
});

describe('IntegrationsClient trade intent consent', () => {
  it('includes the connection lookup delay in the client-side intent age', async () => {
    vi.stubGlobal('fetch', async (input: string): Promise<Response> => {
      const path = new URL(input, 'https://botx.test').pathname;
      if (path === '/api/v1/me/agent-intents/71') return Response.json(intent());
      if (path === '/api/v1/me/agent-connections') {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return Response.json({items: [{id: '2', ownerId: '1', revision: '1', clientId: 'chatgpt', audience: 'client'}]});
      }
      throw new Error('Unexpected request: ' + path);
    });
    const client = new IntegrationsClient(new EconomyClient(vi.fn()), vi.fn());
    client.open({id: '1', roles: ['player']});

    const result = await client.intent('71', new AbortController().signal);
    expect(result.active).toBe(true);
    expect(performance.now() - result.item.clientRequestedAtMs!).toBeGreaterThanOrEqual(35);
  });

  it('confirms the fixed quote once without slippage consent', async (): Promise<void> => {
    const response = intent('confirmed');
    const calls: Array<{path: string; body: Record<string, unknown>; stored: string}> = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
      const path = new URL(input, 'https://botx.test').pathname;
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      const stored = Object.keys(sessionStorage).map((key: string) => sessionStorage.getItem(key) ?? '').join('\n');
      calls.push({path, body, stored});
      return Response.json(response);
    });
    const api = new EconomyClient(vi.fn());
    const confirmed = vi.fn();
    const client = new IntegrationsClient(api, confirmed);
    client.open({id: '1', roles: ['player']});

    await expect(client.decide(intent(), 'confirm')).resolves.toMatchObject({status: 'confirmed'});
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/api/v1/me/agent-intents/71/confirm');
    expect(calls[0]?.body).toEqual({expectedRevision: '4', requestId: expect.any(String)});
    expect(calls[0]?.stored).not.toContain('allowSlippage');
    expect(confirmed).toHaveBeenCalledTimes(1);
  });

  it('does not infer consent from a market receipt in a live response', async (): Promise<void> => {
    vi.stubGlobal('fetch', async (): Promise<Response> => Response.json(intent('confirmed', 'market')));
    const confirmed = vi.fn();
    const client = new IntegrationsClient(new EconomyClient(vi.fn()), confirmed);
    client.open({id: '1', roles: ['player']});
    await expect(client.decide(intent(), 'confirm')).rejects.toThrow();
    expect(confirmed).not.toHaveBeenCalled();
    expect(client.unresolved).toBe(true);
  });

  it('keeps historical market receipts readable', async (): Promise<void> => {
    vi.stubGlobal('fetch', async (): Promise<Response> => Response.json(intent('confirmed', 'market')));
    const client = new IntegrationsClient(new EconomyClient(vi.fn()), vi.fn());
    client.open({id: '1', roles: ['player']});
    await expect(client.intent('71', new AbortController().signal)).resolves.toMatchObject({
      active: false, item: {status: 'confirmed', result: {receipt: {executionMode: 'market'}}},
    });
  });
});
