# Webhook socket protocol (#1518)

The bridge opens one outbound WebSocket to the hosted service to take encrypted
webhook calls and report their outcomes. It is independent of the relay and of
browser connections. Hosted code: `skriftapp/buildapp/webhook_socket*.py`.
Bridge code: `bridge/src/webhook_socket/`.

Receipt contract (#1511): a hosted 202 means the queue committed the sealed
bytes; a `stored` frame means the bridge's inbox committed the call
(`webhook_accept` returned Accepted or an identical Duplicate); `delivered`
means a successful script plus a durable agent message. Only calls awaiting a
`stored` receipt expire after seven days.

## Connection

`wss://<api origin>/api/devices/{device_id}/webhook-socket`, TLS verified
(webpki roots). The bridge dials only its paired API origin (the identity's
`approved_by`, default `https://getbuild.ing`). Every frame is one JSON object
in a text message.

| direction | limit |
| --- | --- |
| hosted → bridge | 2 MiB per message and frame (a 1,114,112-byte envelope is 1,485,483 base64url characters plus under 4 KiB of fields) |
| bridge → hosted | 32 KiB per message; a larger one closes with 1009 |

The bridge sends a WebSocket ping every 20 s and ends a connection on which
nothing has arrived for 60 s. Every bridge write (the proof, a close, a text
frame, a ping) must complete by an absolute deadline: 10 s from the start of
the handshake, then 60 s after the last frame heard. A peer that stops reading
therefore ends the connection, and with it the revocation gate's hook list,
within that limit however many writes are queued. The hosted side sends no
pings of its own (hypercorn's `websocket_ping_interval` is unset); it answers
the bridge's pings, resends calls the bridge leaves silent for 30 s, and learns
of a dead bridge when a send fails.

## Handshake

1. Hosted: `{"type":"challenge","nonce":"<base64url, 32 random bytes>","issuer":"<canonical origin>"}`.
2. The bridge refuses (closes) when `issuer` is not its paired origin.
   Otherwise it answers within 10 s:
   `{"type":"auth","proof":"<compact JWS>"}`, signed by `PairedDeviceProof`
   with typ `build-http-webhook-socket+jwt`, audience
   `<issuer>/api/devices/{device_id}/webhook-socket`, and claim `nonce` equal to
   the challenge nonce. The nonce lives only in this connection, so a proof
   cannot be replayed on another one or another replica.
3. Hosted verifies with `bridge_http_proofs.verify` against the approved device
   row, pins that row's `(id, authorization_epoch, created_at)` for the life of
   the socket, and answers
   `{"type":"welcome","device_epoch":<n>,"hooks":[<hook>...]}`.
   A missing, late (10 s), malformed, stale or wrong-nonce proof, a frame other
   than `auth`, or an unapproved or unknown device closes with **4401**.
   When the server cannot use its fingerprint key, or cannot build its queue
   for any other reason, an authenticated device gets no `welcome`: the
   socket closes with **1013** (try again later) and the bridge reconnects
   as after any other close. A socket that is already open is not closed
   when the key becomes unavailable.

`<hook>` is `{"hook_id","project_id","target_agent_id","handler_revision"}`:
the complete list of this pairing's live (not deleted) hooks.

## Hosted → bridge

| frame | meaning |
| --- | --- |
| `{"type":"hooks","device_epoch":n,"hooks":[...]}` | a changed hook list, sent before any call that depends on it |
| `{"type":"call","delivery_id","hook_id","project_id","target_agent_id","handler_revision","device_epoch","key_version","received_at_ms","envelope":"<base64url>"}` | one pending call |
| `{"type":"stored_ack","delivery_id","result":"applied"\|"already_applied"\|"refused"}` | receipt recorded; informational |
| `{"type":"outcome_ack","delivery_id","result":"applied"\|"already_applied"\|"refused"\|"invalid"}` | the outcome is final on the hosted side |

Close **4409**: the pinned pairing no longer holds (re-paired, revoked, or the
device row was replaced, even with the same id and epoch). The bridge must
authenticate again before it recovers or acks anything; frames from the old
socket are never acked after it.

## Bridge → hosted

| frame | when |
| --- | --- |
| `{"type":"stored","delivery_id"}` | only after `webhook_accept` committed the call or confirmed an identical durable duplicate |
| `{"type":"nack","delivery_id","reason":"conflict"\|"storage"\|"invalid"}` | the call was not stored; never followed by `stored` on this connection unless it is sent again |
| `{"type":"outcome","delivery_id","status","code"}` | a settled call: `status` is `delivered` (code null), `script_failed` or `refused` |

Only `applied` and `already_applied` confirm an outcome: the bridge then marks
it reported (`webhook_mark_outcome_reported`). A `refused` or `invalid`
`outcome_ack` is recorded durably by the bridge with that redacted reason only
(never payload), stays unreported and visible for reconciliation, is not resent
in a tight loop, never reruns the handler and never blocks other outcomes.
Unreported outcomes are sent again after every reconnect, even when their
receipt was acked long ago, so a lost `outcome_ack` costs a resend only.

Malformed bridge frames (unknown type, non-object JSON, a `delivery_id` over
128 characters, an outcome without `code`) close with **4400**. An outcome the
queue cannot accept (bad status or code) is answered `invalid`.

Outcome codes (bridge inbox → hosted):

| inbox code | hosted |
| --- | --- |
| HandlerExitFailed | `script_failed` / `script_exit_nonzero` |
| HandlerTimedOut | `script_failed` / `script_timeout` |
| HandlerOutputTooLarge, HandlerOutputInvalid, HandlerOutputEmpty | `script_failed` / `script_output_invalid` |
| HandlerRevisionUnavailable, HandlerSetupFailed, HandlerRunnerUnsupported | `script_failed` / `script_setup_failed` |
| HandlerInterrupted | `script_failed` / `script_interrupted` |
| DecryptFailed, TargetMissing, TargetClosed, HookRevoked, TargetMismatch, DeliveryFailed | `refused` / snake_case of the name |

## Hosted delivery schedule

Defaults are `DeliveryLimits` in `webhook_socket_window.py`.

* Recovery passes run at connect, on a wake, and at least every 15 s
  regardless, so a missed wake costs latency only. The accepting code calls
  `notify_delivery_committed` after its commit: it wakes sockets on this
  replica and, on Postgres, sends `NOTIFY build_webhook_deliveries,
  '<device id>'`. Each replica's listener wakes its sockets for that device,
  and wakes all of them whenever it (re)connects, since notifies can be lost
  while it was down.
* A pass rechecks the pinned pairing (lost → 4409), sends a `hooks` frame if
  the list changed, then walks `recover` pages oldest first, at most 10 pages
  of 100 per pass. The cursor carries over to the next pass and wraps at the
  end, so 1,000 blocked calls ahead of a healthy hook delay it by passes,
  never forever. A full window stops the walk without moving the cursor.
* At most 32 calls are unacknowledged at once, at most 8 per hook, so one busy
  hook cannot starve the rest. Calls of hooks absent from the live list are not
  sent.
* An unacknowledged call is sent again after 30 s. A nacked call is retried on
  the same connection after a backoff of 2 s doubling to 60 s. A call stays
  pending (and expires after seven days) until a `stored` lands.
* A storage error during a pass is logged (by type only) and the pass retried
  on the next tick; the connection stays up.
* Every ack first rechecks the pinned pairing inside the queue's own
  transaction. A storage error on an ack sends no answer, so the bridge
  resends.

## Sweep

Each web replica runs `WebhookQueue.sweep()` at app startup and every 60 s,
whether or not any device is connected (`webhook_sweep.py`, started with the
wake listener by `webhook_socket_controller`'s startup hook). On Postgres a
session advisory lock (`pg_try_advisory_lock`) lets one replica sweep at a
time; the others skip that round. A failed sweep is retried after 5 s,
doubling up to the 60 s period (5, 10, 20, 40, 60 s). Expiry frees per-hook
capacity with no socket connected, and pairings that no longer hold have their calls closed.

## Bridge revocation gate

The client keeps the latest hook list as a gate that #1520 composes into its
`WebhookTargets`. The list is dropped on every disconnect. Until the next
connection's `welcome` arrives the gate answers a transient error, and a call
frame arriving then is dropped: no inbox write, no nack, no attempt charged;
the hosted side resends it. `WebhookTargets::check` errors are reserved for
such registry-wide outages; a refused target never blocks a healthy one. After that a call whose
epoch differs from the welcome's, or whose hook is absent, is refused
`HookRevoked`; one whose project, agent or revision differ is refused
`TargetMismatch`.

## Restart recovery belongs to the runner

The socket never changes a running call. Returning calls a dead process left
`running` (`Store::webhook_recover_after_restart`, which ignores leases) is the
#1520 runner's job: exactly once per process, retried until it succeeds,
before the runner's first claim and before it starts the socket. The runner
also calls `Store::webhook_recover_expired` periodically, so a call whose lease
ran out returns to `pending`. Restarting or redialing the socket leaves every
running lease with the runner that holds it.

## Failover and crash recovery (#1521)

Replicas share only the database, so any replica can serve a reconnecting
bridge: it resends every `pending` call, and a receipt that already landed
through another replica answers `already_applied`. A receipt the hosted
store could not commit is never acknowledged, so the bridge resends it and
the call stays `pending`. A receipt 1 ms inside the seven days keeps the
call for good; one after the sweep expired it is `refused`. On the bridge,
a crash mid-script reruns the script (an attempt fence discards the dead
attempt's late settlement), so each call still posts at most one message.
The installed unit's control-group kill ends the script's background
children; a bridge run outside the unit does not. Evidence and open risks:
[Webhook Security Checklist](<Webhook Security Checklist.md>).
