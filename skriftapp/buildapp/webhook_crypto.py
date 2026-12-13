"""Sealing an accepted webhook call to its target device (#1512).

The hosted ingress seals; only the device's bridge opens
(``bridge/src/webhook_crypto.rs``). Both are held to
``fixtures/webhook/envelope-v1.json``.

Scheme: RFC 9180 HPKE, base mode, single shot, with DHKEM(X25519, HKDF-SHA256),
HKDF-SHA256 and ChaCha20-Poly1305. The recipient key is a dedicated X25519 key
per device, separate from its identity and transport keys.

Envelope v1 (opaque bytes, stored and delivered unchanged)::

    u8 version = 1
    u8 len ‖ device_id ; u8 len ‖ hook_id ; u8 len ‖ delivery_id ;
    u8 len ‖ handler_revision                 (ASCII [A-Za-z0-9._:-], 1..=128)
    u64be device_epoch ; u64be key_version ; u64be received_at_ms
    enc (32 bytes) ‖ ciphertext ‖ tag
    info = INFO_LABEL ‖ header                (header = every byte before enc)

Plaintext: ``u16be count`` then per header ``u8 len ‖ name`` and
``u32be len ‖ value``, then the body to the end, byte for byte. Limits: body
1 MiB, envelope 1 MiB + 64 KiB, at most 16 distinct allowlisted headers whose
values are 1 to 1,024 bytes of printable ASCII.

``device_epoch`` is the device's pairing ``authorization_epoch``: a key or an
envelope from before a re-pairing never matches the device after it.

The clear header holds the fields the ingress asserts. Because the header is
the HPKE ``info``, a changed field makes the open fail. Everything inside the
ciphertext (body, header values) is what an arbitrary HTTP sender supplied and
stays untrusted after opening. Base mode does not authenticate the sealer:
whoever holds the recipient public key can seal, so the bridge accepts
envelopes only from the device-authenticated delivery channel.

No DB or framework imports, and nothing here logs: errors name the kind of
failure, never a value being sealed.
"""

from __future__ import annotations

import base64
import binascii
import re
import struct
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hpke
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PublicKey

from buildapp.pairing_crypto import b64decode_lenient

ENVELOPE_VERSION = 1
INFO_LABEL = b"build-webhook-envelope-v1\x00"
REGISTRATION_LABEL = "webhook-recipient-key.v1"
PUBLIC_KEY_BYTES = 32
MAX_BODY_BYTES = 1024 * 1024
MAX_ENVELOPE_BYTES = MAX_BODY_BYTES + 64 * 1024
MAX_HEADERS = 16
MAX_HEADER_VALUE_BYTES = 1024
MAX_U64 = 2**64 - 1

SIGNATURE_HEADER_ALLOWLIST = frozenset(
    {
        "content-type",
        "x-hub-signature-256",
        "x-github-event",
        "x-github-delivery",
        "x-github-hook-id",
        "x-gitlab-event",
        "x-gitlab-event-uuid",
        "stripe-signature",
        "x-slack-signature",
        "x-slack-request-timestamp",
        "webhook-id",
        "webhook-timestamp",
        "webhook-signature",
        "svix-id",
        "svix-timestamp",
        "svix-signature",
    }
)

_SUITE = hpke.Suite(hpke.KEM.X25519, hpke.KDF.HKDF_SHA256, hpke.AEAD.CHACHA20_POLY1305)
_IDENTIFIER = re.compile(r"[A-Za-z0-9._:-]{1,128}")
_PRINTABLE_ASCII = re.compile(rb"[\x20-\x7e]+")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_ONE_MS = timedelta(milliseconds=1)

Header = tuple[str, bytes]


def _require_identifier(name: str, value: str) -> None:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise ValueError(f"{name} is not a 1-128 character identifier")


def _require_u64(name: str, value: int, minimum: int) -> None:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not minimum <= value <= MAX_U64
    ):
        raise ValueError(f"{name} must be a u64 of at least {minimum}")


def epoch_milliseconds(moment: datetime) -> int:
    """Whole UTC milliseconds since the epoch; refuses anything that would round."""
    if moment.tzinfo is None or moment.utcoffset() != timedelta(0):
        raise ValueError("received_at must be timezone-aware UTC")
    milliseconds, remainder = divmod(moment - _EPOCH, _ONE_MS)
    if remainder or milliseconds < 0:
        raise ValueError("received_at must be whole milliseconds after the epoch")
    return milliseconds


@dataclass(frozen=True)
class DeliveryBinding:
    """The ingress-asserted fields of one accepted call, sealed as HPKE info."""

    device_id: str
    hook_id: str
    delivery_id: str
    handler_revision: str
    device_epoch: int
    received_at: datetime

    def __post_init__(self) -> None:
        for name in ("device_id", "hook_id", "delivery_id", "handler_revision"):
            _require_identifier(name, getattr(self, name))
        _require_u64("device_epoch", self.device_epoch, 0)
        epoch_milliseconds(self.received_at)

    @property
    def received_at_ms(self) -> int:
        return epoch_milliseconds(self.received_at)


@dataclass(frozen=True)
class RecipientKey:
    """One device's accepted webhook recipient public key, for one pairing epoch."""

    device_id: str
    key_version: int
    public_key: bytes
    device_epoch: int

    def __post_init__(self) -> None:
        _require_identifier("device_id", self.device_id)
        _require_u64("key_version", self.key_version, 1)
        _require_u64("device_epoch", self.device_epoch, 0)
        if (
            not isinstance(self.public_key, bytes)
            or len(self.public_key) != PUBLIC_KEY_BYTES
        ):
            raise ValueError("public_key must be 32 raw X25519 bytes")


