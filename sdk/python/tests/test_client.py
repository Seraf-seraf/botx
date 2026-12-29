"""Client contract tests using a local asynchronous HTTP server."""

import asyncio
import base64
import collections
import hashlib
import hmac
import json
import unittest

from aiohttp import test_utils
from aiohttp import web

from botx_client import BotxClient, BotxError, bc, verify_payment_webhook

_API = '/api/bot/v1'
_RATES = {'transfer': '0.5', 'reward': '0'}
_WALLET = {'botId': '7', 'availableMinor': '50000', 'lockedMinor': '0'}
_USER = {'kind': 'user', 'id': '2'}
_BOT = {'kind': 'bot', 'id': '7'}
_BUY = {'order_id': 'item_42', 'telegram_id': 300, 'amount': '100'}
_INVOICE = {
    'id': '1', 'status': 'open', 'providerBotId': '7', 'payer': _USER,
    'amountMinor': '10000', 'purpose': 'Lesson', 'expiresAt': '2027-01-01T10:00:00Z',
}


def _receipt(action='buy', request_id='order_item_42', operation_id='11'):
    reward = action == 'reward'
    return {
        'requestId': request_id, 'operationId': operation_id,
        'kind': 'reward' if reward else 'transfer', 'status': 'confirmed',
        'quote': {
            'sender': _USER if action == 'buy' else _BOT,
            'recipient': _BOT if action == 'buy' else _USER,
            'amountMinor': '10000', 'rate': '0' if reward else '0.5',
            'feeMinor': '0' if reward else '50',
            'totalMinor': '10000' if reward else '10050',
        },
    }


def _error(status, code):
    return web.json_response({'code': code}, status=status)


class InputTest(unittest.TestCase):

    def test_exact_amounts_and_limits(self):
        for value, expected in [('0.01', '1'), ('1.2', '120'), ('100', '10000'),
                                ('92233720368547758.07', '9223372036854775807')]:
            self.assertEqual(bc(value), expected)
        for value in [False, 1, 0.1, '0', '00', '1.', '.4', ' 1', '1e2', '1.001',
                      '-1', '１', '92233720368547758.08']:
            with self.assertRaises(ValueError):
                bc(value)

    def test_origin_and_config(self):
        for origin in ['http://example.com', 'https://a:b@example.com',
                       'http://localhost@elsewhere.com', 'https://a.test/p',
                       'https://a.test/#x', 'https://a.test?secret=1']:
            with self.assertRaises(ValueError):
                BotxClient('key', origin=origin)
        for config in [{'timeout': 0}, {'timeout': float('nan')},
                       {'max_connections': 0}, {'max_connections': True}]:
            with self.assertRaises(ValueError):
                BotxClient('key', **config)
        with self.assertRaises(ValueError):
            BotxClient('bad\nkey')

    def test_payment_webhook_requires_exact_body_and_event(self):
        key = bytes(range(32))
        secret = base64.urlsafe_b64encode(key).decode().rstrip('=')
        notice = {'eventId': '2', 'operationId': '11', 'paymentId': '1',
                  'status': 'paid', 'amountMinor': '10000'}
        body = json.dumps(notice).encode()
        digest = hmac.new(key, b'1700000000.2.' + body, hashlib.sha256).hexdigest()
        headers = {
            'X-Botx-Event-ID': '2', 'x-botx-timestamp': '1700000000',
            'X-BOTX-SIGNATURE': 'sha256=' + digest,
        }
        args = dict(headers=headers, body=body, secret=secret)
        self.assertEqual(verify_payment_webhook(**args), notice)
        for change in [{'body': body + b' '}, {'headers': {}},
                       {'headers': {**headers, 'X-Botx-Event-ID': '3'}}]:
            with self.assertRaisesRegex(BotxError, 'invalid_webhook'):
                verify_payment_webhook(**{**args, **change})
        with self.assertRaises(ValueError):
            verify_payment_webhook(**{**args, 'secret': 'bad'})


