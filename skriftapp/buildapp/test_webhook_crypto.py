"""The hosted half of the webhook envelope (#1512): sealing a call to a device.

The bridge opens what this seals (``bridge/src/webhook_crypto.rs``); both are
held to ``fixtures/webhook/envelope-v1.json``. These tests pin the wire layout,
the binding of every ingress-asserted field into the HPKE ``info``, the header
allowlist, the limits and the recipient-key registration proof.
"""

from __future__ import annotations

import base64
import json
import struct
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hpke
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from buildapp import webhook_crypto as wc

FIXTURE = (
    Path(__file__).resolve().parents[2] / "fixtures" / "webhook" / "envelope-v1.json"
)
SUITE = hpke.Suite(hpke.KEM.X25519, hpke.KDF.HKDF_SHA256, hpke.AEAD.CHACHA20_POLY1305)
RECEIVED = datetime(2026, 12, 13, 3, 50, 1, 234000, tzinfo=timezone.utc)


def _raw_public(private: X25519PrivateKey) -> bytes:
    return private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def _binding(**overrides) -> wc.DeliveryBinding:
    fields = dict(
        device_id="dev-1",
        hook_id="hook-1",
        delivery_id="0193b2f0-7a1e-7c3d-9a51-0d4b7e2f6c10",
        handler_revision="rev-1",
        device_epoch=2,
        received_at=RECEIVED,
    )
    fields.update(overrides)
    return wc.DeliveryBinding(**fields)


def _split(envelope: bytes) -> tuple[bytes, bytes]:
    """Header (everything before ``enc``) and ``enc ‖ ciphertext``."""
    offset = 1
    for _ in range(4):
        offset += 1 + envelope[offset]
    offset += 24
    return envelope[:offset], envelope[offset:]


def _open(private: X25519PrivateKey, envelope: bytes) -> bytes:
    header, sealed = _split(envelope)
    return SUITE.decrypt(sealed, private, info=wc.INFO_LABEL + header)


def _decode_plaintext(plaintext: bytes) -> tuple[list[tuple[str, bytes]], bytes]:
    (count,) = struct.unpack_from(">H", plaintext, 0)
    offset, headers = 2, []
    for _ in range(count):
        name_len = plaintext[offset]
        name = plaintext[offset + 1 : offset + 1 + name_len].decode("ascii")
        offset += 1 + name_len
        (value_len,) = struct.unpack_from(">I", plaintext, offset)
        headers.append((name, plaintext[offset + 4 : offset + 4 + value_len]))
        offset += 4 + value_len
    return headers, plaintext[offset:]


@pytest.fixture
def recipient_private() -> X25519PrivateKey:
    return X25519PrivateKey.generate()


@pytest.fixture
def recipient(recipient_private: X25519PrivateKey) -> wc.RecipientKey:
    return wc.RecipientKey("dev-1", 3, _raw_public(recipient_private), device_epoch=2)


def test_seal_round_trips_exact_body_and_selected_headers(recipient, recipient_private):
    body = b'{"a":1}\r\n\x00\xff trailing '
    headers = [
        ("Content-Type", b"application/json"),
        ("X-Hub-Signature-256", b"sha256=abc"),
        ("Authorization", b"Bearer sender-secret"),
        ("X-GitLab-Token", b"sender-token"),
        ("Webhook-Id", "msg_1"),
    ]
    sealed = wc.seal_delivery(recipient, _binding(), body, headers)

    assert sealed.key_version == 3
    assert sealed.binding == _binding()
    got_headers, got_body = _decode_plaintext(_open(recipient_private, sealed.envelope))
    assert got_body == body
    assert got_headers == [
        ("content-type", b"application/json"),
        ("x-hub-signature-256", b"sha256=abc"),
        ("webhook-id", b"msg_1"),
    ]


def test_header_layout_carries_every_ingress_field_in_clear(recipient):
    envelope = wc.seal_delivery(recipient, _binding(), b"", []).envelope
    header, sealed = _split(envelope)

    expected = bytes([1])
    for value in ("dev-1", "hook-1", "0193b2f0-7a1e-7c3d-9a51-0d4b7e2f6c10", "rev-1"):
        expected += bytes([len(value)]) + value.encode("ascii")
    expected += struct.pack(">QQQ", 2, 3, 1797133801234)
    assert header == expected
    assert len(sealed) == 32 + 2 + 16  # enc, empty header count, tag


@pytest.mark.parametrize("offset", [0, 3, 10, 40, -24, -16, -1])
def test_any_header_substitution_fails_to_open(recipient, recipient_private, offset):
    envelope = bytearray(wc.seal_delivery(recipient, _binding(), b"body", []).envelope)
    header_len = len(_split(bytes(envelope))[0])
    index = offset if offset >= 0 else header_len + offset
    envelope[index] ^= 0x01
    with pytest.raises((InvalidTag, IndexError, ValueError)):
        _open(recipient_private, bytes(envelope))


