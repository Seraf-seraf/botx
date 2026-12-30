import {render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {describe, expect, it, vi} from 'vitest';
import type {ExecutionQuote} from '../../shared/data/contracts';
import type {AgentIntent} from '../../shared/data/integrations-client';
import {EconomyClient} from '../../shared/data/economy-client';
import {IntegrationsClient} from '../../shared/data/integrations-client';
import {AgentConfirmationPage, intentName} from './AgentConfirmationPage';

function clientIntent(quantity: string, side: 'buy' | 'sell' = 'buy'): AgentIntent {
  const issuedAt = '2026-12-30T12:00:00.000Z';
  const terms: ExecutionQuote = {
    marketId: '9', ticker: 'ALTO', side, quantity,
    quoteId: '00000000-0000-4000-8000-000000000001', issuedAt, serverTime: issuedAt,
    expiresAt: '2026-12-30T12:00:03.000Z', state: 'active', version: 'PriceStrategyV3',
    priceBasis: 'average', spreadPercent: '10', marketRevision: '2', policyRevision: '3',
    beforePriceMinor: '24800', afterPriceMinor: '25000', availableMinor: '328000',
    positionQuantity: '0', reserveQuantity: '95', priceMinor: '24800', grossMinor: '74400',
    rate: '10', feeMinor: '7440', netMinor: '81840',
  };
  return {
    id: '71', requestId: '00000000-0000-4000-8000-000000000002', connectionId: '2',
    clientId: 'chatgpt', userId: '1', target: '9', revision: '4', expiresAt: '2026-12-30T12:00:30.000Z',
    audience: 'client', kind: side === 'buy' ? 'buy_shares' : 'sell_shares',
    quoteId: '00000000-0000-4000-8000-000000000001', terms, status: 'pending',
  };
}

describe('trade intent labels', () => {
  it.each([
    ['1', 'Покупка ALTO, 1 акция'],
    ['2', 'Покупка ALTO, 2 акции'],
    ['5', 'Покупка ALTO, 5 акций'],
    ['11', 'Покупка ALTO, 11 акций'],
    ['21', 'Покупка ALTO, 21 акция'],
  ])('uses the right noun form for %s shares', (quantity, expected) => {
    expect(intentName(clientIntent(quantity))).toBe(expected);
  });

  it('uses the sale action for sell intents', () => {
    expect(intentName(clientIntent('3', 'sell'))).toBe('Продажа ALTO, 3 акции');
  });
});

it('accounts for delivery time before showing the first confirmation button', () => {
  const client = new IntegrationsClient(new EconomyClient(vi.fn()), vi.fn());
  const decision = {client, active: true, submit: vi.fn()};
  const item = clientIntent('3');
  const view = (clientElapsedMs: number) => <MemoryRouter>
    <AgentConfirmationPage item={{...item, clientElapsedMs}} decision={decision} />
  </MemoryRouter>;
  const {rerender} = render(view(2_999));
  expect(screen.getByRole('button', {name: 'Подтвердить сделку'})).toBeEnabled();
  rerender(view(3_000));
  expect(screen.getByRole('button', {name: 'Исполнить по текущей цене'})).toBeEnabled();
  rerender(view(30_000));
  expect(screen.getByRole('heading', {name: 'Срок поручения истёк'})).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'Исполнить по текущей цене'})).toBeNull();
  expect(decision.submit).not.toHaveBeenCalled();
});
