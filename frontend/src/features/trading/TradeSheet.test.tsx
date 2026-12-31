import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import type {Operation, OperationResult, Quote} from '../../shared/data/contracts';
import {ConnectedTradeSheet, TradeSheet} from './TradeSheet';

const navigate = vi.hoisted(() => vi.fn());

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return {...actual, useNavigate: (): ReturnType<typeof vi.fn> => navigate};
});

const quote: Quote = {
  symbol: 'QST', name: 'QuestBot', icon: 'robot', price: 24_800, priorPrice: 22_064, isNew: false, tradingStatus: 'active', history: [],
};

const purchase: Operation = {
  kind: 'buy', id: 'buy-test', date: 1_795_340_000_000, amount: 74_400, symbol: 'QST', quantity: 3,
};

beforeAll(() => {
  // jsdom does not implement the top layer. Playwright covers the real dialog.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {configurable: true, value(this: HTMLDialogElement): void { this.open = true; }},
    close: {configurable: true, value(this: HTMLDialogElement): void { this.open = false; }},
  });
});

afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  navigate.mockClear();
});

describe('TradeSheet', () => {
  it('keeps the refused sale amount from the submitted quote when the displayed quote changes', async () => {
    let resolve!: (result: OperationResult) => void;
    const onConfirm = vi.fn((): Promise<OperationResult> => new Promise((done) => { resolve = done; }));
    const props = {onCheckWallet: vi.fn(), onCheckPayment: vi.fn(), fees: {buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}, onCheckTrade: vi.fn(), side: 'sell' as const, held: 20, balance: 328_000, onConfirm, onSuccess: vi.fn(), onClose: vi.fn()};
    const {rerender} = render(<TradeSheet {...props} quote={quote} />);
    fireEvent.click(screen.getByRole('button', {name: 'Продать 3 акции'}));
    rerender(<TradeSheet {...props} quote={{...quote, price: 20_000}} />);
    await act(async () => { resolve({ok: false, reason: 'reserve-bc'}); });
    expect(screen.getByRole('heading', {name: 'Не удалось продать'})).toBeVisible();
    expect(screen.getByText('706,80 BC')).toBeVisible();
    expect(props.onSuccess).not.toHaveBeenCalled();
  });
  it('reports a failed status check and retries the original request without another trade', async () => {
    const onConfirm = vi.fn();
    const onSuccess = vi.fn();
    const onCheckTrade = vi.fn<(_: string) => Promise<OperationResult>>()
      .mockResolvedValueOnce({ok: false, reason: 'storage'})
      .mockResolvedValueOnce({ok: true, operation: purchase});
    render(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} quote={quote} side="buy" held={20} balance={328_000}
      unknownTradeId={purchase.id} unknownOperation={purchase} onCheckTrade={onCheckTrade} onConfirm={onConfirm} onSuccess={onSuccess} onClose={vi.fn()} />);

    await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Проверить статус'})); });
    expect(screen.getByText('Не удалось сохранить операцию. Попробуйте ещё раз.')).toBeVisible();
    expect(screen.getByRole('button', {name: 'Проверить статус'})).toBeEnabled();
    expect(onSuccess).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Проверить статус'})); });
    expect(onCheckTrade).toHaveBeenCalledTimes(2);
    expect(onCheckTrade).toHaveBeenNthCalledWith(1, purchase.id);
    expect(onCheckTrade).toHaveBeenNthCalledWith(2, purchase.id);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith(purchase);
  });
  it('warns against repeating an unconfirmed sale even when the buy form is opened', () => {
    const sale: Operation = {...purchase, id: 'sell-test', kind: 'sell'};
    render(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} quote={quote} side="buy" held={20} balance={328_000}
      unknownTradeId={sale.id} unknownOperation={sale} onCheckTrade={vi.fn()} onConfirm={vi.fn()} onSuccess={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByText('Не повторяйте сделку до проверки статуса.')).toBeVisible();
  });
  it('does not submit empty, fractional or out-of-range input', () => {
    const onConfirm = vi.fn();
    render(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} onCheckTrade={vi.fn()} quote={quote} side="buy" held={20} balance={328_000} onConfirm={onConfirm} onSuccess={vi.fn()} onClose={vi.fn()} />);
    const input = screen.getByRole('spinbutton');
    for (const value of ['', '0.5', '1000']) {
      fireEvent.change(input, {target: {value}});
      const form = input.closest('form');
      if (!form) throw new Error('Missing trade form');
      fireEvent.submit(form);
      expect(onConfirm).not.toHaveBeenCalled();
      expect(input).toHaveAttribute('aria-invalid', 'true');
    }
  });
  it('shows insufficient BC, blocks submits and restores the action after editing', () => {
    const onConfirm = vi.fn(async (): Promise<OperationResult> => ({ok: true, operation: purchase}));
    render(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} onCheckTrade={vi.fn()} quote={quote} side="buy" held={20} balance={328_000} onConfirm={onConfirm} onSuccess={vi.fn()} onClose={vi.fn()} />);

    const quantity = screen.getByRole('spinbutton', {name: 'Количество акций'});
    fireEvent.change(quantity, {target: {value: '14'}});
    expect(screen.getByRole('alert')).toHaveTextContent('Не хватает 365,60 BC');
    expect(quantity).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', {name: 'Недостаточно средств'})).toBeDisabled();

    const form = quantity.closest('form');
    if (!form) throw new Error('Missing trade form');
    fireEvent.submit(form);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', {name: 'Уменьшить количество'})[0]!);
    expect(screen.getByRole('alert')).toHaveTextContent('Не хватает 105,20 BC');
    fireEvent.click(screen.getAllByRole('button', {name: 'Уменьшить количество'})[0]!);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', {name: 'Купить 12 акций'})).toBeEnabled();
  });

  it('locks the form on submit, handles a double submit and reports the same displayed price', async () => {
    let resolve!: (result: OperationResult) => void;
    const onConfirm = vi.fn((): Promise<OperationResult> => new Promise((done) => { resolve = done; }));
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    const {rerender} = render(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} onCheckTrade={vi.fn()} quote={quote} side="buy" held={20} balance={328_000} onConfirm={onConfirm} onSuccess={onSuccess} onClose={onClose} />);
    const quantity = screen.getByRole('spinbutton');
    const form = quantity.closest('form');
    if (!form) throw new Error('Missing trade form');

    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(screen.getByRole('button', {name: 'Покупаем…'})).toBeDisabled();
    expect(quantity).toBeDisabled();
    fireEvent.click(screen.getByRole('button', {name: 'Назад'}));
    expect(onClose).not.toHaveBeenCalled();

    rerender(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} onCheckTrade={vi.fn()} quote={{...quote, price: 24_900}} side="buy" held={20} balance={328_000} onConfirm={onConfirm} onSuccess={onSuccess} onClose={onClose} />);
    expect(screen.getByText('248 BC')).toBeVisible();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await act(async () => { resolve({ok: true, operation: purchase}); });
    expect(onConfirm).toHaveBeenCalledWith(3, 24_800, expect.any(String), 500, undefined);
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith(purchase);
  });

  it('starts immediately and ignores a late response after unmount', async () => {
    let resolve!: (result: OperationResult) => void;
    const onConfirm = vi.fn((): Promise<OperationResult> => new Promise((done) => { resolve = done; }));
    const onSuccess = vi.fn();
    const {unmount} = render(<TradeSheet onCheckWallet={vi.fn()} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} onCheckTrade={vi.fn()} quote={quote} side="buy" held={20} balance={328_000} onConfirm={onConfirm} onSuccess={onSuccess} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', {name: 'Купить 3 акции'}));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => { resolve({ok: true, operation: purchase}); });
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('checks wallet operations through the wallet status handler when blocked', async () => {
    const walletOperation = {...purchase, id: 'transfer-pending', kind: 'transfer' as const};
    const onConfirm = vi.fn(async (): Promise<OperationResult> => ({ok: false, reason: 'blocked', blocker: {kind: 'transfer', id: walletOperation.id}}));
    const onCheckWallet = vi.fn(async () => ({ok: true as const, operation: walletOperation}));
    render(<TradeSheet onCheckWallet={onCheckWallet} onCheckPayment={vi.fn()} fees={{buyBps: 500, sellBps: 500, transferBps: 50, serviceBps: 50}} onCheckTrade={vi.fn()} quote={quote} side="buy" held={20} balance={328_000} onConfirm={onConfirm} onSuccess={vi.fn()} onClose={vi.fn()} />);

    await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Купить 3 акции'})); });
    await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Проверить предыдущую операцию'})); });
    expect(onCheckWallet).toHaveBeenCalledOnce();
    expect(onCheckWallet).toHaveBeenCalledWith(walletOperation.id);
    expect(screen.queryByRole('button', {name: 'Проверить предыдущую операцию'})).toBeNull();
  });
});

