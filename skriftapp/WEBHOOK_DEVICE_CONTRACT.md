# Hosted webhook device contract — #1517

The hosted app accepts webhook calls for a paired device and holds them, sealed
to that device, until the device collects them. This file is the interface a
bridge (device) and a webhook sender can rely on. Code:
`buildapp/webhook_intake_controller.py`, `buildapp/webhook_device_controller.py`.

Times are whole UTC milliseconds since the epoch (`*_ms`, integers). Every reply
carries `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Refusals are
`{"error": "<code>"}`, sometimes with extra fields named below.

## Sender: `POST /api/webhooks/calls`

| Rule | Detail |
| --- | --- |
| Credential | Header `X-Build-Webhook-Token: <hook secret>`, exactly once. Never in the URL; query strings carry nothing. |
| Body | At most 1 MiB, checked from `Content-Length` and again while streaming. Stored only after sealing to the device's recipient key; no plaintext is stored. |
| Signature headers | Up to 16 sender signature headers, each printable ASCII of at most 1024 bytes, passed to the device byte for byte. A header repeated in any letter case is refused. `X-Gitlab-Token`, `Authorization`, cookies and the Build token are never forwarded. |
| Sender key | First of `Idempotency-Key`, `X-GitHub-Delivery`, `X-Gitlab-Event-UUID`, `Webhook-Id`, `Svix-Id` (1–256 printable ASCII), scoped to the hook. A retry with the same key and the same content returns the original receipt; the same key with different content is a conflict. Calls without a key are stored each time. |
| Receipt time | The server's UTC clock at acceptance, never a sender header. |
| Rate | 120 calls per minute per hook in each app instance, plus 3000 per minute per address at the edge (`webhook_calls` rule). |

**`202 Accepted`** is returned only after the sealed call is committed:

```json
{"delivery_id": "…", "received_at_ms": 1796126400123, "duplicate": false}
```

A retry of a committed call returns the same `delivery_id` and `received_at_ms`
with `duplicate: true`, on any replica sharing the fingerprint key. The receipt
does not depend on waking the device: if the wake module is missing or the
notification fails, the call stays committed and the 202 stands. The device
also finds it on its next collection.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_headers` | Repeated token or signature header, a bad header value, too many signature headers, or a bad sender key. |
| 401 | `not_accepting` | Unknown, expired, rotated-out or deleted secret, or the device is unpaired, revoked or has no active owner. One code for all, so it reveals nothing. |
| 409 | `idempotency_conflict` | Sender key reused with different content. |
| 413 | `request_too_large` | Body over 1 MiB. |
| 429 | `rate_limited` | Hook budget spent; honour `Retry-After`. |
| 503 | `queue_full` | The hook's stored backlog is full; `Retry-After: 60`. |
| 503 | `device_key_unavailable` | The device has no live recipient key. |
| 503 | `intake_unavailable` | The server's fingerprint key is missing or invalid. Other routes keep working. |
| 500 | `intake_failed` | Sealing failed; nothing was stored. |

## Device: `/api/devices/{device_id}/webhooks/…`

Every request carries exactly one `Authorization: Build-Device <compact JWS>`.
The JWS is signed with the device's paired Ed25519 identity key, purpose
`webhook-device`, and adds to the shared bridge proof claims:

* `htm`: the HTTP method;
* `htu`: the exact request path;
* `body_sha256`: unpadded base64url SHA-256 of the exact body bytes (the empty
  body for GET);
* optionally `epoch`, which must equal the device's current authorization epoch.

Each `jti` is accepted once. The device must be approved and its owner an active
member. Bodies are JSON objects of at most 64 KiB with exactly the fields listed;
an extra or missing field is `invalid_request`. Every operation re-checks the
pairing it was authenticated against, so a pairing change mid-request changes
nothing.

| Method and path | Body | Reply |
| --- | --- | --- |
| `GET /recipient-keys` | none | `{"device_epoch", "keys": [Key]}` |
| `POST /recipient-keys` | `{"device_epoch", "key_version", "public_key", "created_at_ms", "signature"}` | `Key` |
| `POST /recipient-keys/{key_version}/withdraw` | `{}` | `Key` |
| `GET /hooks` | none | `{"hooks": [Hook]}` |
| `POST /hooks` | `{"registration_key", "project_id", "target_agent_id", "handler_revision", "label"}` | `201 {"hook_id", "secret", "created": true}`; a repeat with the same `registration_key` and fields is `200` with `secret: null` |
| `POST /hooks/{hook_id}/rotate` | `{"mode": "immediate" \| "overlap", "operation_id"}` | `{"hook_id", "key_version", "rotated_at_ms", "previous_valid_until_ms", "secret", "replayed"}` |
| `POST /hooks/{hook_id}/delete` | `{"expected_pending", "operation_id"}` | `{"hook_id", "cancelled", "deleted_at_ms", "replayed"}` |

`Key` is `{"key_version", "device_epoch", "state", "registered_at_ms",
"retired_at_ms"}`. `Hook` is `{"hook_id", "label", "state", "project_id",
"target_agent_id", "handler_revision", "created_at_ms", "pending_count",
"oldest_pending_received_at_ms", "stored_count", "oldest_stored_received_at_ms",
"credential_version", "rotated_at_ms", "previous_valid_until_ms"}`. A hook
listing never includes a secret.

**Secrets are shown once.** A secret appears only in the reply that created it.
Repeating a registration, rotation or deletion with the same key or
`operation_id` returns the original result with `replayed: true` (or `created:
false`) and `secret: null`. If that reply was lost, rotate again with a new
`operation_id`. `overlap` keeps the previous secret valid for 15 minutes;
`immediate` ends it now. Delete cancels the pending calls only when
`expected_pending` still matches; otherwise it is refused with the actual count
so the device can confirm again.

Withdrawing a recipient key waits for any acceptance that is sealing to it, and
no acceptance seals to it afterwards.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | Not a JSON object, wrong fields, or a field value out of range. |
| 400 | `invalid_key_registration` | The key registration's types, signature or epoch are wrong. |
| 401 | `device_proof_refused` | Missing, repeated, replayed, expired or mis-bound proof, or the device is not approved. |
| 404 | `hook_not_found` | No such hook for this device. |
| 409 | `recipient_key_conflict` | The key version is already registered with different contents. |
| 409 | `registration_conflict` | The `registration_key` is already used with different fields. |
| 409 | `operation_conflict` | The `operation_id` is already used for a different change. |
| 409 | `pending_changed` | Delete refused; `pending` holds the actual count. |
| 413 | `request_too_large` | Body over 64 KiB. |
| 503 | `webhooks_unavailable` | The server's fingerprint key is missing or invalid. |

## Wake

After a newly stored call commits, intake calls
`buildapp.webhook_socket_wakeups.notify_delivery_committed(sessions, device_id)`
(awaited if it returns an awaitable), for at most one second. A missing module, a
failure or a stall past that bound is logged by exception type only and never
changes or delays the receipt beyond it.

## Logging

Nothing logs a secret, proof, body, header value or sender key. Refusals log only
their error code.
