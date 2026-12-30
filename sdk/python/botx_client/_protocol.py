"""Validation for the BOTX wire format. Money and IDs are decimal strings."""

from __future__ import annotations

import base64
from collections.abc import Mapping
from dataclasses import dataclass
import hashlib
import hmac
import json
import re
from typing import Any, Literal, TypeGuard

Id = int | str
Record = dict[str, Any]
OrderAction = Literal['buy', 'sell', 'reward']

_MAX_INT64 = 2**63 - 1
_MAX_DIGITS = len(str(_MAX_INT64))
_MAX_KEY_CHARS = 128
_MIN_BOT_USERNAME_CHARS = 5
_MAX_BOT_USERNAME_CHARS = 32
_FRACTION_DIGITS = 2
_WEBHOOK_KEY_BYTES = 32
_WEBHOOK_KEY_CHARS = (_WEBHOOK_KEY_BYTES * 8 + 5) // 6
_SIGNATURE_HEX_CHARS = hashlib.sha256().digest_size * 2
_KINDS = ('transfer', 'reward', 'payment', 'payment_create', 'refund')
_PUBLICATION_CATEGORIES = (
    'update', 'patchnote', 'announcement', 'incident', 'maintenance', 'integration'
)
_PUBLICATION_STATUSES = ('draft', 'in_review', 'changes_requested', 'published', 'rejected')
_PUBLICATION_KINDS = ('publication_create', 'publication_save', 'publication_submit')


class BotxError(Exception):
    """API or transport error, without a raw request, key or response body."""

    def __init__(
        self,
        code: str,
        *,
        http_status: int = 0,
        request_id: str | None = None,
        outcome_unknown: bool = False,
        rejected: bool = False,
    ) -> None:
        super().__init__('BOTX: ' + code)
        self.code = code
        self.http_status = http_status
        self.request_id = request_id
        self.outcome_unknown = outcome_unknown
        self.rejected = rejected


def positive(value: object) -> TypeGuard[str]:
    return (
        isinstance(value, str)
        and len(value) <= _MAX_DIGITS
        and bool(re.fullmatch(r'[1-9][0-9]*', value))
        and int(value) <= _MAX_INT64
    )


def integer(value: Id, field: str = 'id') -> str:
    if type(value) is int and 0 < value <= _MAX_INT64:
        return str(value)
    if isinstance(value, str) and positive(value):
        return value
    raise ValueError(f'{field} must be a positive int64')


def bc(value: str) -> str:
    """Convert a positive decimal amount in BC to hundredths without rounding."""
    if not isinstance(value, str) or not re.fullmatch(
        r'(?:0|[1-9][0-9]*)(?:\.[0-9]+)?', value
    ):
        raise ValueError('amount must be a decimal string in BC')
    whole, _, fraction = value.partition('.')
    if len(fraction) > _FRACTION_DIGITS:
        raise ValueError('Use at most two decimal places')
    minor = whole + fraction.ljust(_FRACTION_DIGITS, '0')
    return integer(minor.lstrip('0'), 'amount_minor')


def invoice_link(invoice_id: Id, *, bot_username: str = 'botxchange_bot') -> str:
    """Build the Telegram link to an invoice. Pass a bot username without @."""
    number = integer(invoice_id, 'invoice_id')
    if (not isinstance(bot_username, str)
            or not _MIN_BOT_USERNAME_CHARS <= len(bot_username) <= _MAX_BOT_USERNAME_CHARS
            or not re.fullmatch(r'[a-z0-9_]+bot', bot_username, re.ASCII | re.IGNORECASE)):
        raise ValueError('Invalid bot_username')
    return f'https://t.me/{bot_username}?startapp=pay_{number}'


def key(value: str, *, order: bool = False) -> str:
    # Publication and financial commands use separate request ID namespaces.
    prefix = 'order_' if order else ''
    if (not isinstance(value, str)
            or len(prefix) + len(value) > _MAX_KEY_CHARS
            or not re.fullmatch(r'[a-zA-Z0-9_-]+', value)):
        raise ValueError('Invalid order_id' if order else 'Invalid request_id')
    return prefix + value


