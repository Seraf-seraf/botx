"""Resolve the rate and reconcile a single BOTX order."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

from ._protocol import BotxError, Order, Record


async def execute_order(
    order: Order,
    *,
    bot_id: str | None,
    get_rates: Callable[[], Awaitable[Record]],
    get_wallet: Callable[[], Awaitable[Record]],
    get_request: Callable[[str], Awaitable[Record]],
    submit: Callable[[str, Record, str], Awaitable[Record]],
) -> Record:
    try:
        if order.action == 'buy' and bot_id is None:
            rates, wallet = await asyncio.gather(get_rates(), get_wallet())
            bot_id = wallet['botId']
        else:
            rates = await get_rates()
    except BotxError as error:
        error.request_id = order.request_id
        raise

    payload = order.payload(bot_id)

    async def send(rate: str) -> Record:
        return await submit(order.kind, payload, rate)

    current = rates.get(order.kind)
    try:
        if current is None:
            raise BotxError('rate_unavailable', request_id=order.request_id)
        return await send(current)
    except BotxError as error:
        if error.rejected or not (
            error.outcome_unknown or error.code in (
                'idempotency_conflict', 'rate_unavailable'
            )
        ):
            raise
        return await _recover(error, order, bot_id, current, get_request, send)


async def _recover(
    original: BotxError,
    order: Order,
    bot_id: str | None,
    rate: str | None,
    get_request: Callable[[str], Awaitable[Record]],
    send: Callable[[str], Awaitable[Record]],
) -> Record:
    request_id = order.request_id
    try:
        saved = await get_request(request_id)
    except BotxError as lookup:
        if lookup.rejected and original.code != 'idempotency_conflict':
            raise
        # A failed lookup or a 404 cannot prove that the POST failed.
        raise original from None

    if not order.matches(saved, bot_id):
        if original.code == 'idempotency_conflict':
            raise original
        raise BotxError('idempotency_conflict', request_id=request_id, http_status=200)
    saved_rate = saved['quote']['rate']
    if original.code == 'idempotency_conflict' and saved_rate == rate:
        raise original

    # A receipt lacks the Telegram ID. Replaying under the original key
    # and rate makes BOTX compare the full command, including that ID.
    try:
        checked = await send(saved_rate)
    except BotxError as error:
        if error.code == 'idempotency_conflict':
            raise
        raise BotxError(error.code, request_id=request_id,
                        http_status=error.http_status, outcome_unknown=True) from None
    if checked['operationId'] != saved['operationId']:
        raise BotxError('invalid_response', request_id=request_id, outcome_unknown=True)
    return checked
