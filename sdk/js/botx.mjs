// BOTX Bot API. Only use the bot's key in a trusted, server-side runtime.
const DEFAULT_ORIGIN = 'https://botx.charm-by-sylora.ru';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const DEFAULT_MAX_CONNECTIONS = 64;
const MAX_INT64 = '9223372036854775807';
const MAX_REQUEST_ID_LENGTH = 128;
const ORDER_PREFIX = 'order_';
const FRACTION_DIGITS = 2;

export class BotxError extends Error {
  constructor(code, {httpStatus = 0, requestId, outcomeUnknown = false, rejected = false} = {}) {
    super('BOTX: ' + code);
    this.name = 'BotxError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.requestId = requestId;
    this.outcomeUnknown = outcomeUnknown;
    this.rejected = rejected;
  }
}

function positive(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) &&
      (value.length < MAX_INT64.length ||
      (value.length === MAX_INT64.length && value <= MAX_INT64));
}

function nonnegative(value) {
  return value === '0' || positive(value);
}

function integer(value, field = 'id') {
  if (Number.isSafeInteger(value) || typeof value === 'bigint') value = String(value);
  if (!positive(value)) throw new TypeError(field + ' must be a positive int64');
  return value;
}

/** Convert the decimal BC string once, without floating-point arithmetic. */
export function bc(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)(\.\d+)?$/.test(value)) {
    throw new TypeError('Expected a decimal string in BC');
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > FRACTION_DIGITS) throw new TypeError('Use at most two decimal places');
  return integer((whole + fraction.padEnd(FRACTION_DIGITS, '0')).replace(/^0+/, ''),
      'amountMinor');
}

function key(value, prefix = '') {
  if (typeof value !== 'string' || value.length + prefix.length > MAX_REQUEST_ID_LENGTH ||
      !/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new TypeError(prefix === ORDER_PREFIX ? 'Invalid orderId' : 'Invalid requestId');
  }
  return prefix + value;
}

function text(value, field) {
  if (typeof value !== 'string' || !value.trim() || /[\0\uD800-\uDFFF]/u.test(value)) {
    throw new TypeError(field + ' must be a non-empty string');
  }
  return value;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value, allowed) {
  if (!object(value) || Object.keys(value).some(name => !allowed.includes(name))) {
    throw new TypeError('Expected fields: ' + allowed.join(', '));
  }
}

function target(value) {
  fields(value, ['telegramId', 'botId']);
  if (Object.hasOwn(value, 'telegramId') === Object.hasOwn(value, 'botId')) {
    throw new TypeError('Specify either telegramId or botId');
  }
  return Object.hasOwn(value, 'telegramId') ?
      {kind: 'user', telegramId: integer(value.telegramId, 'telegramId')} :
      {kind: 'bot', id: integer(value.botId, 'botId')};
}

function query(params, names) {
  fields(params, names);
  const items = new URLSearchParams();
  for (const name of names) {
    if (params[name] !== undefined) items.set(name, text(params[name], name));
  }
  const encoded = items.toString();
  return encoded ? '?' + encoded : '';
}

function rate(value) {
  return typeof value === 'string' && /^\d+(\.\d+)?$/.test(value);
}

function cost(input) {
  if (!rate(input.expectedRate)) throw new TypeError('Pass the rate string returned by getRates');
  return {
    requestId: key(input.requestId),
    amountMinor: integer(input.amountMinor, 'amountMinor'),
    expectedRate: input.expectedRate,
  };
}

function walletRef(value) {
  return positive(value?.id) && ['user', 'bot'].includes(value.kind);
}

// The service returns internal user IDs, so only bot IDs are directly comparable.
function matchesTarget(ref, requested) {
  return ref.kind === requested.kind && (ref.kind === 'user' || ref.id === requested.id);
}

function validInvoice(value) {
  return positive(value?.id) && positive(value.providerBotId) && positive(value.amountMinor) &&
      walletRef(value.payer) &&
      (['open', 'expired', 'canceled'].includes(value.status) ||
      (value.status === 'paid' && positive(value.operationId) && positive(value.eventId)));
}