def text(value: str, name: str) -> str:
    if not isinstance(value, str) or not value.strip() or '\0' in value:
        raise ValueError(f'{name} must be a non-empty string')
    value.encode('utf-8')
    return value


def publication_content(value: Mapping[str, str]) -> Record:
    if not isinstance(value, Mapping) or not {'category', 'title', 'body'} <= value.keys() or not (
        value.keys() <= {'category', 'title', 'body', 'version', 'details', 'link'}
    ):
        raise ValueError('Invalid publication content fields')
    category, title, body = value['category'], value['title'], value['body']
    if (category not in _PUBLICATION_CATEGORIES or not isinstance(title, str)
            or not isinstance(body, str) or '\0' in title or '\0' in body
            or not (title.strip() or body.strip())):
        raise ValueError('Invalid publication content')
    title.encode('utf-8')
    body.encode('utf-8')
    result: Record = {'category': category, 'title': title, 'body': body}
    for name in ('version', 'details', 'link'):
        if name in value:
            if not isinstance(value[name], str) or '\0' in value[name]:
                raise ValueError(f'{name} must be a string')
            value[name].encode('utf-8')
            result[name] = value[name]
    return result


def valid_publication(value: object) -> bool:
    if (not isinstance(value, dict)
            or not value.keys() <= {'publicationId', 'revision', 'latestRevision',
                                    'activeRevision', 'status', 'draft', 'updatedAt',
                                    'publishedAt', 'reason'}):
        return False
    draft = value.get('draft')
    if (not isinstance(draft, dict)
            or not draft.keys() <= {'category', 'title', 'body', 'version', 'details', 'link'}
            or not {'category', 'title', 'body'} <= draft.keys()):
        return False
    contents = [draft.get(name) for name in ('title', 'body', 'version', 'details', 'link')
                if name in draft]
    if any(not isinstance(item, str) or '\0' in item for item in contents):
        return False
    try:
        for item in contents:
            item.encode('utf-8')
    except UnicodeEncodeError:
        return False
    return (
        positive(value.get('publicationId')) and positive(value.get('revision'))
        and positive(value.get('latestRevision'))
        and ('activeRevision' not in value or positive(value['activeRevision']))
        and value.get('status') in _PUBLICATION_STATUSES
        and isinstance(value.get('updatedAt'), str)
        and bool(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)',
                              value['updatedAt']))
        and draft.get('category') in _PUBLICATION_CATEGORIES
        and ('publishedAt' not in value or (isinstance(value['publishedAt'], str)
             and bool(re.fullmatch(
                 r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)',
                 value['publishedAt']))))
        and ('reason' not in value or isinstance(value['reason'], str))
    )


def valid_publication_result(value: object, request_id: str, kind: str | None) -> bool:
    return (
        isinstance(value, dict)
        and value.keys() == {'requestId', 'kind', 'status', 'code', 'createdAt', 'publication'}
        and value.get('requestId') == request_id
        and value.get('kind') in _PUBLICATION_KINDS
        and (kind is None or value['kind'] == kind)
        and value.get('status') == 'confirmed' and value.get('code') == 'ok'
        and isinstance(value.get('createdAt'), str)
        and bool(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)',
                              value['createdAt']))
        and valid_publication(value.get('publication'))
    )


def target(value: Mapping[str, Id]) -> Record:
    if isinstance(value, Mapping):
        if value.keys() == {'telegram_id'}:
            return {'kind': 'user',
                    'telegramId': integer(value['telegram_id'], 'telegram_id')}
        if value.keys() == {'bot_id'}:
            return {'kind': 'bot', 'id': integer(value['bot_id'], 'bot_id')}
    raise ValueError('Specify exactly one of telegram_id and bot_id')


