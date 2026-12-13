"""Regenerates ``envelope-v1.json``, the cross-language vector for webhook
envelopes (#1512). The hosted seal (``skriftapp/buildapp/webhook_crypto.py``,
``cryptography``'s OpenSSL HPKE) produces it; the bridge's open
(``bridge/src/webhook_crypto.rs``, RustCrypto ``hpke``) must accept every
``valid`` case byte for byte and refuse every ``invalid`` case with the named
error.

Keys are derived from public labels, so they are test-only by construction.
HPKE draws a fresh ephemeral key per seal, so each run writes different
envelopes; any committed output is a valid vector.

Run from the repo root:
``skriftapp/.venv/bin/python -I fixtures/webhook/generate.py``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "skriftapp"))

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # noqa: E402

from buildapp import webhook_crypto as wc  # noqa: E402

DEVICE_ID = "dev-01M9PQZXKA8D"
DEVICE_EPOCH = 2
KEY_VERSION = 7
RECEIVED_MS = 1797133801234


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def labelled_seed(label: str) -> bytes:
    return hashlib.sha256(f"build-webhook-fixture/{label}".encode()).digest()


def raw_public(key) -> bytes:
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


RECIPIENT = X25519PrivateKey.from_private_bytes(labelled_seed("recipient"))
OTHER = X25519PrivateKey.from_private_bytes(labelled_seed("other-recipient"))
IDENTITY_SEED = labelled_seed("identity")
IDENTITY = Ed25519PrivateKey.from_private_bytes(IDENTITY_SEED)


def binding(
    delivery: str, hook: str = "hook-01", revision: str = "rev-a1"
) -> wc.DeliveryBinding:
    return wc.DeliveryBinding(
        device_id=DEVICE_ID,
        hook_id=hook,
        delivery_id=delivery,
        handler_revision=revision,
        device_epoch=DEVICE_EPOCH,
        received_at=datetime.fromtimestamp(RECEIVED_MS / 1000, timezone.utc),
    )


def recipient(private=RECIPIENT, version: int = KEY_VERSION) -> wc.RecipientKey:
    return wc.RecipientKey(DEVICE_ID, version, raw_public(private), DEVICE_EPOCH)


def valid_case(
    name: str, delivery: str, body: bytes, headers: list[tuple[str, bytes]]
) -> dict:
    sealed = wc.seal_delivery(recipient(), binding(delivery), body, headers)
    return {
        "name": name,
        "device_id": DEVICE_ID,
        "hook_id": "hook-01",
        "delivery_id": delivery,
        "handler_revision": "rev-a1",
        "device_epoch": DEVICE_EPOCH,
        "key_version": KEY_VERSION,
        "received_at_ms": RECEIVED_MS,
        "headers": [[name_, b64url(value)] for name_, value in headers],
        "body": b64url(body),
        "envelope": b64url(sealed.envelope),
    }


def raw_plaintext(
    headers: list[tuple[str, bytes]], body: bytes, count: int | None = None
) -> bytes:
    """A plaintext built without intake checks, to prove the opener's own."""
    parts = [struct.pack(">H", len(headers) if count is None else count)]
    for name, value in headers:
        parts += [
            bytes([len(name)]),
            name.encode(),
            struct.pack(">I", len(value)),
            value,
        ]
    return b"".join(parts) + body


def hand_sealed(
    delivery: str, plaintext: bytes, sealed_to=RECIPIENT, version: int = KEY_VERSION
) -> bytes:
    header = wc.encode_header(binding(delivery), version)
    return header + wc._SUITE.encrypt(
        plaintext, sealed_to.public_key(), info=wc.INFO_LABEL + header
    )


def flip(envelope: bytes, index: int) -> bytes:
    changed = bytearray(envelope)
    changed[index] ^= 0x01
    return bytes(changed)


def substitute_hook(envelope: bytes) -> bytes:
    return envelope.replace(b"\x07hook-01", b"\x07hook-02", 1)