@dataclass(frozen=True)
class SealedPayload:
    """What the queue stores: the binding it asked for and the opaque envelope."""

    binding: DeliveryBinding
    envelope: bytes
    key_version: int


def _header_value_bytes(value: bytes | str) -> bytes:
    raw = (
        value.encode("latin-1", errors="replace")
        if isinstance(value, str)
        else bytes(value)
    )
    if isinstance(value, str) and not value.isascii():
        raise ValueError("signature header value is not printable ASCII")
    if len(raw) > MAX_HEADER_VALUE_BYTES or not _PRINTABLE_ASCII.fullmatch(raw):
        raise ValueError(
            "signature header value is not 1-1,024 bytes of printable ASCII"
        )
    return raw


def select_signature_headers(
    headers: Iterable[tuple[str, bytes | str]],
) -> tuple[Header, ...]:
    """The allowlisted headers, names lowercased, in arrival order.

    Raises ``ValueError`` for a repeated selected name or a value the envelope
    cannot carry, so ingress refuses the call before accepting it.
    """
    selected: dict[str, bytes] = {}
    for name, value in headers:
        lowered = name.lower()
        if lowered not in SIGNATURE_HEADER_ALLOWLIST:
            continue
        if lowered in selected:
            raise ValueError("duplicate signature header")
        selected[lowered] = _header_value_bytes(value)
    return tuple(selected.items())


def _length_prefixed(value: str) -> bytes:
    raw = value.encode("ascii")
    return bytes([len(raw)]) + raw


def encode_header(binding: DeliveryBinding, key_version: int) -> bytes:
    """The clear envelope header; also, after ``INFO_LABEL``, the HPKE info."""
    _require_u64("key_version", key_version, 1)
    fields = (
        binding.device_id,
        binding.hook_id,
        binding.delivery_id,
        binding.handler_revision,
    )
    return (
        bytes([ENVELOPE_VERSION])
        + b"".join(_length_prefixed(field) for field in fields)
        + struct.pack(">QQQ", binding.device_epoch, key_version, binding.received_at_ms)
    )


def _encode_plaintext(body: bytes, headers: tuple[Header, ...]) -> bytes:
    if len(body) > MAX_BODY_BYTES:
        raise ValueError("body exceeds the envelope limit")
    if len(headers) > MAX_HEADERS:
        raise ValueError("too many signature headers")
    parts = [struct.pack(">H", len(headers))]
    for name, value in headers:
        parts += [_length_prefixed(name), struct.pack(">I", len(value)), value]
    parts.append(body)
    return b"".join(parts)


def seal_delivery(
    recipient: RecipientKey,
    binding: DeliveryBinding,
    body: bytes,
    headers: Iterable[tuple[str, bytes | str]],
) -> SealedPayload:
    """Seal one accepted call to ``recipient``. Drops non-allowlisted headers."""
    if recipient.device_id != binding.device_id:
        raise ValueError("recipient key belongs to another device")
    if recipient.device_epoch != binding.device_epoch:
        raise ValueError("recipient key belongs to another device epoch")
    plaintext = _encode_plaintext(bytes(body), select_signature_headers(headers))
    header = encode_header(binding, recipient.key_version)
    public_key = X25519PublicKey.from_public_bytes(recipient.public_key)
    envelope = header + _SUITE.encrypt(plaintext, public_key, info=INFO_LABEL + header)
    if len(envelope) > MAX_ENVELOPE_BYTES:
        raise ValueError("envelope exceeds its limit")
    return SealedPayload(binding, envelope, recipient.key_version)


def recipient_key_challenge(
    device_id: str,
    device_epoch: int,
    key_version: int,
    public_key_b64: str,
    created_at_ms: int,
) -> str:
    """The message a bridge signs with its identity key to register a key."""
    return (
        f"{REGISTRATION_LABEL}.{device_id}.{device_epoch}.{key_version}."
        f"{public_key_b64}.{created_at_ms}"
    )


def _b64url_decode(value: str) -> bytes:
    """Unpadded base64url, accepted only in its one canonical spelling."""
    decoded = base64.b64decode(
        value + "=" * (-len(value) % 4), altchars=b"-_", validate=True
    )
    if base64.urlsafe_b64encode(decoded).rstrip(b"=").decode("ascii") != value:
        raise ValueError("public key is not canonical unpadded base64url")
    return decoded


def verify_recipient_key(
    identity_public_key_b64: str,
    device_id: str,
    device_epoch: int,
    key_version: int,
    public_key_b64: str,
    created_at_ms: int,
    signature_b64: str,
) -> RecipientKey | None:
    """The key if the device's paired identity signed this registration. Never raises.

    The caller still enforces that ``device_epoch`` is the device's current
    pairing epoch and that ``key_version`` is newer than every key it has
    accepted for the device.
    """
    challenge = recipient_key_challenge(
        device_id, device_epoch, key_version, public_key_b64, created_at_ms
    )
    try:
        identity = Ed25519PublicKey.from_public_bytes(
            b64decode_lenient(identity_public_key_b64)
        )
        identity.verify(b64decode_lenient(signature_b64), challenge.encode("utf-8"))
        return RecipientKey(
            device_id, key_version, _b64url_decode(public_key_b64), device_epoch
        )
    except (InvalidSignature, ValueError, TypeError, binascii.Error):
        return None