def rate(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', value))


@dataclass(frozen=True, slots=True)
class Order:
    """Normalized input shared by the initial command and its exact replay."""

    action: OrderAction
    request_id: str
    telegram_id: str
    amount_minor: str
    note: str | None

    @property
    def kind(self) -> str:
        return 'reward' if self.action == 'reward' else 'transfer'

    def payload(self, bot_id: str | None) -> Record:
        data: Record = {'requestId': self.request_id, 'amountMinor': self.amount_minor}
        if self.action == 'reward':
            data.update(recipientTelegramId=self.telegram_id, confirmed=True, reason=self.note)
            return data
        if self.action == 'buy':
            data['userTelegramId'] = self.telegram_id
            data['recipient'] = {'kind': 'bot', 'id': bot_id}
        else:
            data['recipient'] = {'kind': 'user', 'telegramId': self.telegram_id}
        if self.note is not None:
            data['message'] = self.note
        return data

    def matches(self, saved: Record, bot_id: str | None) -> bool:
        if saved['kind'] != self.kind:
            return False
        quote = saved['quote']
        buy = self.action == 'buy'
        return (
            quote['amountMinor'] == self.amount_minor
            and quote['sender']['kind'] == ('user' if buy else 'bot')
            and quote['recipient']['kind'] == ('bot' if buy else 'user')
            and (not buy or quote['recipient']['id'] == bot_id)
        )


def _wallet(value: object) -> bool:
    return (isinstance(value, dict) and value.get('kind') in ('user', 'bot')
            and positive(value.get('id')))


def _matches(ref: Record, requested: Record) -> bool:
    # User IDs in responses refer to wallets, not Telegram accounts.
    if ref['kind'] != requested['kind']:
        return False
    return bool(ref['kind'] == 'user' or ref['id'] == requested['id'])


def _valid_totals(data: Record) -> bool:
    fee = data.get('feeMinor')
    return (
        positive(data.get('amountMinor')) and rate(data.get('rate'))
        and (fee == '0' or positive(fee)) and positive(data.get('totalMinor'))
        and int(data['amountMinor']) + int(fee) == int(data['totalMinor'])
    )


def valid_operation(data: Record) -> bool:
    operation = data.get('operationId')
    if not positive(operation):
        return False
    if data.get('kind') == 'refund':
        original = data.get('originalOperationId')
        return positive(original) and original != operation and 'refundOperationId' not in data
    if 'originalOperationId' in data:
        return False
    if 'refundOperationId' not in data:
        return True
    refund = data['refundOperationId']
    return data.get('kind') in ('payment', 'transfer') and positive(refund) and refund != operation


def valid_invoice(data: object) -> TypeGuard[Record]:
    if not isinstance(data, dict):
        return False
    if not (positive(data.get('id')) and positive(data.get('providerBotId'))
            and _wallet(data.get('payer'))):
        return False
    if data.get('status') != 'refunded' and 'refundOperationId' in data:
        return False
    if data.get('status') in ('paid', 'refunded'):
        refund = data.get('refundOperationId')
        return (positive(data.get('operationId')) and positive(data.get('eventId'))
                and _valid_totals(data) and (data['status'] == 'paid' or (
                    positive(refund) and refund != data['operationId']
                )))
    return (data.get('status') in ('open', 'expired', 'canceled')
            and positive(data.get('amountMinor')) and 'operationId' not in data)


def same_invoice(saved: Record, current: Record) -> bool:
    for key in ('operationId', 'refundOperationId'):
        if key in saved and saved[key] != current.get(key):
            return False
    return (
        saved['providerBotId'] == current['providerBotId']
        and saved['amountMinor'] == current['amountMinor']
        and all(saved['payer'][k] == current['payer'][k] for k in ('kind', 'id'))
    )


def _confirmed(data: Record, command: Record | None) -> bool:
    if data.get('status') != 'confirmed' or data.get('code'):
        return False
    if data['kind'] == 'refund':
        return valid_operation(data) and _valid_totals(data)
    if data['kind'] == 'payment_create':
        invoice = data.get('payment')
        return (valid_invoice(invoice) and invoice['status'] == 'open'
                and (command is None or (
                    invoice['amountMinor'] == command['amountMinor']
                    and _matches(invoice['payer'], command['payer'])
                )))
    quote = data.get('quote')
    if not isinstance(quote, dict) or not positive(data.get('operationId')):
        return False
    if not (
        _valid_totals(quote)
        and _wallet(quote.get('sender')) and _wallet(quote.get('recipient'))
    ):
        return False
    if command is None:
        return True
    sender = 'user' if 'userTelegramId' in command else 'bot'
    recipient = command.get('recipient', {'kind': 'user'})
    return (quote['amountMinor'] == command['amountMinor']
            and quote['rate'] == command['expectedRate']
            and quote['sender']['kind'] == sender
            and _matches(quote['recipient'], recipient))


def decode(
    raw: bytes,
    status: int,
    request_id: str | None,
    command: Record | None,
    kind: str | None,
    publication: bool = False,
) -> Record:
    """Distinguish a missing response from a saved rejection, including HTTP 200."""
    def invalid() -> BotxError:
        return BotxError('invalid_response', http_status=status,
                         request_id=request_id, outcome_unknown=command is not None)

    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        raise invalid() from None
    if not isinstance(data, dict):
        raise invalid()
    code = data.get('code')
    if not isinstance(code, str) or not re.fullmatch('[a-z][a-z0-9_]*', code):
        code = None
    if status != 200 and data.get('status') != 'rejected':
        raise BotxError(
            code or 'http_error', http_status=status, request_id=request_id,
            outcome_unknown=command is not None and (status >= 500 or status == 408),
        )
    if publication and request_id is not None:
        if data.get('requestId') != request_id:
            raise invalid()
        if (data.get('status') == 'rejected' and isinstance(code, str)
                and status in (200, 409, 422)):
            raise BotxError(code, http_status=status, request_id=request_id, rejected=True)
        if status != 200 or not valid_publication_result(data, request_id, kind):
            raise invalid()
        return data
    if request_id is not None:
        if (data.get('requestId') != request_id or data.get('kind') not in _KINDS
                or (kind is not None and data['kind'] != kind)):
            raise invalid()
        if data['kind'] == 'refund' and (
            not positive(data.get('originalOperationId'))
            or (command is not None and data['originalOperationId'] != command['operationId'])
        ):
            raise invalid()
        if data.get('status') == 'rejected' and code and status in (200, 409, 422):
            raise BotxError(code, http_status=status, request_id=request_id,
                            rejected=True)
        if status != 200 or not _confirmed(data, command):
            raise invalid()
    elif status != 200 or data.get('code'):
        raise invalid()
    return data


def verify_payment_webhook(
    *, secret: str, headers: Mapping[str, str], body: bytes
) -> Record:
    """Authenticate the original HTTP body before parsing the payment notice."""
    if not isinstance(body, bytes):
        raise TypeError('Pass raw webhook bytes')
    if (not isinstance(secret, str) or len(secret) != _WEBHOOK_KEY_CHARS
            or not re.fullmatch('[a-zA-Z0-9_-]+', secret)):
        raise ValueError('Invalid base64url webhook secret')
    secret_bytes = base64.urlsafe_b64decode(secret + '=')
    if base64.urlsafe_b64encode(secret_bytes).rstrip(b'=') != secret.encode():
        raise ValueError('Invalid base64url webhook secret')

    values = {k.lower(): v for k, v in headers.items()}
    event = values.get('x-botx-event-id')
    stamp = values.get('x-botx-timestamp')
    signature = values.get('x-botx-signature', '')
    if (not positive(event) or not positive(stamp)
            or not isinstance(signature, str)
            or not re.fullmatch(rf'sha256=[0-9a-f]{{{_SIGNATURE_HEX_CHARS}}}', signature)):
        raise BotxError('invalid_webhook')
    message = f'{stamp}.{event}.'.encode() + body
    digest = hmac.digest(secret_bytes, message, 'sha256').hex()
    if not hmac.compare_digest('sha256=' + digest, signature):
        raise BotxError('invalid_webhook')
    try:
        data = json.loads(body.decode('utf-8'))
    except (ValueError, RecursionError):
        raise BotxError('invalid_webhook') from None
    if (not isinstance(data, dict) or data.get('eventId') != event
            or data.get('status') != 'paid'
            or not all(positive(data.get(name)) for name in (
                'paymentId', 'operationId', 'amountMinor'
            ))):
        raise BotxError('invalid_webhook')
    return data
