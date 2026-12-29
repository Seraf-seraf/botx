"""Asynchronous BOTX Bot API client for a trusted application server."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Coroutine, Mapping
import copy
from dataclasses import dataclass
import math
import re
from types import SimpleNamespace, TracebackType
from typing import Any, overload
from urllib import parse

import aiohttp

from . import _protocol as wire
from ._protocol import BotxError, Id, Record

_DEFAULT_ORIGIN = 'https://botx.charm-by-sylora.ru'
_DEFAULT_TIMEOUT_SECONDS = 15
_DEFAULT_MAX_CONNECTIONS = 64
_ORDER_PATHS = {'transfer': '/transfers', 'reward': '/rewards'}


def _endpoint(origin: str) -> str:
    if (not isinstance(origin, str) or re.search(r'[\s\\?#\x00-\x1f]', origin)):
        raise ValueError('Invalid origin')
    url = parse.urlsplit(origin)
    local = url.hostname in ('localhost', '127.0.0.1', '::1')
    if (not url.hostname or url.username is not None or url.port == 0
            or url.path not in ('', '/')
            or not (url.scheme == 'https' or (url.scheme == 'http' and local))):
        raise ValueError('Use an HTTPS origin or a local test server')
    return f'{url.scheme}://{url.netloc}/api/bot/v1'


@dataclass(slots=True)
class _Pending:
    task: asyncio.Task[Record]
    waiters: int = 0


async def _queue_state(
    session: aiohttp.ClientSession,
    context: SimpleNamespace,
    event: aiohttp.TraceConnectionQueuedStartParams | aiohttp.TraceConnectionQueuedEndParams,
) -> None:
    # A timeout while waiting for a connection cannot have submitted the POST.
    context.trace_request_ctx.queued = isinstance(event, aiohttp.TraceConnectionQueuedStartParams)


class BotxClient:
    """One pooled client per bot and event loop. Use async with or await close()."""

    def __init__(
        self,
        api_key: str,
        *,
        origin: str = _DEFAULT_ORIGIN,
        timeout: float = _DEFAULT_TIMEOUT_SECONDS,
        max_connections: int = _DEFAULT_MAX_CONNECTIONS,
    ) -> None:
        if not isinstance(api_key, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+', api_key):
            raise ValueError('Invalid api_key')
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError('timeout must be positive seconds')
        if type(max_connections) is not int or max_connections <= 0:
            raise ValueError('max_connections must be a positive integer')
        self._base = _endpoint(origin)
        self._api_key = api_key
        self._timeout = aiohttp.ClientTimeout(total=timeout)
        self._limit = max_connections
        self._session: aiohttp.ClientSession | None = None
        self._closed = False
        self._bot_id: str | None = None
        self._pending: dict[tuple[str, ...], _Pending] = {}
        self._requests: set[asyncio.Task[Any]] = set()

    def _pool(self) -> aiohttp.ClientSession:
        if self._closed:
            raise RuntimeError('BOTX client is closed')
        if self._session is None:
            trace = aiohttp.TraceConfig()
            trace.on_connection_queued_start.append(_queue_state)
            trace.on_connection_queued_end.append(_queue_state)
            self._session = aiohttp.ClientSession(
                connector=aiohttp.TCPConnector(limit=self._limit),
                timeout=self._timeout,
                trace_configs=[trace],
                headers={'Authorization': 'Bearer ' + self._api_key,
                         'Accept': 'application/json'},
                cookie_jar=aiohttp.DummyCookieJar(),
                trust_env=False,
            )
        return self._session

    async def __aenter__(self) -> BotxClient:
        self._pool()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()

    async def close(self) -> None:
        """Cancel pending work and close the connection pool permanently."""
        self._closed = True
        tasks = {p.task for p in self._pending.values()}
        # Direct commands can be waiting for a connection as the pool closes.
        # Cancel their I/O, but only join tasks owned by this client.
        for task in tasks | self._requests:
            task.cancel()
        try:
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            if self._session is not None:
                await self._session.close()

    async def _share(
        self,
        key: tuple[str, ...],
        start: Callable[[], Coroutine[Any, Any, Record]],
    ) -> Record:
        """Share only active work. A cancelled waiter must not cancel its peers."""
        if self._closed:
            raise RuntimeError('BOTX client is closed')
        pending = self._pending.get(key)
        if pending is None or pending.task.done():
            pending = _Pending(asyncio.create_task(start()))
            self._pending[key] = pending
        pending.waiters += 1
        try:
            result = await asyncio.shield(pending.task)
            return copy.deepcopy(result) if pending.waiters > 1 else result
        except BotxError as error:
            # Keep per-call diagnostics separate for simultaneous rate lookups.
            raise BotxError(
                error.code, request_id=error.request_id, http_status=error.http_status,
                outcome_unknown=error.outcome_unknown, rejected=error.rejected,
            ) from None
        finally:
            pending.waiters -= 1
            if not pending.waiters:
                if self._pending.get(key) is pending:
                    del self._pending[key]
                if not pending.task.done():
                    pending.task.cancel()

    async def _request(
        self,
        path: str,
        *,
        command: Record | None = None,
        kind: str | None = None,
        request_id: str | None = None,
    ) -> Record:
        status = 0
        if command is not None:
            request_id = command['requestId']
        state = SimpleNamespace(queued=False)
        task = asyncio.current_task()
        if task is not None:
            self._requests.add(task)
        try:
            async with self._pool().request(
                'GET' if command is None else 'POST',
                self._base + path,
                json=command,
                allow_redirects=False,
                trace_request_ctx=state,
            ) as response:
                status = response.status
                raw = await response.read()
        except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as error:
            code = 'timeout' if isinstance(error, asyncio.TimeoutError) else 'network_error'
            raise BotxError(code, request_id=request_id, http_status=status,
                            outcome_unknown=command is not None and not state.queued) from None
        finally:
            if task is not None:
                self._requests.discard(task)
        return wire.decode(raw, status, request_id, command, kind)

    async def get_rates(self) -> Record:
        """Return the currently available commission rates in percent."""
        return await self._share(('rates',), self._load_rates)

    async def _load_rates(self) -> Record:
        data = await self._request('/rates')
        if not all(wire.rate(value) for value in data.values()):
            raise BotxError('invalid_response', http_status=200)
        return data

    async def get_wallet(self) -> Record:
        """Read the bot's wallet. Only the bot ID is retained between calls."""
        return await self._share(('wallet',), self._load_wallet)

    async def _load_wallet(self) -> Record:
        data = await self._request('/wallet')
        if (not wire.positive(data.get('botId')) or not all(
            data.get(k) == '0' or wire.positive(data.get(k))
            for k in ('availableMinor', 'lockedMinor')
        )):
            raise BotxError('invalid_response', http_status=200)
        self._bot_id = data['botId']
        return data

    async def _page(
        self, path: str, id_field: str, **filters: str | None
    ) -> Record:
        params = {k: wire.text(v, k) for k, v in filters.items() if v is not None}
        if params:
            path += '?' + parse.urlencode(params)
        data = await self._request(path)
        items = data.get('items')
        if (not isinstance(items, list)
                or not isinstance(data.get('nextCursor', ''), str)
                or not all(isinstance(item, dict) and wire.positive(item.get(id_field))
                           for item in items)):
            raise BotxError('invalid_response', http_status=200)
        return data

    async def list_markets(
        self, *, search: str | None = None, cursor: str | None = None
    ) -> Record:
        """List markets with an optional search and pagination cursor."""
        return await self._page('/markets', 'marketId', search=search, cursor=cursor)

    async def get_market(self, market_id: Id) -> Record:
        """Read a market by its BOTX ID."""
        wanted = wire.integer(market_id, 'market_id')
        data = await self._request('/markets/' + wanted)
        if data.get('marketId') != wanted:
            raise BotxError('invalid_response', http_status=200)
        return data

    async def list_operations(
        self,
        *,
        direction: str | None = None,
        kind: str | None = None,
        cursor: str | None = None,
    ) -> Record:
        """List entries in this bot's wallet history."""
        return await self._page('/operations', 'operationId', kind=kind,
                                direction=direction, cursor=cursor)

    async def get_operation(self, operation_id: Id) -> Record:
        """Read a wallet entry by the posting's operation ID."""
        wanted = wire.integer(operation_id, 'operation_id')
        data = await self._request('/operations/' + wanted)
        if data.get('operationId') != wanted:
            raise BotxError('invalid_response', http_status=200)
        return data

    async def get_request(self, request_id: str) -> Record:
        """Read a command result. A recorded refusal raises BotxError even on 200."""
        request_id = wire.key(request_id)
        return await self._request('/requests/' + request_id, request_id=request_id)

    async def create_invoice(
        self, *, request_id: str, payer: Mapping[str, Id], amount_minor: Id,
        purpose: str, expires_at: str,
    ) -> Record:
        """Issue a payment request which the payer must confirm separately."""
        command = {
            'requestId': wire.key(request_id),
            'payer': wire.target(payer),
            'amountMinor': wire.integer(amount_minor, 'amount_minor'),
            'purpose': wire.text(purpose, 'purpose'),
            'expiresAt': wire.text(expires_at, 'expires_at'),
        }
        data = await self._request('/payment-requests', command=command,
                                   kind='payment_create')
        invoice: Record = data['payment']
        return invoice

    async def get_invoice(self, invoice: Record | Id) -> Record:
        """Read current status and check the supplied saved invoice if present."""
        if isinstance(invoice, dict):
            if not wire.valid_invoice(invoice):
                raise ValueError('Invalid saved invoice')
            wanted = invoice['id']
        else:
            wanted = wire.integer(invoice)
        data = await self._request('/payment-requests/' + wanted)
        if not wire.valid_invoice(data) or data['id'] != wanted:
            raise BotxError('invalid_response', http_status=200)
        if isinstance(invoice, dict) and (
            data['providerBotId'] != invoice['providerBotId']
            or data['amountMinor'] != invoice['amountMinor']
            or any(data['payer'][k] != invoice['payer'][k] for k in ('kind', 'id'))
        ):
            raise BotxError('invalid_response', http_status=200)
        return data

    async def _send(self, kind: str, payload: Record, expected_rate: str) -> Record:
        if not wire.rate(expected_rate):
            raise ValueError('Pass the rate string returned by get_rates()')
        command = {**payload, 'expectedRate': expected_rate}
        return await self._request(_ORDER_PATHS[kind], kind=kind, command=command)

    async def transfer(
        self, *, request_id: str, recipient: Mapping[str, Id], amount_minor: Id,
        expected_rate: str, message: str | None = None,
    ) -> Record:
        """Send BC from the authenticated bot's wallet."""
        payload = _transfer(request_id, recipient, amount_minor, message)
        return await self._send('transfer', payload, expected_rate)

    async def debit(
        self, *, request_id: str, user_telegram_id: Id, recipient: Mapping[str, Id],
        amount_minor: Id, expected_rate: str, message: str | None = None,
    ) -> Record:
        """Debit a player under the active grant, never the bot as a fallback."""
        payload = _transfer(request_id, recipient, amount_minor, message)
        payload['userTelegramId'] = wire.integer(user_telegram_id, 'user_telegram_id')
        return await self._send('transfer', payload, expected_rate)

    async def buy(
        self, *, telegram_id: Id, amount: str, order_id: str, message: str | None = None
    ) -> Record:
        """The player buys from this bot. The amount is in BC."""
        return await self._order('buy', telegram_id, amount, order_id, message)

    async def sell(
        self, *, telegram_id: Id, amount: str, order_id: str, message: str | None = None
    ) -> Record:
        """The player sells to this bot and receives the specified amount in BC."""
        return await self._order('sell', telegram_id, amount, order_id, message)

    @overload
    async def reward(
        self, *, telegram_id: Id, amount: str, order_id: str,
        reason: str = 'Награда',
    ) -> Record: ...

    @overload
    async def reward(
        self, *, request_id: str, recipient_telegram_id: Id, amount_minor: Id,
        expected_rate: str, reason: str,
    ) -> Record: ...

    async def reward(self, **params: Any) -> Record:
        """Reward a player by order or with an explicitly agreed rate."""
        if 'order_id' in params:
            return await self._reward_order(**params)
        return await self._reward_command(**params)

    async def _reward_order(
        self, *, telegram_id: Id, amount: str, order_id: str, reason: str = 'Награда'
    ) -> Record:
        return await self._order('reward', telegram_id, amount, order_id,
                                 wire.text(reason, 'reason'))

    async def _reward_command(
        self, *, request_id: str, recipient_telegram_id: Id, amount_minor: Id,
        expected_rate: str, reason: str,
    ) -> Record:
        return await self._send('reward', {
            'requestId': wire.key(request_id),
            'recipientTelegramId': wire.integer(recipient_telegram_id),
            'amountMinor': wire.integer(amount_minor, 'amount_minor'),
            'confirmed': True,
            'reason': wire.text(reason, 'reason'),
        }, expected_rate)

    async def _order(
        self, action: str, telegram_id: Id, amount: str, order_id: str,
        note: str | None,
    ) -> Record:
        request_id = wire.key(order_id, order=True)
        player = wire.integer(telegram_id, 'telegram_id')
        minor = wire.bc(amount)
        if note is not None:
            wire.text(note, 'message')
        # Share identical work only. Different inputs must reach the server's
        # uniqueness check under the same request ID, even across processes.
        return await self._share(
            (action, request_id, player, minor, note or ''),
            lambda: self._execute(action, request_id, player, minor, note),
        )

    async def _execute(
        self, action: str, request_id: str, player: str, minor: str, note: str | None
    ) -> Record:
        kind = 'reward' if action == 'reward' else 'transfer'
        try:
            if action == 'buy' and self._bot_id is None:
                rates, _ = await asyncio.gather(self.get_rates(), self.get_wallet())
            else:
                rates = await self.get_rates()
        except BotxError as error:
            error.request_id = request_id
            raise

        payload: Record = {'requestId': request_id, 'amountMinor': minor}
        if action == 'reward':
            payload.update(recipientTelegramId=player, confirmed=True, reason=note)
        else:
            if action == 'buy':
                payload['userTelegramId'] = player
                payload['recipient'] = {'kind': 'bot', 'id': self._bot_id}
            else:
                payload['recipient'] = {'kind': 'user', 'telegramId': player}
            if note is not None:
                payload['message'] = note

        current = rates.get(kind)
        try:
            if current is None:
                raise BotxError('rate_unavailable', request_id=request_id)
            return await self._send(kind, payload, current)
        except BotxError as error:
            if error.rejected or not (
                error.outcome_unknown or error.code in (
                    'idempotency_conflict', 'rate_unavailable'
                )
            ):
                raise
            return await self._recover(error, kind, payload, current)

    async def _recover(
        self, original: BotxError, kind: str, payload: Record, rate: str | None
    ) -> Record:
        request_id = payload['requestId']
        try:
            saved = await self.get_request(request_id)
        except BotxError as lookup:
            if lookup.rejected and original.code != 'idempotency_conflict':
                raise
            # A failed lookup or a 404 cannot prove that the POST failed.
            raise original from None

        buy = 'userTelegramId' in payload
        if saved['kind'] != kind or not _same_order(saved['quote'], payload, buy):
            if original.code == 'idempotency_conflict':
                raise original
            raise BotxError('idempotency_conflict', request_id=request_id, http_status=200)
        saved_rate = saved['quote']['rate']
        if original.code == 'idempotency_conflict' and saved_rate == rate:
            raise original

        # A receipt lacks the Telegram ID. Replaying under the original key
        # and rate makes BOTX compare the full command, including that ID.
        try:
            checked = await self._send(kind, payload, saved_rate)
        except BotxError as error:
            if error.code == 'idempotency_conflict':
                raise
            raise BotxError(error.code, request_id=request_id,
                            http_status=error.http_status, outcome_unknown=True) from None
        if checked['operationId'] != saved['operationId']:
            raise BotxError('invalid_response', request_id=request_id, outcome_unknown=True)
        return checked


def _same_order(quote: Record, payload: Record, buy: bool) -> bool:
    return (
        quote['amountMinor'] == payload['amountMinor']
        and quote['sender']['kind'] == ('user' if buy else 'bot')
        and quote['recipient']['kind'] == ('bot' if buy else 'user')
        and (not buy or quote['recipient']['id'] == payload['recipient']['id'])
    )


def _transfer(
    request_id: str, recipient: Mapping[str, Id], amount_minor: Id, message: str | None
) -> Record:
    payload = {
        'requestId': wire.key(request_id),
        'recipient': wire.target(recipient),
        'amountMinor': wire.integer(amount_minor, 'amount_minor'),
    }
    if message is not None:
        payload['message'] = wire.text(message, 'message')
    return payload
