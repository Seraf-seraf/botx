import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ExecutionQuote, PersonalReceipt, TradeResult} from './contracts';
import {EconomyClient} from './economy-client';
import {TradingClient, validQuote, validResult} from './trading-client';

const issuedAt = '2026-12-30T12:00:00.000Z';
const marketId = '9';
const quoteId = '00000000-0000-4000-8000-000000000001';
const requestId = '00000000-0000-4000-8000-000000000002';

type QuoteOverrides = {[K in keyof ExecutionQuote]?: ExecutionQuote[K] | undefined};

function quote(overrides: QuoteOverrides = {}): ExecutionQuote {
  return {
    marketId,
    ticker: 'NEKO',
    side: 'buy',
    quantity: '3',
    issuedAt,
    serverTime: issuedAt,
    quoteId,
    expiresAt: '2026-12-30T12:00:03.000Z',
    state: 'active',
    version: 'PriceStrategyV3',
    priceBasis: 'average',
    spreadPercent: '10',
    marketRevision: '2',
    policyRevision: '3',
    beforePriceMinor: '24800',
    afterPriceMinor: '25000',
    availableMinor: '328000',
    positionQuantity: '0',
    reserveQuantity: '95',
    priceMinor: '24800',
    grossMinor: '74400',
    rate: '10',
    feeMinor: '7440',
    netMinor: '81840',
    ...overrides,
  } as ExecutionQuote;
}

function receipt(overrides: Partial<PersonalReceipt> = {}): PersonalReceipt {
  return {
    marketId,
    ticker: 'NEKO',
    side: 'buy',
    quantity: '3',
    priceMinor: '25000',
    grossMinor: '75000',
    rate: '10',
    feeMinor: '7500',
    netMinor: '82500',
    priceBasis: 'average',
    id: '84',
    operationId: '155',
    quoteId,
    executionMode: 'market',
    quotedGrossMinor: '74400',
    quotedFeeMinor: '7440',
    quotedNetMinor: '81840',
    executedAt: issuedAt,
    balanceMinor: '245500',
    costMinor: '82500',
    realizedMinor: '0',
    positionQuantity: '3',
    reserveQuantity: '92',
    ...overrides,
  };
}

function result(r: PersonalReceipt = receipt()): TradeResult {
  return {requestId, kind: 'trade', status: 'confirmed', createdAt: issuedAt, receipt: r};
}

function apiClient(fetcher: typeof fetch): TradingClient {
  vi.stubGlobal('fetch', fetcher);
  const api = new EconomyClient(vi.fn());
  return new TradingClient(api);
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('personal quote contract', () => {
  it('accepts a live quote only for the server fixed three-second lifetime', () => {
    expect(validQuote(quote())).toBe(true);
    expect(validQuote(quote({expiresAt: '2026-12-30T12:00:30.000Z'}))).toBe(false);
  });

  it('accepts a non-reserving preview without a quote id or expiry', () => {
    const preview = quote({quoteId: undefined, expiresAt: undefined, state: undefined});
    expect(validQuote(preview)).toBe(true);
  });

  it('keeps archived thirty-second quotes readable', () => {
    const historical = quote({
      version: 'PriceStrategyV2',
      priceBasis: 'unit',
      spreadPercent: undefined,
      expiresAt: '2026-12-30T12:00:30.000Z',
      state: undefined,
      serverTime: undefined,
    });
    expect(validQuote(historical, true)).toBe(true);
  });

  it('rejects market execution unless the exact pending order included slippage consent', () => {
    const pending = {userId: '1', requestId, command: {quote: quote(), allowSlippage: false}};
    expect(validResult(result(), pending)).toBe(false);
    expect(validQuote(quote())).toBe(true);
    expect(validResult(result(), {...pending, command: {...pending.command, allowSlippage: true}})).toBe(true);
  });

  it('checks the fee at equivalent decimal rates even when the totals add up', (): void => {
    const order = quote({rate: '0.5', feeMinor: '372', netMinor: '74772'});
    const pending = {userId: '1', requestId, command: {quote: order, allowSlippage: true}};
    const actual = receipt({rate: '0.50', quotedFeeMinor: '372', quotedNetMinor: '74772', feeMinor: '375', netMinor: '75375'});
    expect(validResult(result(actual), pending)).toBe(true);
    expect(validResult(result({...actual, feeMinor: '376', netMinor: '75376'}), pending)).toBe(false);
    expect(validQuote({...order, feeMinor: '373', netMinor: '74773'})).toBe(false);
  });

  it('requires quoted amounts to match the issued quote on a market receipt', () => {
    const pending = {userId: '1', requestId, command: {quote: quote(), allowSlippage: true}};
    expect(validResult(result(receipt({quotedGrossMinor: '74401'})), pending)).toBe(false);
    expect(validResult(result(receipt({quantity: '4'})), pending)).toBe(false);
  });
});

describe('TradingClient quote requests', () => {
  it('previews without reserving, issues by request id, recovers one active quote and cancels it', async () => {
    const calls: Array<{path: string; method: string; body: Record<string, unknown>}> = [];
    const client = apiClient(async (input, init): Promise<Response> => {
      const url = new URL(String(input), 'https://botx.test');
      const path = url.pathname.replace('/api/v1', '') + url.search;
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      calls.push({path, method: init?.method ?? 'GET', body});
      if (path === '/trade/preview') return Response.json(quote({quoteId: undefined, expiresAt: undefined, state: undefined}));
      if (path === '/trade/quotes' && init?.method === 'POST') return Response.json(quote());
      if (path === '/trade/quotes?marketId=9') return Response.json(quote());
      if (path === '/trade/quotes/cancel') return Response.json(quote({state: 'canceled'}));
      throw new Error('Unexpected request: ' + path);
    });
    client.open({id: '1', roles: ['player']});

    const signal = new AbortController().signal;
    const preview = await client.preview(marketId, 'buy', '3', signal);
    expect(preview).not.toHaveProperty('quoteId');
    await expect(client.issueQuote(marketId, 'buy', '3', requestId, signal)).resolves.toMatchObject({quoteId, state: 'active'});
    await expect(client.activeQuote(marketId, signal)).resolves.toMatchObject({quoteId, state: 'active'});
    await expect(client.cancelQuote(quoteId, signal)).resolves.toMatchObject({state: 'canceled'});
    expect(calls.map(({path, method}) => `${method} ${path}`)).toEqual([
      'POST /trade/preview',
      'POST /trade/quotes',
      'GET /trade/quotes?marketId=9',
      'POST /trade/quotes/cancel',
    ]);
    expect(calls[0]?.body).toEqual({marketId, side: 'buy', quantity: '3'});
    expect(calls[1]?.body).toEqual({requestId, marketId, side: 'buy', quantity: '3'});
    expect(calls[3]?.body).toEqual({quoteId});
  });

  it('sends allowSlippage only with the submitted quote confirmation', async () => {
    const posted: Array<{path: string; body: Record<string, unknown>}> = [];
    const client = apiClient(async (input, init): Promise<Response> => {
      const path = new URL(String(input), 'https://botx.test').pathname.replace('/api/v1', '');
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      posted.push({path, body});
      return Response.json({...result(), requestId: String(body.requestId)});
    });
    client.open({id: '1', roles: ['player']});
    await expect(client.submit({quote: quote(), allowSlippage: true})).resolves.toMatchObject({status: 'confirmed'});
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({path: '/trades', body: {requestId: expect.any(String), quoteId, allowSlippage: true}});
  });
});