describe('ConnectedTradeSheet personal quotes', () => {
  function issuedQuote(): import('../../shared/data/contracts').ExecutionQuote {
    const issued = Date.now();
    return {
      marketId: '9', ticker: 'NEKO', side: 'buy', quantity: '3', quoteId: '00000000-0000-4000-8000-000000000001',
      issuedAt: new Date(issued).toISOString(), serverTime: new Date(issued).toISOString(),
      expiresAt: new Date(issued + 3_000).toISOString(), state: 'active', version: 'PriceStrategyV3',
      priceBasis: 'average', spreadPercent: '10', marketRevision: '2', policyRevision: '3',
      beforePriceMinor: '24800', afterPriceMinor: '25000', availableMinor: '328000',
      positionQuantity: '0', reserveQuantity: '95', priceMinor: '24800', grossMinor: '74400',
      rate: '10', feeMinor: '7440', netMinor: '81840',
    };
  }

  function previewQuote(): import('../../shared/data/contracts').ExecutionQuote {
    const {quoteId: _quoteId, expiresAt: _expiresAt, state: _state, ...preview} = issuedQuote();
    return preview;
  }

  function serverSource(active?: import('../../shared/data/contracts').ExecutionQuote) {
    const trading = {
      unresolved: false,
      activeQuote: vi.fn(async () => active),
      preview: vi.fn(async () => previewQuote()),
      issueQuote: vi.fn(async () => issuedQuote()),
      cancelQuote: vi.fn(async () => ({...issuedQuote(), state: 'canceled' as const})),
    };
    const source = {
      trading,
      trade: vi.fn(async () => ({requestId: crypto.randomUUID(), kind: 'trade' as const, status: 'rejected' as const,
        createdAt: new Date().toISOString(), code: 'quote_canceled'})),
    } as unknown as import('../../shared/data/server-source').ServerSource;
    return {source, trading};
  }

  it('keeps preview non-reserving until the player explicitly fixes price', async () => {
    const {source, trading} = serverSource();
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    expect(screen.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
    expect(trading.preview).toHaveBeenCalledExactlyOnceWith('9', 'buy', '3', expect.any(AbortSignal));
    expect(trading.issueQuote).not.toHaveBeenCalled();
    expect(screen.getByRole('note')).toHaveTextContent('Цена пока не зафиксирована');
  });

  it('restores an active quote on reopen without issuing a new one', async () => {
    const quote = issuedQuote();
    const {source, trading} = serverSource(quote);
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    expect(screen.getByRole('button', {name: 'Подтвердить покупку'})).toBeEnabled();
    expect(trading.activeQuote).toHaveBeenCalled();
    expect(trading.preview).not.toHaveBeenCalled();
    expect(trading.issueQuote).not.toHaveBeenCalled();
    expect(screen.getByText('Удержано')).toBeVisible();
  });

  it('resumes the active quote on its original side', async () => {
    const quote = {...issuedQuote(), side: 'sell' as const, positionQuantity: '14'};
    const {source, trading} = serverSource(quote);
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/asset/9/sell', {replace: true});
    expect(trading.preview).not.toHaveBeenCalled();
    expect(trading.issueQuote).not.toHaveBeenCalled();
  });

  it('does not put a competing quote for the other side under the current action', async () => {
    const active = {...issuedQuote(), side: 'sell' as const, positionQuantity: '3'};
    const {source, trading} = serverSource();
    let lookups = 0;
    trading.activeQuote.mockImplementation(async () => ++lookups === 1 ? undefined : active);
    trading.issueQuote.mockRejectedValue(new Error('quote_active'));
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    vi.useRealTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'}));
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/asset/9/sell', {replace: true}));
    expect(source.trade).not.toHaveBeenCalled();
  });

  it('keeps a different-quantity quote cancelable but blocks execution', async () => {
    const active = {...issuedQuote(), quantity: '5', grossMinor: '124000', feeMinor: '12400', netMinor: '136400'};
    const {source, trading} = serverSource();
    let lookups = 0;
    trading.activeQuote.mockImplementation(async () => ++lookups === 1 ? undefined : active);
    trading.issueQuote.mockRejectedValue(new Error('quote_active'));
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    vi.useRealTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'}));
    });
    expect(screen.getByText('Есть котировка на 5 акций. Отмените её, чтобы выбрать другое количество.')).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Подтвердить покупку'})).toBeDisabled();
    expect(screen.getByRole('button', {name: 'Отменить фиксацию'})).toBeEnabled();
    expect(source.trade).not.toHaveBeenCalled();
  });

  it('routes an agent quote back to the agent confirmations without executing it', async () => {
    const quote = {...issuedQuote(), agent: true};
    const {source} = serverSource(quote);
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    await act(async () => {
      expect(screen.getByLabelText('Количество акций')).toBeDisabled();
      expect(screen.getByRole('button', {name: 'Увеличить количество'})).toBeDisabled();
      fireEvent.click(screen.getByRole('button', {name: 'К поручениям'}));
    });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/integrations/mcp');
    expect(source.trade).not.toHaveBeenCalled();
  });

  it('does not allow slippage on a fixed quote confirmation', async () => {
    const {source} = serverSource();
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    expect(screen.getByRole('note')).toHaveTextContent('На подтверждение будет 3 секунды');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'}));
      await Promise.resolve();
    });
    const button = screen.getByRole('button', {name: 'Подтвердить покупку'});
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(source.trade).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(button).toBeEnabled();
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(source.trade).toHaveBeenCalledExactlyOnceWith({
      quote: expect.objectContaining({quoteId: '00000000-0000-4000-8000-000000000001'}),
      allowSlippage: false,
    });
  });

  it('returns to a preview after expiry without executing, canceling or fixing another price', async (): Promise<void> => {
    const {source, trading} = serverSource();
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(181); });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'}));
      await Promise.resolve();
    });
    const fixed = screen.getByRole('button', {name: 'Подтвердить покупку'});
    expect(source.trade).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(fixed).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Срок фиксации истёк. Зафиксируйте цену заново.');
    const back = screen.getByRole('button', {name: 'Вернуться к расчёту'});
    expect(screen.getAllByRole('button').filter((button: HTMLElement): boolean => !button.hasAttribute('disabled'))).toEqual([back]);
    expect(screen.queryByText('Удержано')).toBeNull();
    expect(trading.preview).toHaveBeenCalledTimes(1);
    fireEvent.click(back);
    await act(async (): Promise<void> => { await vi.advanceTimersByTimeAsync(181); });
    expect(screen.getByRole('button', {name: 'Зафиксировать цену на 3 секунды'})).toBeEnabled();
    expect(trading.preview).toHaveBeenCalledTimes(2);
    expect(trading.issueQuote).toHaveBeenCalledTimes(1);
    expect(trading.cancelQuote).not.toHaveBeenCalled();
    expect(source.trade).not.toHaveBeenCalled();
  });

  it('checks expiry at the click even before the next timer tick', async (): Promise<void> => {
    const {source} = serverSource(issuedQuote());
    render(<ConnectedTradeSheet source={source} id="9" side="buy" />);
    await act(async (): Promise<void> => { await vi.advanceTimersByTimeAsync(181); });
    const confirm = screen.getByRole('button', {name: 'Подтвердить покупку'});
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 3_000);
    try {
      fireEvent.click(confirm);
      expect(source.trade).not.toHaveBeenCalled();
      expect(screen.getByRole('button', {name: 'Вернуться к расчёту'})).toBeEnabled();
      expect(screen.queryByRole('button', {name: 'Исполнить по текущей цене'})).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});
