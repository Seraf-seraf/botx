"""Client contract tests using a local asynchronous HTTP server."""

import asyncio
import base64
import collections
import hashlib
import hmac
import json
from pathlib import Path
import re
import unittest
from unittest.mock import AsyncMock, patch

from aiohttp import test_utils
from aiohttp import web

from botx_client import BotxClient, BotxError, bc, invoice_link, verify_payment_webhook
from botx_client._orders import execute_order
from botx_client._protocol import Order

_API = '/api/bot/v1'
_RATES = {'transfer': '0.5', 'reward': '0'}
_WALLET = {'botId': '7', 'availableMinor': '50000', 'lockedMinor': '0'}
_USER = {'kind': 'user', 'id': '2'}
_BOT = {'kind': 'bot', 'id': '7'}
_BUY = {'order_id': 'item_42', 'telegram_id': 300, 'amount': '100'}
_DEBIT = {
    'request_id': 'order_item_42', 'user_telegram_id': 300, 'recipient': {'bot_id': 7},
    'amount_minor': '10000', 'expected_rate': '0.5',
}
_INVOICE = {
    'id': '1', 'status': 'open', 'providerBotId': '7', 'payer': _USER,
    'amountMinor': '10000', 'purpose': 'Lesson', 'expiresAt': '2027-01-01T10:00:00Z',
}
_PAID = {
    **_INVOICE, 'status': 'paid', 'operationId': '3', 'eventId': '2',
    'rate': '0.5', 'feeMinor': '50', 'totalMinor': '10050',
}
_REFUND = {
    'requestId': 'refund_42', 'kind': 'refund', 'status': 'confirmed',
    'originalOperationId': '3', 'operationId': '4', 'createdAt': '2027-01-01T10:00:00Z',
    'amountMinor': '10000', 'rate': '0.5', 'feeMinor': '50', 'totalMinor': '10050',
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


def _order_arguments(params):
    """Translate the shared examples to Python keyword arguments."""
    result = {}
    for key, value in params.items():
        name = re.sub('[A-Z]', lambda m: '_' + m[0].lower(), key)
        result[name] = _order_arguments(value) if isinstance(value, dict) else value
    return result


class InputTest(unittest.TestCase):

    def test_exact_amounts_and_limits(self):
        """суммы в BC преобразуются в сотые без округления"""
        for value, expected in [('0.01', '1'), ('1.2', '120'), ('100', '10000'),
                                ('92233720368547758.07', '9223372036854775807')]:
            self.assertEqual(bc(value), expected)
        for value in [False, 1, 0.1, '0', '00', '1.', '.4', ' 1', '1e2', '1.001',
                      '-1', '１', '92233720368547758.08']:
            with self.assertRaises(ValueError):
                bc(value)

    def test_invoice_link(self):
        """ссылка открывает счёт в Telegram у выбранного бота"""
        self.assertEqual(invoice_link('123'), 'https://t.me/botxchange_bot?startapp=pay_123')
        self.assertEqual(invoice_link(123, bot_username='ExampleBot'),
                         'https://t.me/ExampleBot?startapp=pay_123')
        with self.assertRaises(ValueError):
            invoice_link(0)
        with self.assertRaises(ValueError):
            invoice_link(123, bot_username='@ExampleBot')

    def test_origin_and_config(self):
        """ключ уходит только на настроенный сервер, HTTP разрешён для loopback"""
        for origin in ['http://example.com', 'https://a:b@example.com',
                       'http://localhost@elsewhere.com', 'https://a.test/p',
                       'https://a.test/#x', 'https://a.test?secret=1',
                       'https://a.test:0', 'https://a.test\n']:
            with self.assertRaises(ValueError):
                BotxClient('key', origin=origin)
        for config in [{'timeout': 0}, {'timeout': float('nan')},
                       {'max_connections': 0}, {'max_connections': True},
                       {'max_connections': 1.5}]:
            with self.assertRaises(ValueError):
                BotxClient('key', **config)
        with self.assertRaises(ValueError):
            BotxClient('bad\nkey')
        with self.assertRaises(ValueError):
            BotxClient('')
        with self.assertRaises(TypeError):
            BotxClient('key', base_url='https://a.test')

    def test_payment_webhook_requires_exact_body_and_event(self):
        """webhook проверяется по исходным байтам и номеру события"""
        key = bytes(range(32))
        secret = base64.urlsafe_b64encode(key).decode().rstrip('=')
        notice = {'eventId': '2', 'operationId': '11', 'paymentId': '1',
                  'status': 'paid', 'amountMinor': '10000'}
        body = json.dumps(notice).encode()

        def signed(event, payload=body):
            message = f'1700000000.{event}.'.encode() + payload
            digest = hmac.new(key, message, hashlib.sha256).hexdigest()
            headers = {
                'X-Botx-Event-ID': event, 'x-botx-timestamp': '1700000000',
                'X-BOTX-SIGNATURE': 'sha256=' + digest,
            }
            return dict(headers=headers, body=payload, secret=secret)

        args = signed('2')
        self.assertEqual(verify_payment_webhook(**args), notice)
        for change in [signed('3'), signed('2', b'{'), signed('2', b'[]'),
                       {'body': body + b' '}, {'headers': {}},
                       {'secret': base64.urlsafe_b64encode(bytes(32)).decode().rstrip('=')}]:
            with self.assertRaisesRegex(BotxError, 'invalid_webhook'):
                verify_payment_webhook(**{**args, **change})
        for invalid in ['bad', 'A' * 42 + 'B']:
            with self.assertRaises(ValueError):
                verify_payment_webhook(**{**args, 'secret': invalid})
        with self.assertRaises(TypeError):
            verify_payment_webhook(**{**args, 'body': body.decode()})


class ClientTest(unittest.IsolatedAsyncioTestCase):

    async def asyncSetUp(self):
        self.calls = []
        self.query_calls = []
        self.connections = set()
        self.replies = collections.deque()
        self.wallet_replies = collections.deque()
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
        body = await request.json() if request.method in ('POST', 'PATCH') else None
        self.calls.append((request.path, body))
        self.query_calls.append(request.query_string)
        self.connections.add(request.transport)
        if self.handler:
            return await self.handler(request, body)
        # A purchase can fetch the wallet and rates in either order.
        if request.path == _API + '/wallet' and self.wallet_replies:
            return web.json_response(self.wallet_replies.popleft())
        if not self.replies:
            return _error(500, 'unexpected_request')
        reply = self.replies.popleft()
        if reply is None:
            request.transport.close()
            return web.Response()
        return reply if isinstance(reply, web.StreamResponse) else web.json_response(reply)

    async def _orders(self, request, body):
        if request.path.endswith('/rates'):
            return web.json_response(_RATES)
        if request.path.endswith('/wallet'):
            return web.json_response(_WALLET)
        return web.json_response(_receipt(request_id=body['requestId']))

    @property
    def posts(self):
        return [v for _, v in self.calls if v is not None]

    async def test_order_examples(self):
        """запросы и результаты заказов совпадают с общими примерами SDK"""
        path = Path(__file__).resolve().parent / 'testdata' / 'orders.json'
        examples = json.loads(path.read_text(encoding='utf-8'))
        for example in examples['cases']:
            with self.subTest(example['name']):
                await self._check_order(example, examples['replies'])

    async def test_publication_draft_lifecycle_and_recovery(self):
        """черновик публикации проходит путь создания, редактирования, модерации и восстановления"""
        content = {'category': 'update', 'title': 'Новый рисунок', 'body': 'Бот теперь рисует.'}
        draft = {'publicationId': '42', 'revision': '1', 'latestRevision': '1',
                 'status': 'draft', 'draft': content, 'updatedAt': '2027-01-01T10:00:00Z'}
        edited = {**draft, 'revision': '2', 'latestRevision': '2',
                  'draft': {**content, 'body': 'Бот рисует по просьбе.'}}
        submitted = {**edited, 'revision': '3', 'status': 'in_review'}
        created = {'requestId': 'news_create_42', 'kind': 'publication_create',
                   'status': 'confirmed', 'code': 'ok', 'createdAt': draft['updatedAt'],
                   'publication': draft}
        saved = {'requestId': 'news_save_42', 'kind': 'publication_save',
                 'status': 'confirmed', 'code': 'ok', 'createdAt': edited['updatedAt'],
                 'publication': edited}
        sent = {'requestId': 'news_submit_42', 'kind': 'publication_submit',
                'status': 'confirmed', 'code': 'ok', 'createdAt': submitted['updatedAt'],
                'publication': submitted}
        self.replies.extend([created, {'items': [draft], 'nextCursor': '41'}, draft,
                             saved, sent, created])

        self.assertEqual(await self.client.create_publication(
            request_id='news_create_42', content=content), created)
        self.assertEqual(await self.client.list_publications(cursor='43'),
                         {'items': [draft], 'nextCursor': '41'})
        self.assertEqual(await self.client.get_publication(42), draft)
        self.assertEqual(await self.client.update_publication(
            publication_id=42, request_id='news_save_42', expected_revision=1,
            content=edited['draft']), saved)
        self.assertEqual(await self.client.submit_publication(
            publication_id='42', request_id='news_submit_42', expected_revision='2'), sent)
        self.assertEqual(await self.client.get_publication_request('news_create_42'), created)
        self.assertEqual(self.calls, [
            (_API + '/publications', {'requestId': 'news_create_42', 'content': content}),
            (_API + '/publications', None),
            (_API + '/publications/42', None),
            (_API + '/publications/42', {'requestId': 'news_save_42', 'expectedRevision': '1',
                                         'content': edited['draft']}),
            (_API + '/publications/42/submit', {'requestId': 'news_submit_42',
                                                'expectedRevision': '2'}),
            (_API + '/publication-requests/news_create_42', None),
        ])
        self.assertEqual(self.query_calls, ['', 'cursor=43', '', '', '', ''])

    async def test_publication_stale_and_lost_reply_need_manual_recovery(self):
        """ошибка версии публикации и потеря ответа требуют сверки без автоматического повтора"""
        self.replies.extend([
            web.json_response({'requestId': 'news_save_42', 'kind': 'publication_save',
                               'status': 'rejected', 'code': 'stale'}, status=409),
            {'requestId': 'news_save_42', 'kind': 'publication_save',
             'status': 'rejected', 'code': 'stale'},
            None,
        ])
        content = {'category': 'update', 'title': 'Заголовок', 'body': 'Текст'}
        with self.assertRaisesRegex(BotxError, 'stale') as stale:
            await self.client.update_publication(
                publication_id='42', request_id='news_save_42', expected_revision='1',
                content=content)
        self.assertTrue(stale.exception.rejected)
        self.assertFalse(stale.exception.outcome_unknown)
        with self.assertRaisesRegex(BotxError, 'stale') as saved:
            await self.client.get_publication_request('news_save_42')
        self.assertTrue(saved.exception.rejected)
        self.assertFalse(saved.exception.outcome_unknown)
        with self.assertRaisesRegex(BotxError, 'network_error') as lost:
            await self.client.submit_publication(
                publication_id='42', request_id='news_submit_42', expected_revision='1')
        self.assertTrue(lost.exception.outcome_unknown)
        self.assertEqual(len(self.calls), 3)
        with self.assertRaises(ValueError):
            await self.client.create_publication(
                request_id='invalid', content={
                    'category': 'update', 'title': '', 'body': ' ', 'unknown': True,
                })
        self.assertEqual(len(self.calls), 3)

    async def test_rejects_malformed_publication_response(self):
        """клиент отклоняет неполные и расширенные ответы публикаций"""
        self.replies.append({
            'publicationId': '42', 'revision': '1', 'latestRevision': '1', 'status': 'draft',
            'draft': {'category': 'update', 'title': 'Заголовок', 'body': 'Текст'},
            'updatedAt': '2027-01-01T10:00:00Z', 'ownerId': '9',
        })
        with self.assertRaisesRegex(BotxError, 'invalid_response'):
            await self.client.get_publication('42')

    async def _check_order(self, example, replies):
        requests = []

        async def handler(request, body):
            path = request.path_qs.removeprefix(_API)
            entry = [request.method, path]
            if body is not None:
                entry.append(body)
            requests.append(entry)
            queue = example['responses'].get(f'{request.method} {path}')
            if not queue:
                return _error(500, 'unexpected_request')
            reply = replies[queue.pop(0)]
            if reply is None:
                request.transport.close()
                return web.Response()
            return web.json_response(reply['body'], status=reply.get('status', 200))

        self.handler = handler
        async with BotxClient('private-key', origin=self.origin) as client:
            action = getattr(client, example['action'])
            order = action(**_order_arguments(example['input']))
            if 'error' in example:
                with self.assertRaises(BotxError) as failed:
                    await order
                error = failed.exception
                self.assertEqual({
                    'code': error.code, 'requestId': error.request_id,
                    'httpStatus': error.http_status, 'outcomeUnknown': error.outcome_unknown,
                    'rejected': error.rejected,
                }, example['error'])
            else:
                result = await order
                self.assertEqual({key: result[key] for key in (
                    'requestId', 'operationId', 'status', 'kind'
                )}, example['result'])

        # Only the two initial reads can run in either order.
        if requests[:2] == [['GET', '/wallet'], ['GET', '/rates']]:
            requests[0], requests[1] = requests[1], requests[0]
        self.assertEqual(requests, example['requests'])
        self.assertFalse(any(example['responses'].values()))

    async def test_orders_and_request_bodies(self):
        """buy, sell и reward выбирают кошельки и ставки по виду операции"""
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
        """ошибки аргументов и смешение форматов отклоняются до первого запроса"""
        for method in (self.client.buy, self.client.sell, self.client.reward):
            for change in [{'order_id': ''}, {'order_id': 'a' * 123},
                           {'order_id': 'test/42'}, {'telegram_id': False},
                           {'telegram_id': 0}, {'telegram_id': '00'},
                           {'telegram_id': 2**63}, {'telegram_id': None},
                           {'order_id': None}, {'order_id': 1}, {'amount': '0'},
                           {'amount': 10.1}, {'amount': '1.001'},
                           {'reason': ' '} if method == self.client.reward else {'message': 42}]:
                with self.assertRaises(ValueError):
                    await method(**{**_BUY, **change})
            for extra in [{'request_id': 'second'}, {'recipient': {'bot_id': '8'}},
                          {'expected_rate': '0'}, {'amount_minor': '100'},
                          {'recipient_telegram_id': 300}, {'user_telegram_id': 300}]:
                with self.assertRaises(TypeError):
                    await method(**_BUY, **extra)
        self.assertEqual(self.calls, [])

    async def test_invalid_source_cannot_charge_the_bot(self):
        """ошибка источника не может привести к списанию у бота"""
        params = dict(request_id='r', recipient={'bot_id': 7}, amount_minor=100,
                      expected_rate='0.5')
        with self.assertRaises(TypeError):
            await self.client.debit(**params)
        for value in (None, 0, '03', -1, 1.1, 2**63):
            with self.assertRaises(ValueError):
                await self.client.debit(**params, user_telegram_id=value)
        for extra in [{'user_telegram_id': 300}, {'user_id': 1}, {'expected_revision': 1}]:
            with self.assertRaises(TypeError):
                await self.client.transfer(**params, **extra)
        for change in [{'recipient': {'telegram_id': 300, 'bot_id': 7}},
                       {'recipient': _USER}, {'recipient': None},
                       {'request_id': 'x' * 129}, {'request_id': ' '},
                       {'amount_minor': 0}, {'expected_rate': None}]:
            with self.assertRaises(ValueError):
                await self.client.transfer(**{**params, **change})
        self.assertEqual(self.calls, [])

    async def test_explicit_commands_never_retry_on_their_own(self):
        """перевод бота, списание у игрока и награда имеют разные команды"""
        self.replies.extend([_receipt(), _receipt('sell', 'send'), _receipt('reward', 'gift')])
        self.assertEqual(await self.client.debit(**_DEBIT), _receipt())
        await self.client.transfer(request_id='send', amount_minor='10000',
                                   expected_rate='0.5', recipient={'telegram_id': 300},
                                   message='Приз')
        await self.client.reward(request_id='gift', amount_minor='10000',
                                 recipient_telegram_id=300, reason='Quest', expected_rate='0')
        self.assertEqual([path for path, _ in self.calls],
                         [_API + '/transfers', _API + '/transfers', _API + '/rewards'])
        self.assertEqual(self.posts, [
            {'requestId': 'order_item_42', 'userTelegramId': '300',
             'amountMinor': '10000', 'expectedRate': '0.5', 'recipient': _BOT},
            {'requestId': 'send', 'amountMinor': '10000', 'expectedRate': '0.5',
             'message': 'Приз', 'recipient': {'kind': 'user', 'telegramId': '300'}},
            {'requestId': 'gift', 'amountMinor': '10000', 'expectedRate': '0',
             'recipientTelegramId': '300', 'confirmed': True, 'reason': 'Quest'},
        ])

    async def test_invoices_do_not_confuse_creation_and_settlement(self):
        """создание и восстановление счёта не означают, что игрок заплатил"""
        creation = {'requestId': 'lesson', 'kind': 'payment_create',
                    'status': 'confirmed', 'payment': _INVOICE}
        self.replies.extend([creation, creation, _PAID])
        invoice = await self.client.create_invoice(
            request_id='lesson', payer={'telegram_id': 300}, amount_minor=bc('100'),
            purpose='Lesson', expires_at=_INVOICE['expiresAt'],
        )
        self.assertEqual(invoice['status'], 'open')
        self.assertEqual((await self.client.get_request('lesson')), creation)
        self.assertEqual(await self.client.get_invoice(invoice), _PAID)
        self.assertEqual(self.calls, [
            (_API + '/payment-requests', {
                'requestId': 'lesson', 'payer': {'kind': 'user', 'telegramId': '300'},
                'amountMinor': '10000', 'purpose': 'Lesson', 'expiresAt': _INVOICE['expiresAt'],
            }),
            (_API + '/requests/lesson', None),
            (_API + '/payment-requests/1', None),
        ])

    async def test_unpaid_invoices(self):
        """счёт со статусом open, canceled или expired не подтверждает оплату"""
        for number, status in enumerate(('open', 'canceled', 'expired'), start=1):
            invoice = {**_INVOICE, 'id': str(number)}
            self.replies.append({**invoice, 'status': status})
            current = await self.client.get_invoice(invoice)
            self.assertEqual(current['status'], status)
            self.assertNotIn('operationId', current)
        self.assertEqual(self.calls, [
            (_API + '/payment-requests/' + number, None) for number in ('1', '2', '3')
        ])

    async def test_invalid_invoice(self):
        """нельзя выдать услугу по чужому или неполному чеку"""
        for change in [{'id': '9'}, {'eventId': None}, {'operationId': None},
                       {'amountMinor': '20000', 'feeMinor': '100', 'totalMinor': '20100'},
                       {'providerBotId': '2'}, {'status': 'unknown'},
                       {'payer': {**_USER, 'id': '9'}}, {'payer': {**_USER, 'kind': 'bot'}}]:
            self.replies.append({**_PAID, **change})
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await self.client.get_invoice(_INVOICE)

    async def test_invoice_total(self):
        """оплаченный счёт требует согласованного итога с комиссией"""
        for change in [
            {'totalMinor': '10000'}, {'feeMinor': None}, {'rate': None}, {'status': 'open'},
        ]:
            self.replies.append({**_PAID, **change})
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await self.client.get_invoice(_INVOICE)
        no_fee = {**_PAID, 'rate': '0', 'feeMinor': '0', 'totalMinor': _PAID['amountMinor']}
        self.replies.append(no_fee)
        self.assertEqual(await self.client.get_invoice(_INVOICE), no_fee)

    async def test_refund_by_receipt(self):
        """возврат по чеку включает комиссию и связывает обе операции"""
        refunded = {**_PAID, 'status': 'refunded', 'refundOperationId': '4'}
        operation = {'kind': 'refund', 'operationId': '4', 'originalOperationId': '3'}
        original = {'kind': 'payment', 'operationId': '3', 'refundOperationId': '4'}
        self.replies.extend([_REFUND, refunded, {'items': [operation]}, original])
        result = await self.client.refund(request_id='refund_42', operation_id=3)
        self.assertEqual(result, _REFUND)
        self.assertEqual(await self.client.get_invoice(_PAID), refunded)
        history = await self.client.list_operations(kind='refund')
        self.assertEqual(history['items'], [operation])
        self.assertEqual(await self.client.get_operation(result['originalOperationId']), original)
        self.assertEqual(self.calls, [
            (_API + '/refunds', {'requestId': 'refund_42', 'operationId': '3'}),
            (_API + '/payment-requests/1', None),
            (_API + '/operations', None),
            (_API + '/operations/3', None),
        ])

    async def test_refund_recovery_and_rejection(self):
        """после обрыва можно сверить возврат, повторный возврат даёт сохранённый отказ"""
        rejected = {
            'kind': 'refund', 'requestId': 'second', 'status': 'rejected',
            'code': 'already_refunded', 'originalOperationId': '3',
            'createdAt': '2027-01-01T10:01:00Z',
        }
        self.replies.extend([None, _REFUND, web.json_response(rejected, status=409), rejected])
        with self.assertRaisesRegex(BotxError, 'network_error') as failed:
            await self.client.refund(request_id='refund_42', operation_id=_PAID['operationId'])
        self.assertTrue(failed.exception.outcome_unknown)
        self.assertEqual(failed.exception.request_id, 'refund_42')
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(await self.client.get_request('refund_42'), _REFUND)
        with self.assertRaisesRegex(BotxError, 'already_refunded') as post:
            await self.client.refund(request_id='second', operation_id=_PAID['operationId'])
        with self.assertRaisesRegex(BotxError, 'already_refunded') as saved:
            await self.client.get_request('second')
        for error, status in ((post.exception, 409), (saved.exception, 200)):
            self.assertEqual(error.http_status, status)
            self.assertTrue(error.rejected)
            self.assertFalse(error.outcome_unknown)

    async def test_invalid_refund(self):
        """чужой чек и неверный итог не подтверждают возврат"""
        self.replies.extend([
            {**_REFUND, 'originalOperationId': '8'}, {**_REFUND, 'totalMinor': '10000'},
            {'operationId': '4', 'kind': 'refund'},
        ])
        with self.assertRaisesRegex(BotxError, 'invalid_response') as failed:
            await self.client.refund(request_id='refund_42', operation_id=_PAID['operationId'])
        self.assertTrue(failed.exception.outcome_unknown)
        with self.assertRaisesRegex(BotxError, 'invalid_response'):
            await self.client.get_request('refund_42')
        with self.assertRaisesRegex(BotxError, 'invalid_response'):
            await self.client.get_operation('4')
        for change in [
            {'status': 'refunded'}, {'refundOperationId': '4'},
            {'status': 'refunded', 'refundOperationId': '4', 'operationId': '8'},
        ]:
            self.replies.append({**_PAID, **change})
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await self.client.get_invoice(_PAID)

    async def test_invalid_invoice_creation_and_replay(self):
        """клиент отклоняет неполный счёт при создании, восстановлении и чтении"""
        creation = {'requestId': 'lesson', 'kind': 'payment_create', 'status': 'confirmed'}
        order = dict(request_id='lesson', payer={'telegram_id': 300}, amount_minor='10000',
                     purpose='Lesson', expires_at=_INVOICE['expiresAt'])
        self.replies.extend([
            {**creation, 'payment': None},
            {**creation, 'payment': {**_INVOICE, 'amountMinor': '0'}},
            {**creation, 'payment': _PAID}, _PAID, {**_PAID, 'payer': {**_USER, 'name': 'Иван'}},
        ])
        with self.assertRaises(ValueError):
            await self.client.get_invoice({**_INVOICE, 'payer': {}})
        self.assertEqual(self.calls, [])
        with self.assertRaisesRegex(BotxError, 'invalid_response') as failed:
            await self.client.create_invoice(**order)
        self.assertTrue(failed.exception.outcome_unknown)
        with self.assertRaisesRegex(BotxError, 'invalid_response'):
            await self.client.get_request('lesson')
        with self.assertRaisesRegex(BotxError, 'invalid_response') as failed:
            await self.client.create_invoice(**order)
        self.assertTrue(failed.exception.outcome_unknown)
        self.assertEqual(await self.client.get_invoice(_INVOICE['id']), _PAID)
        self.assertEqual((await self.client.get_invoice(_INVOICE))['operationId'], '3')

    async def test_history_markets_and_correct_query_encoding(self):
        """котировки, пагинация и история используют точные адреса Bot API"""
        market = {'marketId': '3'}
        operation = {'operationId': '5'}
        queries = []

        async def handler(request, body):
            queries.append(dict(request.query))
            return web.json_response(self.replies.popleft())

        self.handler = handler
        self.replies.extend([_RATES, _WALLET, {'items': [market], 'nextCursor': '9:3'},
                             market, {'items': [operation]}, operation])
        self.assertEqual(await self.client.get_rates(), _RATES)
        self.assertEqual(await self.client.get_wallet(), _WALLET)
        page = await self.client.list_markets(search='Тест & +', cursor='12:1')
        self.assertEqual(page, {'items': [market], 'nextCursor': '9:3'})
        self.assertEqual(await self.client.get_market(3), market)
        filters = {'kind': 'payment', 'direction': 'incoming', 'cursor': '8'}
        self.assertEqual((await self.client.list_operations(**filters))['items'], [operation])
        self.assertEqual(await self.client.get_operation('5'), operation)
        self.assertEqual(queries[2], {'search': 'Тест & +', 'cursor': '12:1'})
        self.assertEqual(queries[4], filters)
        with self.assertRaises(ValueError):
            await self.client.get_request('../wallet')
        with self.assertRaises(ValueError):
            await self.client.get_invoice('1?token=x')
        self.assertEqual([path for path, _ in self.calls], [_API + path for path in (
            '/rates', '/wallet', '/markets', '/markets/3', '/operations', '/operations/5',
        )])
        self.assertEqual(len(self.connections), 1)

    async def test_only_identical_orders_share_a_post_and_cancellation_is_local(self):
        """отмена одного покупателя не прерывает общий запрос одинаковых заказов"""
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
        same = {**_BUY, 'telegram_id': '300', 'amount': '100.00'}
        tasks = [asyncio.create_task(self.client.buy(**(same if i % 2 else _BUY)))
                 for i in range(24)]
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
        """30 разных покупок делят запросы ставок и кошелька и получают отдельные чеки"""
        self.handler = self._orders
        orders = [{**_BUY, 'order_id': f'item_{i}'} for i in range(30)]
        receipts = await asyncio.gather(*(self.client.buy(**o) for o in orders))
        self.assertEqual([r['requestId'] for r in receipts],
                         ['order_' + o['order_id'] for o in orders])
        self.assertEqual(len(self.posts), len(orders))
        self.assertEqual(len(self.calls), len(orders) + 2)
        self.assertLessEqual(len(self.connections), 3)

    async def test_same_id_different_parameters_do_not_share_a_result(self):
        """общий номер заказа не объединяет платежи с разными параметрами"""
        async def handler(request, body):
            if request.path.endswith(('/rates', '/wallet')):
                return await self._orders(request, body)
            if body is None or (body.get('userTelegramId') == '300'
                                and body['amountMinor'] == '10000' and 'message' not in body):
                return web.json_response(_receipt())
            return _error(409, 'idempotency_conflict')

        self.handler = handler
        accepted, *failures = await asyncio.gather(
            self.client.buy(**_BUY),
            self.client.buy(**{**_BUY, 'telegram_id': 301}),
            self.client.buy(**{**_BUY, 'amount': '99'}),
            self.client.buy(**_BUY, message='другое'),
            self.client.sell(**_BUY),
            self.client.reward(**_BUY),
            self.client.reward(**_BUY, reason='бонус'),
            return_exceptions=True,
        )
        self.assertEqual(accepted, _receipt())
        self.assertTrue(all(error.code == 'idempotency_conflict' for error in failures))
        self.assertEqual([p['requestId'] for p in self.posts], ['order_item_42'] * 7)

    async def test_failed_shared_rates_preserve_each_order_id(self):
        """ошибка общего запроса ставок сохраняет номер каждого заказа"""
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
        """отмена до расчёта не отправляет платёж, закрытый клиент отклоняет запросы"""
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
        with self.assertRaises(RuntimeError):
            await self.client.get_operation(1)

    async def test_permission_denial_and_lookup_rejection_are_final(self):
        """отказ в POST и тот же отказ при сверке с HTTP 200 обрабатываются одинаково"""
        for code in ('permission_denied', 'permission_limit', 'permission_budget',
                     'insufficient_funds', 'quote_changed'):
            rejected = {'status': 'rejected', 'requestId': 'order_item_42',
                        'kind': 'transfer', 'code': code}
            status = 409 if code == 'quote_changed' else 422
            self.replies.extend([web.json_response(rejected, status=status),
                                 rejected])
            for call, expected in ((self.client.debit(**_DEBIT), status),
                                   (self.client.get_request('order_item_42'), 200)):
                with self.assertRaises(BotxError) as failed:
                    await call
                self.assertEqual(failed.exception.code, code)
                self.assertTrue(failed.exception.rejected)
                self.assertEqual(failed.exception.http_status, expected)
                self.assertFalse(failed.exception.outcome_unknown)
        self.assertEqual(len(self.posts), 5)

    async def test_missing_rate_cannot_be_treated_as_zero(self):
        """нет ставки или прав на чтение кошелька — нет списания"""
        async def handler(request, body):
            if request.path.endswith('/wallet'):
                return _error(403, 'forbidden')
            if request.path.endswith('/rates'):
                return web.json_response({})
            return _error(404, 'not_found')

        self.handler = handler
        with self.assertRaisesRegex(BotxError, 'forbidden') as failed:
            await self.client.buy(**_BUY)
        self.assertEqual(failed.exception.request_id, 'order_item_42')
        for action in (self.client.sell, self.client.reward):
            with self.assertRaisesRegex(BotxError, 'rate_unavailable'):
                await action(**_BUY)
        self.assertFalse(self.posts)

    async def test_verification_after_lost_reply(self):
        """после обрыва сверяем запись и подтверждаем исходные параметры у сервера"""
        saved = _receipt()
        self.wallet_replies.append(_WALLET)
        self.replies.extend([_RATES, None, saved, saved])
        self.assertEqual(await self.client.buy(**_BUY), saved)
        self.assertEqual(self.posts[0], self.posts[1])
        self.assertEqual(self.calls[3][0], _API + '/requests/order_item_42')
        self.assertEqual(len(self.calls), 5)

    async def test_replay_with_changed_or_missing_rate(self):
        """старую выплату можно проверить после изменения или отключения ставки"""
        saved = _receipt('sell')
        self.replies.extend([{'transfer': '2'}, _error(409, 'idempotency_conflict'),
                             saved, saved])
        self.assertEqual(await self.client.sell(**_BUY), saved)
        self.assertEqual(self.posts[0]['expectedRate'], '2')
        self.assertEqual(self.posts[1], {**self.posts[0], 'expectedRate': '0.5'})
        gift = _receipt('reward', 'order_gift')
        self.replies.extend([{}, gift, gift])
        self.assertEqual(await self.client.reward(**{**_BUY, 'order_id': 'gift'}), gift)
        self.assertEqual(self.posts[2]['expectedRate'], '0')

    async def test_missing_lookup_cannot_authorize_another_post(self):
        """при неизвестном результате повтор откладывается до решения приложения"""
        for lookup in [_error(404, 'not_found'), _error(503, 'unavailable'),
                       web.Response(body=b'{'), {'status': 'confirmed'}]:
            self.replies.extend([_RATES, _error(503, 'unavailable'), lookup])
            with self.assertRaises(BotxError) as failed:
                await self.client.reward(**_BUY)
            self.assertTrue(failed.exception.outcome_unknown)
            self.assertFalse(failed.exception.rejected)
            self.assertEqual(failed.exception.request_id, 'order_item_42')
        self.assertEqual(len(self.posts), 4)
        rejected = {'status': 'rejected', 'requestId': 'order_item_42',
                    'kind': 'reward', 'code': 'permission_denied'}
        self.replies.extend([_RATES, _error(503, 'unavailable'), rejected])
        with self.assertRaisesRegex(BotxError, 'permission_denied') as failed:
            await self.client.reward(**_BUY)
        self.assertTrue(failed.exception.rejected)
        self.assertFalse(failed.exception.outcome_unknown)
        self.assertEqual(len(self.posts), 5)

    async def test_verification_failure(self):
        """если сверка прервалась, известный платёж нельзя считать отклонённым"""
        saved = _receipt('sell')
        for reply in [_error(403, 'forbidden'), {**saved, 'operationId': '22'}, None]:
            self.replies.extend([_RATES, _error(503, 'unavailable'), saved, reply])
            with self.assertRaises(BotxError) as failed:
                await self.client.sell(**_BUY)
            self.assertTrue(failed.exception.outcome_unknown)

    async def test_mismatched_receipt(self):
        """сверка не принимает чужую выплату и проверяет Telegram ID по исходной команде"""
        saved = _receipt('sell')
        self.replies.extend([_RATES, _error(503, 'unavailable'), saved,
                             _error(409, 'idempotency_conflict')])
        with self.assertRaisesRegex(BotxError, 'idempotency_conflict'):
            await self.client.sell(**{**_BUY, 'telegram_id': 901})
        self.assertEqual(self.posts[-1]['recipient']['telegramId'], '901')

        for other in [_receipt(), _receipt('reward'),
                      {**saved, 'quote': {**saved['quote'], 'amountMinor': '42',
                                          'totalMinor': '92'}}]:
            self.replies.extend([_RATES, _error(409, 'idempotency_conflict'), other])
            with self.assertRaisesRegex(BotxError, 'idempotency_conflict'):
                await self.client.sell(**_BUY)
        self.assertEqual(len(self.posts), 5)

    async def test_mismatched_bot_after_lost_reply(self):
        """после обрыва чужой чек означает конфликт без повторного списания"""
        other = _receipt()
        other['quote']['recipient'] = {**_BOT, 'id': '8'}
        self.wallet_replies.append(_WALLET)
        self.replies.extend([_RATES, None, other])
        with self.assertRaisesRegex(BotxError, 'idempotency_conflict') as failed:
            await self.client.buy(**_BUY)
        self.assertEqual(failed.exception.request_id, 'order_item_42')
        self.assertEqual(failed.exception.http_status, 200)
        self.assertFalse(failed.exception.outcome_unknown)
        self.assertFalse(failed.exception.rejected)
        self.assertEqual(len(self.calls), 4)
        self.assertEqual(len(self.posts), 1)

    async def test_wrong_direction_and_amount_are_never_confirmation(self):
        """квитанция должна совпадать с направлением списания и получателем"""
        receipt = _receipt('sell')
        for change in [{'sender': _USER}, {'recipient': _BOT}, {'totalMinor': '1'},
                       {'amountMinor': '1'}, {'rate': '1'}, {'feeMinor': None}]:
            self.replies.append({**receipt, 'quote': {**receipt['quote'], **change}})
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await self.client.transfer(
                    request_id='order_item_42', recipient={'telegram_id': '300'},
                    amount_minor='10000', expected_rate='0.5',
                )

        wrong_bot = {**_BOT, 'id': '8'}
        self.replies.append({**_receipt(), 'quote': {**_receipt()['quote'],
                                                     'recipient': wrong_bot}})
        with self.assertRaisesRegex(BotxError, 'invalid_response'):
            await self.client.debit(**_DEBIT)
        quote = {**receipt['quote'], 'amountMinor': '9007199254740992',
                 'feeMinor': '1', 'totalMinor': '9007199254740992'}
        self.replies.append({**receipt, 'quote': quote})
        with self.assertRaisesRegex(BotxError, 'invalid_response'):
            await self.client.get_request('order_item_42')

    async def test_redirect_is_not_followed_and_key_is_not_exposed(self):
        """клиент не следует перенаправлению и не раскрывает ключ"""
        self.replies.append(web.Response(
            status=307, headers={'Location': self.origin + '/elsewhere'},
            body=b'private-key',
        ))
        with self.assertRaises(BotxError) as caught:
            await self.client.get_wallet()
        self.assertNotIn('private-key', str(caught.exception))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(caught.exception.http_status, 307)

    async def test_lost_reply_to_explicit_command(self):
        """потеря ответа не создаёт вторую команду, повтор сохраняет ключ и тело"""
        self.replies.extend([None, _receipt(), _receipt()])
        with self.assertRaisesRegex(BotxError, 'network_error') as failed:
            await self.client.debit(**_DEBIT)
        self.assertTrue(failed.exception.outcome_unknown)
        self.assertEqual(failed.exception.request_id, 'order_item_42')
        self.assertNotIn('private-key', str(failed.exception))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(await self.client.get_request('order_item_42'), _receipt())
        self.assertEqual(await self.client.debit(**_DEBIT), _receipt())
        self.assertEqual(self.posts[0], self.posts[1])

    async def test_unconfirmed_commands(self):
        """нельзя считать конфликт, неполное тело или чужой результат подтверждением"""
        for response, code, unknown in [
            (_error(409, 'idempotency_conflict'), 'idempotency_conflict', False),
            (_error(503, 'unavailable'), 'unavailable', True),
            (web.json_response({}, status=408), 'http_error', True),
            (web.Response(body=b'<html>offline'), 'invalid_response', True),
            ([], 'invalid_response', True),
            *[({**_receipt(), **change}, 'invalid_response', True)
              for change in [{'requestId': 'other'}, {'operationId': None},
                             {'status': 'pending'}, {'code': 'permission_denied'},
                             {'kind': 'reward'}, {'quote': {'amountMinor': '1'}}]],
        ]:
            self.replies.append(response)
            with self.assertRaises(BotxError) as failed:
                await self.client.debit(**_DEBIT)
            self.assertEqual(failed.exception.code, code)
            self.assertEqual(failed.exception.outcome_unknown, unknown)
        self.replies.append(_error(403, 'forbidden'))
        with self.assertRaisesRegex(BotxError, 'forbidden') as failed:
            await self.client.get_wallet()
        self.assertEqual(failed.exception.http_status, 403)
        self.assertEqual(len(self.calls), 12)

    def _hold_response(self, *, stream=False, post_only=False):
        started = asyncio.Event()
        release = asyncio.Event()
        self.addCleanup(release.set)

        async def handler(request, body):
            if post_only and body is None:
                return await self._orders(request, body)
            if stream:
                response = web.StreamResponse()
                await response.prepare(request)
                await response.write(b'{')
            else:
                response = await self._orders(request, body)
            started.set()
            await release.wait()
            return response

        self.handler = handler
        return started, release

    async def test_cancel_during_response_body(self):
        """отмена в полёте прерывает чтение тела, но не доказывает отмену платежа"""
        started, release = self._hold_response(stream=True)
        task = asyncio.create_task(self.client.debit(**_DEBIT))
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        release.set()
        self.assertEqual(len(self.calls), 1)

    async def test_pre_cancel_and_timeout(self):
        """отмена до отправки и таймаут после отправки различимы"""
        started, release = self._hold_response()
        async with BotxClient('private-key', origin=self.origin, timeout=0.2) as client:
            for operation in (client.debit(**_DEBIT), client.buy(**_BUY)):
                task = asyncio.create_task(operation)
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
            self.assertEqual(self.calls, [])
            with self.assertRaisesRegex(BotxError, 'timeout') as failed:
                await client.debit(**_DEBIT)
            self.assertTrue(started.is_set())
            self.assertTrue(failed.exception.outcome_unknown)
            self.assertEqual(failed.exception.request_id, 'order_item_42')
            self.assertEqual(len(self.calls), 1)
            release.set()

    async def test_order_snapshot_and_key_limit(self):
        """номер заказа задаёт один ключ для всех методов, параметры фиксируются до запросов"""
        params = {**_BUY, 'order_id': 'a' * 122}
        key = 'order_' + params['order_id']
        bought = _receipt(request_id=key)
        bought['quote'].update(amountMinor='2050', feeMinor='10', totalMinor='2060')
        self.wallet_replies.append(_WALLET)
        self.replies.extend([_RATES, bought, _RATES, _receipt('sell', key),
                             _RATES, _receipt('reward', key)])
        order = {**params, 'amount': '20.50'}
        pending = self.client.buy(**order)
        order.update(amount='99', telegram_id=888, order_id='changed')
        self.assertEqual(await pending, bought)
        await self.client.sell(**params)
        await self.client.reward(**params)
        self.assertEqual(self.posts[0]['userTelegramId'], '300')
        self.assertEqual(self.posts[0]['amountMinor'], '2050')
        self.assertEqual(self.posts[2]['reason'], 'Награда')
        self.assertEqual([body['requestId'] for body in self.posts], [key] * 3)

    async def test_rejected_orders_are_final(self):
        """отказ в оплате и смена ставки не запускают повторную выплату"""
        for code in ('permission_denied', 'permission_limit', 'permission_budget',
                     'insufficient_funds', 'quote_changed'):
            rejected = {'status': 'rejected', 'requestId': 'order_item_42',
                        'kind': 'transfer', 'code': code}
            status = 409 if code == 'quote_changed' else 422
            self.replies.append(_RATES)
            if not self.posts:
                self.wallet_replies.append(_WALLET)
            self.replies.append(web.json_response(rejected, status=status))
            with self.assertRaises(BotxError) as failed:
                await self.client.buy(**_BUY)
            self.assertEqual(failed.exception.code, code)
            self.assertTrue(failed.exception.rejected)
            self.assertFalse(failed.exception.outcome_unknown)
        self.assertEqual([p['userTelegramId'] for p in self.posts], ['300'] * 5)
        self.assertEqual(len(self.calls), 11)

    async def test_cancel_during_order_post(self):
        """после отмены отправленной команды клиент не выполняет запросы в фоне"""
        started, release = self._hold_response(post_only=True)
        task = asyncio.create_task(self.client.buy(**_BUY))
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        release.set()
        await self.client.close()
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(len(self.posts), 1)

        # Cancellation during reconciliation must not become a network error.
        order = Order('sell', 'order_sale', '300', '10000', None)
        submit = AsyncMock(side_effect=BotxError(
            'network_error', request_id=order.request_id, outcome_unknown=True,
        ))
        lookup = AsyncMock(side_effect=asyncio.CancelledError)
        with self.assertRaises(asyncio.CancelledError):
            await execute_order(
                order, bot_id=None, get_rates=AsyncMock(return_value=_RATES),
                get_wallet=AsyncMock(), get_request=lookup, submit=submit,
            )
        lookup.assert_awaited_once_with(order.request_id)
        submit.assert_awaited_once()

    async def test_share_only_in_flight_reads(self):
        """прямые запросы и заказы делят чтение ставок и кошелька только до ответа"""
        updated = {**_WALLET, 'availableMinor': '101'}
        self.wallet_replies.extend([_WALLET, updated])
        self.replies.extend([_RATES, _receipt(), {'transfer': '2'}, _RATES, _receipt()])
        rates, other_rates, wallet, other_wallet, bought = await asyncio.gather(
            self.client.get_rates(), self.client.get_rates(), self.client.get_wallet(),
            self.client.get_wallet(), self.client.buy(**_BUY),
        )
        rates['transfer'] = '3'
        wallet['botId'] = '8'
        self.assertEqual(other_rates, _RATES)
        self.assertEqual(other_wallet, _WALLET)
        self.assertEqual(bought, _receipt())
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(await self.client.get_rates(), {'transfer': '2'})
        self.assertEqual(await self.client.get_wallet(), updated)
        await self.client.buy(**_BUY)
        self.assertEqual(self.calls[6][1]['recipient'], _BOT)

        # Start a new poll after decoding, before the old waiter resumes.
        # Cleanup of the first call must not remove the second in-flight read.
        load_rates = self.client._load_rates
        next_read = None

        async def poll():
            nonlocal next_read
            result = await load_rates()
            if next_read is None:
                next_read = asyncio.create_task(self.client.get_rates())
            return result

        self.replies.extend([_RATES, {'transfer': '3'}])
        with patch.object(self.client, '_load_rates', poll):
            self.assertEqual(await self.client.get_rates(), _RATES)
            self.assertEqual(await self.client.get_rates(), {'transfer': '3'})
            self.assertEqual(await next_read, {'transfer': '3'})
        self.assertEqual(len(self.calls), 9)

    async def test_cancel_queued_command(self):
        """отмена запроса в очереди освобождает место без отправки команды"""
        started, release = self._hold_response()
        async with BotxClient('private-key', origin=self.origin, max_connections=1) as client:
            first = asyncio.create_task(client.get_rates())
            await asyncio.wait_for(started.wait(), 2)
            queued = asyncio.create_task(client.debit(**_DEBIT))
            last = asyncio.create_task(client.get_wallet())
            await asyncio.sleep(0)
            queued.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await queued
            release.set()
            self.assertEqual(await asyncio.gather(first, last), [_RATES, _WALLET])
        self.assertEqual(self.calls, [(_API + '/rates', None), (_API + '/wallet', None)])

    async def test_timeout_in_queue(self):
        """при таймауте в очереди клиент знает, что команда не отправлена"""
        started, release = self._hold_response()
        async with BotxClient('private-key', origin=self.origin, max_connections=1,
                              timeout=0.2) as client:
            results = await asyncio.gather(*(
                client.debit(**{**_DEBIT, 'request_id': f'charge_{i}'}) for i in range(6)
            ), return_exceptions=True)
            release.set()
        self.assertTrue(started.is_set())
        self.assertEqual(self.posts[0]['requestId'], 'charge_0')
        self.assertEqual(results[0].code, 'timeout')
        self.assertTrue(results[0].outcome_unknown)
        self.assertNotIn('charge_5', [body['requestId'] for body in self.posts])
        self.assertEqual(results[-1].request_id, 'charge_5')
        self.assertEqual(results[-1].code, 'timeout')
        self.assertFalse(results[-1].outcome_unknown)

    async def test_separate_clients_and_explicit_commands(self):
        """запросы разных клиентов и прямые команды выполняются независимо"""
        self.handler = self._orders
        async with BotxClient('private-key', origin=self.origin) as other:
            await asyncio.gather(self.client.buy(**_BUY), other.buy(**_BUY))
        await asyncio.gather(self.client.debit(**_DEBIT), self.client.debit(**_DEBIT))
        self.assertEqual(len(self.posts), 4)
        self.assertEqual(len(self.calls), 8)

    async def test_concurrent_recovery(self):
        """одновременные повторы продажи и награды восстанавливают один чек на заказ"""
        for action in ('sell', 'reward'):
            saved = _receipt(action)
            self.replies.extend([_RATES, None, saved, saved])
            method = getattr(self.client, action)
            orders = [method(**_BUY, **({'reason': 'Награда'} if action == 'reward' and i
                                       else {})) for i in range(10)]
            self.assertEqual(await asyncio.gather(*orders), [saved] * 10)
            self.assertEqual(self.posts[-1], self.posts[-2])
            self.assertEqual(self.calls[-2], (_API + '/requests/order_item_42', None))
        self.assertEqual(len(self.calls), 8)

        # A lost response leaves one shared lookup. Closing the client must
        # join it even when a caller has already stopped waiting.
        started = asyncio.get_running_loop().create_future()

        async def hold_lookup(request_id):
            started.set_result(asyncio.current_task())
            await asyncio.Event().wait()

        self.replies.extend([_RATES, None])
        with patch.object(self.client, 'get_request', hold_lookup):
            first = asyncio.create_task(self.client.sell(**_BUY))
            second = asyncio.create_task(self.client.sell(**_BUY))
            recovery = await asyncio.wait_for(started, 2)
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertFalse(recovery.done())
            await self.client.close()
            self.assertTrue(recovery.cancelled())
            with self.assertRaises(asyncio.CancelledError):
                await second
        self.assertEqual(len(self.calls), 10)
        self.assertEqual(len(self.posts), 5)

    async def test_failed_orders_are_not_cached(self):
        """повтор после общего отказа снова проверяет заказ в BOTX"""
        rejected = {'requestId': 'order_item_42', 'kind': 'transfer', 'status': 'rejected',
                    'code': 'insufficient_funds'}
        for _ in range(2):
            self.replies.extend([_RATES, web.json_response(rejected, status=422)])
        first, second = await asyncio.gather(
            self.client.sell(**_BUY), self.client.sell(**_BUY), return_exceptions=True,
        )
        self.assertIsNot(first, second)
        self.assertTrue(first.rejected and second.rejected)
        self.assertEqual(len(self.calls), 2)
        with self.assertRaisesRegex(BotxError, 'insufficient_funds'):
            await self.client.sell(**_BUY)
        self.assertEqual(len(self.calls), 4)

    async def test_malformed_reads(self):
        """чтение отклоняет неверные ставки, балансы, номера и страницы"""
        for method, args, data in [
            (self.client.get_rates, (), {'transfer': 0.5}),
            (self.client.get_wallet, (), {**_WALLET, 'availableMinor': '-1'}),
            (self.client.get_market, (1,), {'marketId': '2'}),
            (self.client.get_operation, (1,), {'operationId': '2'}),
            (self.client.list_markets, (), {'items': [{'marketId': '0'}]}),
            (self.client.list_operations, (), {'items': [], 'nextCursor': 3}),
            (self.client.list_operations, (), {'items': [{'operationId': 1}]}),
            (self.client.get_wallet, (), {**_WALLET, 'code': 'forbidden'}),
        ]:
            self.replies.append(data)
            with self.assertRaisesRegex(BotxError, 'invalid_response'):
                await method(*args)

    async def test_close_cancels_pending_calls(self):
        """закрытие клиента отменяет активные и ожидающие запросы"""
        started, release = self._hold_response()
        async with BotxClient('private-key', origin=self.origin, max_connections=1) as client:
            tasks = [asyncio.create_task(call) for call in (
                client.get_rates(), client.get_rates(), client.buy(**_BUY),
            )]
            await asyncio.wait_for(started.wait(), 2)
            await client.close()
            results = await asyncio.gather(*tasks, return_exceptions=True)
            self.assertTrue(all(isinstance(e, asyncio.CancelledError) for e in results))
            release.set()
            self.assertEqual(self.calls, [(_API + '/rates', None)])
            with self.assertRaisesRegex(RuntimeError, 'closed'):
                await client.buy(**_BUY)

    async def test_close_cancels_direct_commands(self):
        """закрытие клиента прерывает прямую команду и снимает следующую с очереди"""
        started, release = self._hold_response()
        async with BotxClient('private-key', origin=self.origin, max_connections=1) as client:
            active = asyncio.create_task(client.debit(**_DEBIT))
            await asyncio.wait_for(started.wait(), 2)
            queued = asyncio.create_task(client.debit(**{**_DEBIT, 'request_id': 'next'}))
            await asyncio.sleep(0)
            await client.close()
            results = await asyncio.wait_for(
                asyncio.gather(active, queued, return_exceptions=True), 2,
            )
            release.set()
            self.assertEqual([p['requestId'] for p in self.posts], ['order_item_42'])
            for result in results:
                self.assertIsInstance(result, asyncio.CancelledError)

        # If the caller has no task handle, close() must never try to cancel
        # None. Keep the real event loop and HTTP transport running.
        started, release = self._hold_response()
        with patch('botx_client.client.asyncio', wraps=asyncio) as runtime:
            runtime.current_task.return_value = None
            command = asyncio.create_task(self.client.debit(**{**_DEBIT, 'request_id': 'other'}))
            await asyncio.wait_for(started.wait(), 2)
            self.assertNotIn(None, self.client._requests)
            release.set()
            self.assertEqual(await command, _receipt(request_id='other'))