function sameInvoice(a, b) {
  return a.providerBotId === b.providerBotId && a.amountMinor === b.amountMinor &&
      a.payer.kind === b.payer.kind && a.payer.id === b.payer.id;
}

function confirmed(result, command) {
  if (result.status !== 'confirmed' || result.code) return false;
  if (result.kind === 'payment_create') {
    const p = result.payment;
    return validInvoice(p) && p.status === 'open' && (!command ||
        (p.amountMinor === command.amountMinor && matchesTarget(p.payer, command.payer)));
  }
  const quote = result.quote;
  if (!positive(result.operationId) || !positive(quote?.amountMinor) || !rate(quote.rate) ||
      !positive(quote.totalMinor) || !nonnegative(quote.feeMinor) ||
      !walletRef(quote.sender) || !walletRef(quote.recipient) ||
      BigInt(quote.amountMinor) + BigInt(quote.feeMinor) !== BigInt(quote.totalMinor)) return false;
  if (!command) return true;
  const sender = command.userTelegramId ? 'user' : 'bot';
  const recipient = result.kind === 'reward' ? {kind: 'user'} : command.recipient;
  return quote.amountMinor === command.amountMinor && quote.rate === command.expectedRate &&
      quote.sender.kind === sender && matchesTarget(quote.recipient, recipient);
}

function endpoint(origin) {
  if (typeof origin !== 'string' || /[\s\\?#\x00-\x1f]/.test(origin)) {
    throw new TypeError('Invalid origin');
  }
  const url = new URL(origin);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.port === '0' || url.href !== url.origin + '/') {
    throw new TypeError('Use an HTTPS origin or a local test server');
  }
  return url.origin + '/api/bot/v1';
}

// HTTP 200 on /requests also represents a previously recorded refusal.
function decode(raw, httpStatus, {command, kind, requestId, check}) {
  const unknown = Boolean(command);
  const error = (code, outcomeUnknown = false) =>
    new BotxError(code, {httpStatus, requestId, outcomeUnknown});
  const malformed = () => error('invalid_response', unknown);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw malformed();
  }
  if (!object(data)) throw malformed();
  const code = typeof data.code === 'string' && /^[a-z][a-z0-9_]*$/.test(data.code) ?
      data.code : undefined;
  if (httpStatus !== 200 && data.status !== 'rejected') {
    throw error(code || 'http_error', unknown && (httpStatus >= 500 || httpStatus === 408));
  }
  if (requestId) {
    if (data.requestId !== requestId || (kind && data.kind !== kind) ||
        !['payment_create', 'payment', 'transfer', 'reward'].includes(data.kind)) {
      throw malformed();
    }
    if (data.status === 'rejected' && code && [200, 409, 422].includes(httpStatus)) {
      throw new BotxError(code, {httpStatus, requestId, rejected: true});
    }
    if (httpStatus !== 200 || !confirmed(data, command)) throw malformed();
  } else if (httpStatus !== 200 || data.code || !check(data)) {
    throw malformed();
  }
  return data;
}

// A caller may stop waiting without cancelling the other callers' request.
class PendingCall {
  controller = new AbortController();
  signal = this.controller.signal;
  waiters = new Set();
  submitted = false;
}

function share(pending, id, {signal} = {}, start, requestId) {
  if (signal?.aborted) return Promise.reject(new BotxError('aborted', {requestId}));
  const existing = pending.get(id);
  const call = existing ?? new PendingCall();
  if (!existing) pending.set(id, call);

  function remove() {
    if (pending.get(id) === call) pending.delete(id);
  }

  function complete(error, value) {
    remove();
    for (const waiter of call.waiters) {
      call.waiters.delete(waiter);
      waiter(error, value);
    }
  }

  const result = new Promise((resolve, reject) => {
    function finish(error, value) {
      signal?.removeEventListener('abort', cancel);
      if (error instanceof BotxError) reject(new BotxError(error.code, error));
      else if (error) reject(error);
      else resolve(call.waiters.size ? structuredClone(value) : value);
    }

    function cancel() {
      call.waiters.delete(finish);
      reject(new BotxError('aborted', {requestId, outcomeUnknown: call.submitted}));
      if (!call.waiters.size) {
        remove();
        call.controller.abort();
      }
    }

    call.waiters.add(finish);
    signal?.addEventListener('abort', cancel, {once: true});
  });
  if (!existing) start(call).then(value => complete(null, value), error => complete(error));
  return result;
}