def test_wrong_recipient_key_fails_to_open(recipient):
    envelope = wc.seal_delivery(recipient, _binding(), b"body", []).envelope
    with pytest.raises(InvalidTag):
        _open(X25519PrivateKey.generate(), envelope)


def test_seal_refuses_a_key_for_another_device(recipient):
    with pytest.raises(ValueError, match="device"):
        wc.seal_delivery(recipient, _binding(device_id="dev-2"), b"", [])


def test_seal_refuses_a_key_registered_under_another_epoch(recipient_private):
    key = wc.RecipientKey("dev-1", 3, _raw_public(recipient_private), device_epoch=1)
    with pytest.raises(ValueError, match="epoch"):
        wc.seal_delivery(key, _binding(device_epoch=2), b"", [])


@pytest.mark.parametrize(
    "overrides",
    [
        {"device_id": ""},
        {"hook_id": "h" * 129},
        {"delivery_id": "has space"},
        {"handler_revision": "rév"},
        {"device_epoch": -1},
        {"device_epoch": True},
        {"received_at": datetime(2026, 12, 13)},
        {"received_at": RECEIVED + timedelta(microseconds=1)},
        {"received_at": RECEIVED.astimezone(timezone(timedelta(hours=1)))},
    ],
)
def test_binding_rejects_fields_outside_the_contract(overrides):
    with pytest.raises(ValueError):
        _binding(**overrides)


def test_recipient_key_rejects_bad_shapes():
    with pytest.raises(ValueError):
        wc.RecipientKey("dev-1", 0, b"\x01" * 32, device_epoch=0)
    with pytest.raises(ValueError):
        wc.RecipientKey("dev-1", 1, b"\x01" * 31, device_epoch=0)


def test_limits_fail_closed(recipient):
    with pytest.raises(ValueError, match="body"):
        wc.seal_delivery(recipient, _binding(), b"x" * (wc.MAX_BODY_BYTES + 1), [])
    with pytest.raises(ValueError, match="header"):
        wc.seal_delivery(
            recipient,
            _binding(),
            b"",
            [("content-type", b"v" * (wc.MAX_HEADER_VALUE_BYTES + 1))],
        )


def test_limit_constants_match_the_contract():
    assert wc.MAX_BODY_BYTES == 1_048_576
    assert wc.MAX_ENVELOPE_BYTES == 1_114_112
    assert wc.MAX_HEADERS == 16
    assert wc.MAX_HEADER_VALUE_BYTES == 1024
    assert len(wc.SIGNATURE_HEADER_ALLOWLIST) <= wc.MAX_HEADERS


def test_largest_possible_envelope_fits_the_cap(recipient):
    binding = _binding(
        device_epoch=wc.MAX_U64,
        device_id="d" * 128,
        hook_id="h" * 128,
        delivery_id="x" * 128,
        handler_revision="r" * 128,
    )
    key = wc.RecipientKey(
        "d" * 128, wc.MAX_U64, recipient.public_key, device_epoch=wc.MAX_U64
    )
    headers = [
        (name, "v" * wc.MAX_HEADER_VALUE_BYTES)
        for name in sorted(wc.SIGNATURE_HEADER_ALLOWLIST)
    ]
    envelope = wc.seal_delivery(
        key, binding, b"b" * wc.MAX_BODY_BYTES, headers
    ).envelope
    assert len(envelope) <= wc.MAX_ENVELOPE_BYTES


def test_body_at_the_limit_seals(recipient, recipient_private):
    body = b"y" * wc.MAX_BODY_BYTES
    envelope = wc.seal_delivery(recipient, _binding(), body, []).envelope
    assert _decode_plaintext(_open(recipient_private, envelope))[1] == body


def test_select_signature_headers_filters_and_lowercases():
    selected = wc.select_signature_headers(
        [("Stripe-Signature", "t=1,v1=x"), ("Cookie", b"c"), ("SVIX-ID", b"msg_1")]
    )
    assert selected == (("stripe-signature", b"t=1,v1=x"), ("svix-id", b"msg_1"))


def test_a_repeated_signature_header_is_refused_rather_than_overwritten():
    with pytest.raises(ValueError):
        wc.select_signature_headers([("Webhook-Id", b"a"), ("webhook-id", b"b")])


def test_header_values_that_are_not_latin1_are_refused():
    with pytest.raises(ValueError):
        wc.select_signature_headers([("webhook-id", "☃")])


def _registration(identity: Ed25519PrivateKey, public_key: bytes, **overrides):
    fields = dict(
        device_id="dev-1",
        device_epoch=2,
        key_version=4,
        public_key_b64=base64.urlsafe_b64encode(public_key).rstrip(b"=").decode(),
        created_at_ms=1797133801234,
    )
    fields.update(overrides)
    challenge = wc.recipient_key_challenge(**fields)
    signature = base64.b64encode(identity.sign(challenge.encode())).decode()
    identity_b64 = base64.b64encode(
        identity.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    ).decode()
    return fields, identity_b64, signature