class ClientTest(unittest.IsolatedAsyncioTestCase):

    async def asyncSetUp(self):
        self.calls = []
        self.connections = set()
        self.replies = collections.deque()
        self.handler = None
        app = web.Application()
        app.router.add_route('*', '/{path:.*}', self._respond)
        self.server = test_utils.TestServer(app)
        await self.server.start_server()
        self.addAsyncCleanup(self.server.close)
        self.origin = str(self.server.make_url('/')).rstrip('/')
        self.client = BotxClient('private-key', origin=self.origin, max_connections=3)
        self.addAsyncCleanup(self.client.close)

    async def _respond(self, request):
        if request.headers.get('Authorization') != 'Bearer private-key':
            return _error(401, 'unauthorized')
        body = await request.json() if request.method == 'POST' else None
        self.calls.append((request.path, body))
        self.connections.add(request.transport)
        if self.handler:
            return await self.handler(request, body)
        if not self.replies:
            return _error(500, 'unexpected_request')
        reply = self.replies.popleft()
        return reply if isinstance(reply, web.StreamResponse) else web.json_response(reply)

    @property
    def posts(self):
        return [v for _, v in self.calls if v is not None]

    async def test_orders_and_request_bodies(self):
        receipts = {
            'order_item_42': _receipt(),
            'order_sale': _receipt('sell', 'order_sale'),
            'order_gift': _receipt('reward', 'order_gift'),
        }

        async def handler(request, body):
            if request.path.endswith('/rates'):
                return web.json_response(_RATES)
            if request.path.endswith('/wallet'):
                return web.json_response(_WALLET)
            return web.json_response(receipts[body['requestId']])

        self.handler = handler
        self.assertEqual(await self.client.buy(**_BUY), _receipt())
        await self.client.sell(telegram_id='300', amount='100', order_id='sale',
                               message='Выкуп')
        await self.client.reward(telegram_id=300, amount='100', order_id='gift')
        self.assertEqual(self.posts, [
            {'requestId': 'order_item_42', 'userTelegramId': '300',
             'amountMinor': '10000', 'expectedRate': '0.5', 'recipient': _BOT},
            {'requestId': 'order_sale', 'amountMinor': '10000',
             'expectedRate': '0.5', 'message': 'Выкуп',
             'recipient': {'kind': 'user', 'telegramId': '300'}},
            {'requestId': 'order_gift', 'amountMinor': '10000', 'expectedRate': '0',
             'recipientTelegramId': '300', 'confirmed': True, 'reason': 'Награда'},
        ])
        self.assertEqual(self.calls[-1][0], _API + '/rewards')

    async def test_invalid_inputs_never_send_money(self):
        for method in (self.client.buy, self.client.sell, self.client.reward):
            for change in [{'order_id': ''}, {'order_id': 'a' * 123},
                           {'order_id': 'test/42'}, {'telegram_id': False},
                           {'telegram_id': 0}, {'telegram_id': '00'},
                           {'telegram_id': 2**63}, {'telegram_id': None},
                           {'amount': 10.1}, {'amount': '1.001'}]:
                with self.assertRaises(ValueError):
                    await method(**{**_BUY, **change})
            with self.assertRaises(TypeError):
                await method(**_BUY, request_id='second')
        params = dict(request_id='r', recipient={'bot_id': 7}, amount_minor=100,
                      expected_rate='0.5')
        with self.assertRaises(TypeError):
            await self.client.debit(**params)
        with self.assertRaises(ValueError):
            await self.client.debit(**params, user_telegram_id=None)
        with self.assertRaises(TypeError):
            await self.client.transfer(**params, user_telegram_id=300)
        with self.assertRaises(ValueError):
            await self.client.transfer(**{**params, 'recipient': {
                'telegram_id': 300, 'bot_id': 7,
            }})
        self.assertEqual(self.calls, [])

    async def test_explicit_commands_never_retry_on_their_own(self):
        self.replies.extend([_receipt(), _receipt('sell'), _receipt('reward')])
        params = dict(request_id='order_item_42', amount_minor='10000')
        await self.client.debit(**params, expected_rate='0.5', user_telegram_id=300,
                                recipient={'bot_id': 7})
        await self.client.transfer(**params, expected_rate='0.5',
                                   recipient={'telegram_id': 300})
        await self.client.reward(**params, recipient_telegram_id=300, reason='Quest',
                                 expected_rate='0')
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.posts[0]['userTelegramId'], '300')
        self.assertNotIn('userTelegramId', self.posts[1])
        self.assertTrue(self.posts[2]['confirmed'])
        self.replies.append(_error(503, 'unavailable'))
        with self.assertRaises(BotxError) as failed:
            await self.client.transfer(**params, expected_rate='0.5',
                                       recipient={'telegram_id': 300})
        self.assertTrue(failed.exception.outcome_unknown)
        self.assertEqual(len(self.calls), 4)

    async def test_invoices_do_not_confuse_creation_and_settlement(self):
        creation = {'requestId': 'lesson', 'kind': 'payment_create',
                    'status': 'confirmed', 'payment': _INVOICE}
        paid = {**_INVOICE, 'status': 'paid', 'operationId': '3', 'eventId': '2'}
        self.replies.extend([creation, creation, paid])
        invoice = await self.client.create_invoice(
            request_id='lesson', payer={'telegram_id': 300}, amount_minor=bc('100'),
            purpose='Lesson', expires_at=_INVOICE['expiresAt'],
        )
        self.assertEqual(invoice['status'], 'open')
        self.assertEqual((await self.client.get_request('lesson')), creation)
        self.assertEqual(await self.client.get_invoice(invoice), paid)
        self.assertEqual(self.calls[-1][0], _API + '/payment-requests/1')
        for change in [{'id': '9'}, {'eventId': None}, {'operationId': None},
                       {'amountMinor': '1'}, {'providerBotId': '2'}, {'payer': _BOT}]:
            self.replies.append({**paid, **change})
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await self.client.get_invoice(invoice)

    async def test_history_markets_and_correct_query_encoding(self):
        market = {'marketId': '3'}
        operation = {'operationId': '5'}
        queries = []

        async def handler(request, body):
            queries.append(dict(request.query))
            return web.json_response(self.replies.popleft())

        self.handler = handler
        self.replies.extend([{'items': [market], 'nextCursor': '9:3'}, market,
                             {'items': [operation]}, operation])
        page = await self.client.list_markets(search='Тест & +', cursor='12:1')
        self.assertEqual(page['nextCursor'], '9:3')
        self.assertEqual(await self.client.get_market(3), market)
        await self.client.list_operations(kind='payment', direction='incoming',
                                          cursor='8')
        self.assertEqual(await self.client.get_operation('5'), operation)
        self.assertEqual(queries[0], {'search': 'Тест & +', 'cursor': '12:1'})
        self.assertEqual(queries[2]['direction'], 'incoming')
        self.assertEqual(len(self.connections), 1)

    async def test_only_identical_orders_share_a_post_and_cancellation_is_local(self):
        started = asyncio.Event()
        release = asyncio.Event()

        async def handler(request, body):
            if request.path.endswith('/rates'):
                return web.json_response(_RATES)
            if request.path.endswith('/wallet'):
                return web.json_response(_WALLET)
            started.set()
            await release.wait()
            return web.json_response(_receipt())

        self.handler = handler
        tasks = [asyncio.create_task(self.client.buy(**_BUY)) for _ in range(24)]
        await asyncio.wait_for(started.wait(), 2)
        tasks[0].cancel()
        with self.assertRaises(asyncio.CancelledError):
            await tasks[0]
        release.set()
        results = await asyncio.gather(*tasks[1:])
        self.assertEqual(len(self.posts), 1)
        self.assertTrue(all(result == _receipt() for result in results))
        results[0]['quote']['sender']['id'] = '8'
        self.assertEqual(results[-1], _receipt())
        # Later calls must go back to BOTX, with a fresh fee lookup.
        await self.client.buy(**_BUY)
        self.assertEqual(len(self.posts), 2)
        self.assertEqual(len(self.calls), 5)

    async def test_concurrent_distinct_orders_share_rates_not_receipts(self):
        async def handler(request, body):
            if request.path.endswith('/rates'):
                return web.json_response(_RATES)
            if request.path.endswith('/wallet'):
                return web.json_response(_WALLET)
            return web.json_response(_receipt(request_id=body['requestId']))

        self.handler = handler
        orders = [{**_BUY, 'order_id': f'item_{i}'} for i in range(30)]
        receipts = await asyncio.gather(*(self.client.buy(**o) for o in orders))
        self.assertEqual([r['requestId'] for r in receipts],
                         ['order_' + o['order_id'] for o in orders])
        self.assertEqual(len(self.posts), len(orders))
        self.assertEqual(len(self.calls), len(orders) + 2)
        self.assertLessEqual(len(self.connections), 3)

    async def test_same_id_different_players_do_not_share_a_result(self):
        async def handler(request, body):
            if request.path.endswith('/rates'):
                return web.json_response(_RATES)
            if request.path.endswith('/transfers') and body['recipient']['telegramId'] != '300':
                return _error(409, 'idempotency_conflict')
            return web.json_response(_receipt('sell'))

        self.handler = handler
        accepted, failed = await asyncio.gather(
            self.client.sell(**_BUY),
            self.client.sell(**{**_BUY, 'telegram_id': 301}),
            return_exceptions=True,
        )
        self.assertEqual(accepted, _receipt('sell'))
        self.assertEqual(failed.code, 'idempotency_conflict')
        self.assertEqual(len(self.posts), 2)

    async def test_failed_shared_rates_preserve_each_order_id(self):
        self.replies.append(_error(503, 'unavailable'))
        errors = await asyncio.gather(
            self.client.sell(**_BUY),
            self.client.reward(**{**_BUY, 'order_id': 'gift'}),
            return_exceptions=True,
        )
        self.assertEqual(self.calls, [(_API + '/rates', None)])
        self.assertEqual([e.request_id for e in errors], ['order_item_42', 'order_gift'])
        for error in errors:
            self.assertEqual(error.code, 'unavailable')
            self.assertFalse(error.outcome_unknown)

        self.replies.extend([_RATES, _receipt('sell')])
        self.assertEqual(await self.client.sell(**_BUY), _receipt('sell'))
        self.assertEqual(len(self.posts), 1)

    async def test_cancel_before_payment_and_close(self):
        started = asyncio.Event()
        release = asyncio.Event()

        async def handler(request, body):
            started.set()
            await release.wait()
            return web.json_response(_RATES)

        self.handler = handler
        task = asyncio.create_task(self.client.sell(**_BUY))
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        release.set()
        await self.client.close()
        self.assertFalse(self.posts)
        with self.assertRaises(RuntimeError):
            await self.client.get_rates()

    async def test_permission_denial_and_lookup_rejection_are_final(self):
        for code in ('permission_denied', 'permission_limit', 'permission_budget',
                     'insufficient_funds', 'quote_changed'):
            rejected = {'status': 'rejected', 'requestId': 'order_item_42',
                        'kind': 'transfer', 'code': code}
            status = 409 if code == 'quote_changed' else 422
            self.replies.extend([_RATES, web.json_response(rejected, status=status),
                                 rejected])
            for call, expected in ((self.client.sell(**_BUY), status),
                                   (self.client.get_request('order_item_42'), 200)):
                with self.assertRaises(BotxError) as failed:
                    await call
                self.assertEqual(failed.exception.code, code)
                self.assertTrue(failed.exception.rejected)
                self.assertEqual(failed.exception.http_status, expected)
                self.assertFalse(failed.exception.outcome_unknown)
        self.assertEqual(len(self.posts), 5)

    async def test_missing_rate_cannot_be_treated_as_zero(self):
        self.replies.extend([{}, _error(404, 'not_found')])
        with self.assertRaisesRegex(BotxError, 'rate_unavailable'):
            await self.client.reward(**_BUY)
        self.assertFalse(self.posts)

    async def test_verification_after_lost_reply_and_rate_change(self):
        saved = _receipt('sell')
        self.replies.extend([_RATES, _error(503, 'unavailable'), saved, saved])
        self.assertEqual(await self.client.sell(**_BUY), saved)
        self.assertEqual(self.posts[0], self.posts[1])
        self.assertEqual(self.calls[2][0], _API + '/requests/order_item_42')
        self.replies.extend([{'transfer': '2'}, _error(409, 'idempotency_conflict'),
                             saved, saved])
        self.assertEqual(await self.client.sell(**_BUY), saved)
        self.assertEqual(self.posts[2]['expectedRate'], '2')
        self.assertEqual(self.posts[3], self.posts[0])
        self.replies.extend([{}, saved, saved])
        self.assertEqual(await self.client.sell(**_BUY), saved)

    async def test_missing_lookup_cannot_authorize_another_post(self):
        for lookup in [_error(404, 'not_found'), _error(503, 'unavailable'),
                       web.Response(body=b'{'), {'status': 'confirmed'}]:
            self.replies.extend([_RATES, _error(503, 'unavailable'), lookup])
            with self.assertRaises(BotxError) as failed:
                await self.client.reward(**_BUY)
            self.assertTrue(failed.exception.outcome_unknown)
            self.assertFalse(failed.exception.rejected)
            self.assertEqual(failed.exception.request_id, 'order_item_42')
        self.assertEqual(len(self.posts), 4)

    async def test_verification_failure_and_mismatched_receipt(self):
        saved = _receipt('sell')
        for reply in [_error(403, 'forbidden'), {**saved, 'operationId': '22'}]:
            self.replies.extend([_RATES, _error(503, 'unavailable'), saved, reply])
            with self.assertRaises(BotxError) as failed:
                await self.client.sell(**_BUY)
            self.assertTrue(failed.exception.outcome_unknown)
        self.replies.extend([_RATES, _error(503, 'unavailable'), saved,
                             _error(409, 'idempotency_conflict')])
        with self.assertRaisesRegex(BotxError, 'idempotency_conflict'):
            await self.client.sell(**{**_BUY, 'telegram_id': 901})
        self.assertEqual(self.posts[-1]['recipient']['telegramId'], '901')

    async def test_wrong_direction_and_amount_are_never_confirmation(self):
        receipt = _receipt('sell')
        for change in [{'sender': _USER}, {'recipient': _BOT}, {'totalMinor': '1'},
                       {'amountMinor': '1'}, {'rate': '1'}, {'feeMinor': None}]:
            self.replies.append({**receipt, 'quote': {**receipt['quote'], **change}})
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await self.client.transfer(
                    request_id='order_item_42', recipient={'telegram_id': '300'},
                    amount_minor='10000', expected_rate='0.5',
                )

    async def test_redirect_is_not_followed_and_key_is_not_exposed(self):
        self.replies.append(web.Response(
            status=307, headers={'Location': self.origin + '/elsewhere'},
            body=b'private-key',
        ))
        with self.assertRaises(BotxError) as caught:
            await self.client.get_wallet()
        self.assertNotIn('private-key', str(caught.exception))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(caught.exception.http_status, 307)