def invalid_cases() -> list[dict]:
    good = wc.seal_delivery(recipient(), binding("d-good"), b"{}", []).envelope
    cases = {
        "unsupported_version": (bytes([2]) + good[1:], "UnsupportedVersion"),
        "tampered_ciphertext": (flip(good, len(good) - 20), "Decrypt"),
        "tampered_tag": (flip(good, len(good) - 1), "Decrypt"),
        "tampered_enc": (
            flip(good, len(wc.encode_header(binding("d-good"), KEY_VERSION))),
            "Decrypt",
        ),
        "substituted_hook": (substitute_hook(good), "Decrypt"),
        "substituted_received_at": (
            flip(good, len(wc.encode_header(binding("d-good"), KEY_VERSION)) - 1),
            "Decrypt",
        ),
        "truncated": (good[:-1], "Decrypt"),
        "header_only": (wc.encode_header(binding("d-good"), KEY_VERSION), "Malformed"),
        "wrong_recipient_key": (
            hand_sealed("d-wrong-key", raw_plaintext([], b"{}"), sealed_to=OTHER),
            "Decrypt",
        ),
        "unknown_key_version": (
            hand_sealed("d-unknown", raw_plaintext([], b"{}"), version=KEY_VERSION + 1),
            "UnknownKey",
        ),
        "header_value_empty": (
            hand_sealed("d-empty", raw_plaintext([("webhook-id", b"")], b"{}")),
            "DisallowedHeader",
        ),
        "header_value_1025": (
            hand_sealed("d-1025", raw_plaintext([("webhook-id", b"v" * 1025)], b"{}")),
            "DisallowedHeader",
        ),
        "header_value_control": (
            hand_sealed("d-ctl", raw_plaintext([("webhook-id", b"a\nb")], b"{}")),
            "DisallowedHeader",
        ),
        "header_not_allowlisted": (
            hand_sealed(
                "d-auth", raw_plaintext([("authorization", b"Bearer x")], b"{}")
            ),
            "DisallowedHeader",
        ),
        "header_uppercase_name": (
            hand_sealed("d-upper", raw_plaintext([("Webhook-Id", b"x")], b"{}")),
            "DisallowedHeader",
        ),
        "header_duplicate": (
            hand_sealed(
                "d-dup",
                raw_plaintext([("webhook-id", b"a"), ("webhook-id", b"b")], b"{}"),
            ),
            "DisallowedHeader",
        ),
        "plaintext_count_overruns": (
            hand_sealed("d-overrun", raw_plaintext([], b"", count=3)),
            "Malformed",
        ),
    }
    return [
        {"name": name, "envelope": b64url(envelope), "error": error}
        for name, (envelope, error) in cases.items()
    ]


def registration() -> dict:
    public_key = b64url(raw_public(RECIPIENT))
    created_at_ms = 1797133700000
    challenge = wc.recipient_key_challenge(
        DEVICE_ID, DEVICE_EPOCH, KEY_VERSION, public_key, created_at_ms
    )
    return {
        "identity_private_key": base64.b64encode(IDENTITY_SEED).rstrip(b"=").decode(),
        "identity_public_key": base64.b64encode(raw_public(IDENTITY))
        .rstrip(b"=")
        .decode(),
        "device_id": DEVICE_ID,
        "device_epoch": DEVICE_EPOCH,
        "key_version": KEY_VERSION,
        "public_key": public_key,
        "created_at_ms": created_at_ms,
        "challenge": challenge,
        "signature": base64.b64encode(IDENTITY.sign(challenge.encode())).decode(),
    }


def main() -> None:
    printable = bytes(range(0x20, 0x7F))
    vector = {
        "scheme": "HPKE base, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305",
        "info_label": b64url(wc.INFO_LABEL),
        "recipient": {
            "device_id": DEVICE_ID,
            "device_epoch": DEVICE_EPOCH,
            "key_version": KEY_VERSION,
            "private_key": b64url(labelled_seed("recipient")),
            "public_key": b64url(raw_public(RECIPIENT)),
        },
        "valid": [
            valid_case(
                "github_push",
                "d-github",
                b'{"ref":"refs/heads/main","after":"0d1e"}\n',
                [
                    ("content-type", b"application/json"),
                    ("x-github-event", b"push"),
                    ("x-hub-signature-256", b"sha256=" + b"ab" * 32),
                ],
            ),
            valid_case("empty_body_no_headers", "d-empty-body", b"", []),
            valid_case(
                "binary_body_value_bounds",
                "d-bounds",
                bytes(range(256)) + b"\r\n\x00",
                [("webhook-id", b"x"), ("webhook-signature", (printable * 11)[:1024])],
            ),
        ],
        "invalid": invalid_cases(),
        "registration": registration(),
    }
    out = Path(__file__).with_name("envelope-v1.json")
    out.write_text(json.dumps(vector, indent=2) + "\n")


if __name__ == "__main__":
    main()