def test_registration_challenge_format():
    assert (
        wc.recipient_key_challenge("dev-1", 2, 4, "AAAA", 17)
        == "webhook-recipient-key.v1.dev-1.2.4.AAAA.17"
    )


def test_verify_recipient_key_accepts_the_identity_signature(recipient_private):
    identity = Ed25519PrivateKey.generate()
    public_key = _raw_public(recipient_private)
    fields, identity_b64, signature = _registration(identity, public_key)

    key = wc.verify_recipient_key(identity_b64, signature_b64=signature, **fields)
    assert key == wc.RecipientKey("dev-1", 4, public_key, device_epoch=2)


@pytest.mark.parametrize(
    "tamper",
    [
        {"device_id": "dev-2"},
        {"device_epoch": 3},
        {"key_version": 5},
        {"created_at_ms": 1},
        {
            "public_key_b64": base64.urlsafe_b64encode(b"\x02" * 32)
            .rstrip(b"=")
            .decode()
        },
    ],
)
def test_verify_recipient_key_refuses_any_substituted_field(recipient_private, tamper):
    identity = Ed25519PrivateKey.generate()
    fields, identity_b64, signature = _registration(
        identity, _raw_public(recipient_private)
    )
    fields.update(tamper)
    assert (
        wc.verify_recipient_key(identity_b64, signature_b64=signature, **fields) is None
    )


def test_verify_recipient_key_refuses_another_identity_and_junk(recipient_private):
    fields, _, signature = _registration(
        Ed25519PrivateKey.generate(), _raw_public(recipient_private)
    )
    other = base64.b64encode(
        Ed25519PrivateKey.generate()
        .public_key()
        .public_bytes(Encoding.Raw, PublicFormat.Raw)
    ).decode()
    assert wc.verify_recipient_key(other, signature_b64=signature, **fields) is None
    assert wc.verify_recipient_key("!!", signature_b64="!!", **fields) is None
    short = dict(fields, public_key_b64="AAAA")
    assert wc.verify_recipient_key(other, signature_b64=signature, **short) is None


_B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def _spare_bits_set(canonical: str) -> str:
    index = _B64URL.index(canonical[-1])
    return canonical[:-1] + _B64URL[index ^ 1]


@pytest.mark.parametrize(
    "reencode",
    [
        lambda canonical: canonical + "=",
        lambda canonical: canonical[:10] + "*" + canonical[10:],
        lambda canonical: canonical[:10] + "\n" + canonical[10:],
        _spare_bits_set,
    ],
    ids=["padded", "stray-character", "newline", "spare-bits-set"],
)
def test_verify_recipient_key_accepts_only_the_canonical_key_encoding(
    recipient_private, reencode
):
    identity = Ed25519PrivateKey.generate()
    public_key = _raw_public(recipient_private)
    canonical = base64.urlsafe_b64encode(public_key).rstrip(b"=").decode()
    fields, identity_b64, signature = _registration(
        identity, public_key, public_key_b64=reencode(canonical)
    )
    assert (
        wc.verify_recipient_key(identity_b64, signature_b64=signature, **fields) is None
    )


def _fixture() -> dict:
    return json.loads(FIXTURE.read_text())


def _b64u(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def test_fixture_vectors_open_and_match_their_declared_contents():
    vector = _fixture()
    private = X25519PrivateKey.from_private_bytes(
        _b64u(vector["recipient"]["private_key"])
    )
    assert _b64u(vector["recipient"]["public_key"]) == _raw_public(private)

    for case in vector["valid"]:
        envelope = _b64u(case["envelope"])
        header, _ = _split(envelope)
        binding = _binding(
            device_id=case["device_id"],
            hook_id=case["hook_id"],
            delivery_id=case["delivery_id"],
            handler_revision=case["handler_revision"],
            device_epoch=case["device_epoch"],
            received_at=datetime.fromtimestamp(
                case["received_at_ms"] / 1000, timezone.utc
            ),
        )
        assert header == wc.encode_header(binding, case["key_version"])
        headers, body = _decode_plaintext(_open(private, envelope))
        assert body == _b64u(case["body"])
        assert headers == [(name, _b64u(value)) for name, value in case["headers"]]


def test_fixture_registration_signature_verifies():
    registration = _fixture()["registration"]
    key = wc.verify_recipient_key(
        registration["identity_public_key"],
        registration["device_id"],
        registration["device_epoch"],
        registration["key_version"],
        registration["public_key"],
        registration["created_at_ms"],
        registration["signature"],
    )
    assert key is not None
    assert (
        wc.recipient_key_challenge(
            registration["device_id"],
            registration["device_epoch"],
            registration["key_version"],
            registration["public_key"],
            registration["created_at_ms"],
        )
        == registration["challenge"]
    )