export function createBotx(config) {
  fields(config, ['apiKey', 'origin', 'fetch', 'timeoutMs', 'maxConnections']);
  const {
    apiKey, origin = DEFAULT_ORIGIN, fetch: send = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
    maxConnections = DEFAULT_MAX_CONNECTIONS,
  } = config;
  const base = endpoint(origin);
  if (typeof apiKey !== 'string' || !/^[\w.-]+$/.test(apiKey)) {
    throw new TypeError('Invalid apiKey');
  }
  if (typeof send !== 'function') throw new TypeError('A Fetch implementation is required');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError('Invalid timeoutMs');
  }
  if (!Number.isSafeInteger(maxConnections) || maxConnections <= 0) {
    throw new TypeError('Invalid maxConnections');
  }

  const pending = new Map();
  const active = new Set();
  const queue = new Map();
  let botId;
  let closed = false;

  // Fetch owns the sockets. Hold a slot until the response body has been read.
  function acquire(controller) {
    if (active.size < maxConnections) {
      active.add(controller);
      return;
    }
    return new Promise((resolve, reject) => {
      function cancel() {
        queue.delete(controller);
        reject(controller.signal.reason);
      }
      controller.signal.addEventListener('abort', cancel, {once: true});
      queue.set(controller, () => {
        queue.delete(controller);
        controller.signal.removeEventListener('abort', cancel);
        active.add(controller);
        resolve();
      });
    });
  }

  async function close() {
    closed = true;
    for (const call of pending.values()) call.controller.abort();
    pending.clear();
    for (const controller of queue.keys()) controller.abort();
    for (const controller of active) controller.abort();
  }

  async function request(path, spec, options = {}) {
    if (closed) throw new Error('BOTX client is closed');
    const {signal} = options;
    const {command, requestId} = spec;
    if (signal?.aborted) throw new BotxError('aborted', {requestId});
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(abort, timeoutMs);
    const headers = {Authorization: 'Bearer ' + apiKey, Accept: 'application/json'};
    if (command) headers['Content-Type'] = 'application/json';
    let status = 0;
    let submitted = false;
    let raw;
    try {
      const slot = acquire(controller);
      if (slot) {
        await slot;
        // A preceding timeout can release a slot before our timer gets to run.
        if (performance.now() >= deadline) controller.abort();
      }
      controller.signal.throwIfAborted();
      submitted = Boolean(command);
      if (submitted && options instanceof PendingCall) options.submitted = true;
      const response = await send(base + path, {
        method: command ? 'POST' : 'GET', headers, body: JSON.stringify(command),
        signal: controller.signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      });
      status = response.status;
      raw = await response.text();
      controller.signal.throwIfAborted();
    } catch {
      // A transport error can include the Authorization header. Do not expose it.
      const code = closed || signal?.aborted ? 'aborted' :
          controller.signal.aborted ? 'timeout' : 'network_error';
      throw new BotxError(code, {httpStatus: status, requestId, outcomeUnknown: submitted});
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (active.delete(controller) && !closed) queue.values().next().value?.();
    }
    return decode(raw, status, spec);
  }

  function post(path, kind, command, options) {
    return request(path, {command, kind, requestId: command.requestId}, options);
  }

  // Only an explicit debit can set the source. Never fall back to the bot.
  async function transfer(input, delegated, options) {
    const allowed = ['requestId', 'amountMinor', 'expectedRate', 'recipient', 'message'];
    if (delegated) allowed.push('userTelegramId');
    fields(input, allowed);
    const command = {...cost(input), recipient: target(input.recipient)};
    if (delegated) command.userTelegramId = integer(input.userTelegramId, 'userTelegramId');
    if (input.message !== undefined) command.message = text(input.message, 'message');
    return post('/transfers', 'transfer', command, options);
  }

  async function postReward(input, options) {
    fields(input, ['requestId', 'recipientTelegramId', 'amountMinor', 'expectedRate', 'reason']);
    return post('/rewards', 'reward', {
      ...cost(input),
      recipientTelegramId: integer(input.recipientTelegramId, 'recipientTelegramId'),
      reason: text(input.reason, 'reason'), confirmed: true,
    }, options);
  }

  function getRates(options) {
    return share(pending, 'rates', options, call =>
      request('/rates', {check: data => Object.values(data).every(rate)}, call));
  }

  function getWallet(options) {
    return share(pending, 'wallet', options, async call => {
      const wallet = await request('/wallet', {
        check: data => positive(data.botId) && nonnegative(data.availableMinor) &&
            nonnegative(data.lockedMinor),
      }, call);
      botId = wallet.botId;
      return wallet;
    });
  }

  async function getRequest(id, options) {
    const requestId = key(id);
    return request('/requests/' + requestId, {requestId}, options);
  }

  async function payOrder(action, input, options) {
    const isReward = action === 'reward';
    const note = isReward ? 'reason' : 'message';
    fields(input, ['orderId', 'telegramId', 'amount', note]);
    // One key across all three methods, even if the caller changes direction.
    const requestId = key(input.orderId, ORDER_PREFIX);
    const telegramId = integer(input.telegramId, 'telegramId');
    const amountMinor = bc(input.amount);
    const message = input[note] === undefined ? (isReward ? 'Награда' : undefined) :
        text(input[note], note);
    const id = JSON.stringify([action, requestId, telegramId, amountMinor, message]);
    return share(pending, id, options, call =>
      executeOrder(action, requestId, telegramId, amountMinor, message, call), requestId);
  }

  async function executeOrder(action, requestId, telegramId, amountMinor, message, options) {
    const isBuy = action === 'buy';
    const isReward = action === 'reward';
    const kind = isReward ? 'reward' : 'transfer';
    let rates;
    try {
      if (isBuy && !botId) {
        [rates] = await Promise.all([getRates(options), getWallet(options)]);
      } else {
        rates = await getRates(options);
      }
    } catch (error) {
      if (error instanceof BotxError) error.requestId = requestId;
      throw error;
    }

    function submit(expectedRate) {
      const terms = {requestId, amountMinor, expectedRate};
      if (isReward) {
        return postReward({...terms, recipientTelegramId: telegramId, reason: message},
            options);
      }
      if (isBuy) {
        return transfer({
          ...terms, userTelegramId: telegramId, recipient: {botId}, message,
        }, true, options);
      }
      return transfer({...terms, recipient: {telegramId}, message}, false, options);
    }

    const expectedRate = rates[kind];
    try {
      if (expectedRate === undefined) throw new BotxError('rate_unavailable', {requestId});
      return await submit(expectedRate);
    } catch (error) {
      if (!(error instanceof BotxError) || error.rejected || options?.signal?.aborted ||
          !(error.outcomeUnknown || error.code === 'idempotency_conflict' ||
          error.code === 'rate_unavailable')) throw error;

      // An existing order can outlive a rate change. Only retry a recorded
      // operation, with its original rate and the same key.
      const saved = await lookupOrder(error, options);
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
      return verifyOrder(saved, submit);
    }
  }

  async function lookupOrder(original, options) {
    try {
      return await getRequest(original.requestId, options);
    } catch (lookup) {
      // A recorded rejection is final. A missing or unreadable response
      // cannot turn an uncertain payment into a refusal.
      if (original.code !== 'idempotency_conflict' && lookup.rejected) throw lookup;
      throw original;
    }
  }

  // GET only returns internal wallet IDs. An idempotent POST lets BOTX
  // verify the Telegram ID and every other field against the saved command.
  async function verifyOrder(saved, submit) {
    const requestId = saved.requestId;
    let checked;
    try {
      checked = await submit(saved.quote.rate);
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

  const market = item => positive(item?.marketId);
  const operation = item => positive(item?.operationId);
  const page = valid => data => Array.isArray(data.items) && data.items.every(valid) &&
      (data.nextCursor === undefined || typeof data.nextCursor === 'string');

  return {
    close,
    getRates,
    getWallet,
    async listMarkets(params = {}, options) {
      return request('/markets' + query(params, ['search', 'cursor']),
          {check: page(market)}, options);
    },
    async getMarket(id, options) {
      const marketId = integer(id);
      return request('/markets/' + marketId, {check: data => data.marketId === marketId}, options);
    },
    async listOperations(params = {}, options) {
      return request('/operations' + query(params, ['kind', 'direction', 'cursor']),
          {check: page(operation)}, options);
    },
    async getOperation(id, options) {
      const operationId = integer(id);
      return request('/operations/' + operationId,
          {check: data => data.operationId === operationId}, options);
    },
    getRequest,
    async createInvoice(input, options) {
      fields(input, ['requestId', 'amountMinor', 'payer', 'purpose', 'expiresAt']);
      const result = await post('/payment-requests', 'payment_create', {
        requestId: key(input.requestId), amountMinor: integer(input.amountMinor, 'amountMinor'),
        payer: target(input.payer), purpose: text(input.purpose, 'purpose'),
        expiresAt: text(input.expiresAt, 'expiresAt'),
      }, options);
      return result.payment;
    },
    async getInvoice(invoice, options) {
      const saved = object(invoice);
      if (saved && !validInvoice(invoice)) throw new TypeError('Invalid saved invoice');
      const id = integer(saved ? invoice.id : invoice);
      return request('/payment-requests/' + id, {
        check: data => data.id === id && validInvoice(data) &&
            (!saved || sameInvoice(invoice, data)),
      }, options);
    },
    buy(input, options) {
      return payOrder('buy', input, options);
    },
    sell(input, options) {
      return payOrder('sell', input, options);
    },
    reward(input, options) {
      return object(input) && Object.hasOwn(input, 'orderId') ?
          payOrder('reward', input, options) : postReward(input, options);
    },
    transfer(input, options) {
      return transfer(input, false, options);
    },
    debit(input, options) {
      return transfer(input, true, options);
    },
  };
}

const WEBHOOK_KEY_BYTES = 32;
const SIGNATURE_BYTES = 32;

/** Authenticate the original POST body. Deduplicate eventId in the application's storage. */
export async function verifyPaymentWebhook({
  secret, headers, body, subtle = globalThis.crypto?.subtle,
}) {
  if (!subtle) throw new TypeError('Web Crypto is required to verify payment webhooks');
  if (!(body instanceof Uint8Array || body instanceof ArrayBuffer)) {
    throw new TypeError('Pass raw webhook bytes');
  }
  const bytes = new Uint8Array(body).slice();
  const values = new Headers(headers);
  const eventId = values.get('X-Botx-Event-ID');
  const timestamp = values.get('X-Botx-Timestamp');
  const signature = values.get('X-Botx-Signature') || '';
  const invalid = () => new BotxError('invalid_webhook');
  if (!positive(eventId) || !positive(timestamp) || !/^sha256=[0-9a-f]+$/.test(signature) ||
      signature.length !== 'sha256='.length + SIGNATURE_BYTES * 2) throw invalid();
  if (typeof secret !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(secret) ||
      secret.length !== Math.ceil(WEBHOOK_KEY_BYTES * 8 / 6)) {
    throw new TypeError('Expected the base64url webhook secret');
  }
  const encoded = secret.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(encoded);
  if (btoa(binary).replace(/=+$/, '') !== encoded) throw new TypeError('Invalid webhook secret');
  const keyBytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  const signingKey = await subtle.importKey('raw', keyBytes,
      {name: 'HMAC', hash: 'SHA-256'}, false, ['verify']);
  const digest = Uint8Array.from(signature.slice('sha256='.length).match(/../g),
      pair => parseInt(pair, 16));
  const prefix = new TextEncoder().encode(timestamp + '.' + eventId + '.');
  const message = new Uint8Array(prefix.length + bytes.length);
  message.set(prefix);
  message.set(bytes, prefix.length);
  if (!await subtle.verify('HMAC', signingKey, digest, message)) throw invalid();
  let notice;
  try {
    notice = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch {
    throw invalid();
  }
  if (notice?.eventId !== eventId || notice.status !== 'paid' || !positive(notice.paymentId) ||
      !positive(notice.operationId) || !positive(notice.amountMinor)) throw invalid();
  return notice;
}
