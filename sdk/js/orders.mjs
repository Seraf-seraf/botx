// Rates and receipts come from the client. Only BOTX can confirm a payment.
export async function executeOrder(order, {
  getRates, getBotId, getRequest, submit, signal, BotxError,
}) {
  const {action, requestId, amountMinor} = order;
  const isBuy = action === 'buy';
  const kind = action === 'reward' ? 'reward' : 'transfer';
  let rates;
  let botId;
  try {
    if (isBuy) {
      [rates, botId] = await Promise.all([getRates(), getBotId()]);
    } else {
      rates = await getRates();
    }
  } catch (error) {
    if (error instanceof BotxError) error.requestId = requestId;
    throw error;
  }

  const send = rate => submit(order, rate, botId);
  const expectedRate = rates[kind];
  try {
    if (expectedRate === undefined) throw new BotxError('rate_unavailable', {requestId});
    return await send(expectedRate);
  } catch (error) {
    if (!(error instanceof BotxError) || error.rejected || signal.aborted ||
        !(error.outcomeUnknown || error.code === 'idempotency_conflict' ||
        error.code === 'rate_unavailable')) throw error;

    // An existing order can outlive a rate change. Only retry a recorded
    // operation, with its original rate and the same key.
    const saved = await lookupOrder(error, getRequest);
    if (saved.kind !== kind || saved.quote.amountMinor !== amountMinor ||
        saved.quote.sender.kind !== (isBuy ? 'user' : 'bot') ||
        saved.quote.recipient.kind !== (isBuy ? 'bot' : 'user') ||
        (isBuy && saved.quote.recipient.id !== botId)) {
      if (error.code === 'idempotency_conflict') throw error;
      throw new BotxError('idempotency_conflict', {requestId, httpStatus: 200});
    }
    if (error.code === 'idempotency_conflict' && saved.quote.rate === expectedRate) {
      throw error;
    }
    return verifyOrder(saved, send, BotxError);
  }
}

async function lookupOrder(original, getRequest) {
  try {
    return await getRequest(original.requestId);
  } catch (lookup) {
    // A recorded rejection is final. A missing or unreadable response
    // cannot turn an uncertain payment into a refusal.
    if (original.code !== 'idempotency_conflict' && lookup.rejected) throw lookup;
    throw original;
  }
}

// A receipt only contains internal wallet IDs. Replaying the same command
// lets BOTX verify the Telegram ID and every other field.
async function verifyOrder(saved, send, BotxError) {
  const requestId = saved.requestId;
  let checked;
  try {
    checked = await send(saved.quote.rate);
  } catch (error) {
    if (error.code === 'idempotency_conflict') throw error;
    throw new BotxError(error.code, {
      requestId, httpStatus: error.httpStatus, outcomeUnknown: true,
    });
  }
  if (checked.operationId !== saved.operationId) {
    throw new BotxError('invalid_response', {requestId, outcomeUnknown: true});
  }
  return checked;
}
