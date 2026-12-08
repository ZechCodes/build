# Secret attachment wire (3.36.0)

Public sealed uploads require an authenticated device-user opening.
HTTP and WebRTC share the same typed methods and execution authority. The
creator binding is the bridge's single-owner principal, `device_user`, rather
than a transient opening ID. The device ID must match the local vault.

The session greeting advertises the three feature names
(`secrets.attachments`, `secrets.sealedUpload`, and `secrets.metadataEvents`),
the four methods and `secrets.changed` because the installed runtime CLI and
composer are shipped together. Clients require the complete capability set
before enabling Secret; existing text/file messages keep their contract.

## Upload and reconciliation

`secrets.create` (`POST /v1/secrets`) accepts `request_id` (canonical UUID),
`device_id`, `creator`, `scope` (StageContext), `grant` (GrantScope), `name`,
nullable `ttl_seconds`, and `sealed_payload`. Unknown fields are refused. The
entire request is capped at 64 KiB; the sealed inner frame is exactly 32 KiB.
The value is UTF-8 encoded and represented as standard unpadded base64 inside
the encrypted envelope, so even 16 KiB of JSON control characters fits without
changing the padding size. `@build/secure-transport` exports `sealSecretUpload` to construct this frame
before any generic adapter sees it. It uses the authenticated device transport
public key and binds every outer field inside the versioned sealed box.

StageContext contains `owner_id`, `conversation_id`, `generation`, and nullable
`draft_id`. An existing agent uses its canonical conversation ID and immutable
thread ID as generation. A provisional recipient uses a canonical draft UUID,
the already-known final workspace/project owner, and nonempty provisional
conversation/generation handles. It cannot transfer to a different owner.
GrantScope is `{scope:"agent",agent_id,conversation_id,generation}` or
`{scope:"project",project_id}`. Project IDs are canonical registry IDs.

The response is metadata only. Repeating the same request and exact sealed
bytes returns the accepted record; changing either bound context or ciphertext
is a conflict. Do not persist the sealed upload body or a plaintext value in a
write queue, cache, draft, history, or diagnostic. After timeout/reload, use
`secrets.list` (`POST /v1/secret-queries`) with `request_ids` to reconcile.

List scope is `{project_id,stage?}`. With no stage, it returns project grants
independently of their originating conversation. With a stage, it also returns
agent grants for that exact stage/final recipient. Optional `secret_ids` and
`request_ids` each contain at most 100 selectors. `limit` is 1–100; opaque
`after` cursors are bound to the query. Responses contain `secrets`,
`server_now`, and nullable `next`. Every descriptor has only IDs, name, grant,
stage, TTL, timestamps, revision and status; no blob state, digest or value.

`secrets.revoke` (`POST /v1/secrets/{secret_id}/revocations`) accepts scope,
secret ID and a UUID operation ID. Revocation commits denial and a metadata-only
receipt together before unlink. The operation ID is bound to the device, creator,
secret ID and exact scope: retries return the original accepted response, and
reuse with a different secret or scope conflicts. Exact responses are retained
for at most 90 days and the newest 4,096 revocation operations across the store.
Older receipts are pruned during maintenance or evicted to keep revocation
available; the permanent tombstone still denies release after a receipt expires.
An already-expired secret remains expired, including when its expiry has not
yet been swept.
`secrets.audit` (`POST /v1/secrets/{secret_id}/audit-queries`)
accepts scope, secret ID, nonnegative `after` sequence and limit 1–100. It
returns metadata events, server time and nullable next sequence. List/audit
execute in the shared bounded SQL lane.

## Task attachments (3.46.0)

A greeting advertising `tasks.secretAttachments` releases the task upload
and write variants alongside agent staging and MCP binding. Clients require
the three secret features, four secret methods, `secrets.changed` and
`tasks.secretDetail`. HTTP openings also require the mounted
`tasks_secretDetail` operation. The bounded detail read arrived in 3.45.0.
Body edits additionally require `tasks.bodyPrecondition`.
Only peers older than wire 3.46 emit `unsupported_feature` for the task attachment variants, including the metadata selectors below.

For `secrets.create`, use `scope: {kind:"task", project_id, target, draft_id}`
and an exact Project grant. Targets are `new_body`, `body` and `comment`.
The last two require `task_id` in the sealed and outer scopes. The draft ID
is a canonical UUID. The authenticated device user may bind eligible stages
through `tasks.create`, `tasks.update` and `tasks.comment` with
`secret_ids`, `draft_id` and a canonical `operation_id`. A body update
also supplies the saved body hash and ordered `expected_secret_ids`. A
legacy edit omitting these fields preserves the saved references. A project
agent stages over its private socket and binds through authenticated
`create_task`, `attach_task_secrets` or `comment_task`. See
[private runtime staging](device-secret-release.md#stage-a-task-secret).

## Task metadata selectors

The task selector uses `scope: {project_id, task_attachments: true}` on
`secrets.list`, `secrets.audit` and `secrets.revoke`. It selects task-origin
project grants for the local device and canonical project, including grants
from departed agents. Archived projects retain metadata, audit and safety
revoke.

Task lists accept up to 100 `secret_ids` and use the usual 1–100 page limit.
For lost browser upload recovery, supply up to 100 canonical `request_ids`
and set `scope.task_stage` to the exact `scope` originally sent to
`secrets.create`. The stage includes the target, project, draft and any
existing task ID. Recovery also matches the authenticated creator and browser
upload origin. Task selectors exclude the thread `stage` and environment
options. Audit and revoke use the project selector without `task_stage`.

Task audit starts with omitted `after` or zero and returns an opaque `next`
cursor bound to the task selector, device, project and secret. Facts carry
`actor_kind`, `actor_id`, nullable actor generation and incarnation, and
nullable task and comment IDs. A user revocation adds a separate fact and
preserves the original attachment fact. Legacy audit keeps numeric cursors
and its thread-shaped facts. Task revoke uses the existing bounded receipts
and project-scoped `secrets.changed` hint. The tombstone, audit fact and
receipt commit together before unlink or hint publication.

## Settings management

Wire 3.49.0 advertises `secrets.management` and enables device-user management
on HTTP and WebRTC. Wire 3.48.0 listed the method names with the rollout
guard closed. Client admission requires the current feature flag, both
management methods, and the complete secret attachment capabilities, methods
and `secrets.changed` event. Environment targets require
`secrets.environmentScope`. Task-origin coverage requires the task attachment
capability and detail route. HTTP checks both optional operation IDs on the
current opening. WebRTC applies edits, receipt recovery and tagged safety
revocation only after `session.hello` on that opening. The authenticated
device-user check still applies to every protected call. Legacy clients keep
their ordinary secret operations.

- `secrets.inventory` (`POST /v1/secrets/inventory-queries`, 8 KiB request)
  runs a metadata-only page query in the SQL read lane. Its `mode` selects
  project, exact Agent recipient or environment coverage. Coverage and an
  opaque query basis describe the returned page.
- `secrets.edit` (`POST /v1/secrets/{secret_id}/edits`, 64 KiB request)
  accepts `mode: "apply"` or `mode: "edit_receipt"`. Both run on the writer
  with the authenticated device user, exact source, expected revision and
  typed operation UUID. Recovery settles the operation even after the source
  project is archived. Replies carry `accepted`, `abandoned` or
  `outcome_unavailable`. A move retires the source and reveals the successor
  only while the device user can still access it. The client refreshes the
  source when a replay omits the successor.
- Audit and safety revoke accept tagged inventory sources through their
  existing resources. The `{kind: "agent", project_id}` selector can resolve
  historical Agent grants in that project. A settings-move grant is selected
  by its current typed source and ID. Audit cursors bind the exact source and
  ID, and the public facts omit the other side of a move.

## Send and delivery

`thread.post` accepts optional `secret_ids` (at most ten distinct IDs) and a
`draft_id` for a provisional draft. Secret-bearing posts require authenticated
user authority, an operation ID and the exact current thread ID. Agent/tool
posts and bare provider commands cannot bind secrets. Send checks the complete
set, current recipient/generation and distinct names. A FULL SQLite transaction
commits all bindings, the message, frozen descriptors and the operation receipt
together. A replay returns that original receipt and never restarts TTL.

TTL starts at durable acceptance. Null TTL leaves `expires_at` null. The
immutable encrypted stage context is retained; a separate final-binding row
records the exact recipient when a draft is promoted. Metadata reads can
reconcile by the original draft or read the final recipient, while release
checks use the current committed final binding. The delivered metadata block
comes from `bridge/templates/messages/attached_secrets.md`, wrapped by each
harness. It includes the grant scope, never the value. Raw CLI retrieval is an
intentional disclosure boundary; see [release authority](device-secret-release.md).

`secrets.changed` carries IDs, revision and scope context only. Project events
route by canonical project ID without looking up the originating conversation.
Treat it as an invalidation: bounded list reads reconcile loss/reordering, and
revisions prevent stale metadata from becoming authoritative. There is no
second durable event cursor and no web-push secret content.

A coalesced hint names at most 100 secret IDs; `truncated:true` with no IDs
requires a full refresh of that scope. If an inactive subscription accumulates
more than 1,000 distinct scopes, it receives a bounded `scope:"device"` hint
with `truncated:true` and no IDs. Refresh every held secret-metadata scope for
that device. This fallback remains restricted to subscriptions requesting the
`secrets.changed` kind. Events are hints, so compare revisions on refreshed
individual descriptors; a different secret's higher revision cannot suppress
another secret's invalidation.

Lifecycle audit facts (`created`, `attached`, `expired`, `revoked`) and existing
release/denial facts share one monotonically increasing audit sequence. The
schema-25 upgrade extends the old audit outcome constraint using a savepoint
and table rebuild, preserving every retained row and the AUTOINCREMENT
high-water even when the highest old row was pruned. Lifecycle facts commit
with their metadata mutation. Release/denial summaries retain their original
meaning; creating or revoking a secret does not increment a denial count.
Agent, conversation, owner and project retirement append `revoked` facts in the
same transaction as their tombstones, then publish `secrets.changed` only after
that transaction commits. Retrying retirement adds neither another fact nor an
event.

## Schema compatibility

Store schema remains 25, extending the unadvertised foundation with final-binding
metadata and idempotent `ensure_lifecycle_audit` / `ensure_revocation_receipts`
upgrades within the shared `secret_audit_upgrade` savepoint. The audit CHECK is
rebuilt from the complete known outcome set: `released`, `secret_unavailable`,
`secret_expired`, `secret_revoked`, `created`, `attached`, `expired`, `revoked`.
The savepoint upgrade adds CLI audit grouping columns before rebuilding the
CHECK, copies all 14 columns by name, and derives the table and five indexes
from the canonical schema. Both fresh and ALTER-upgraded CLI column orders
preserve their data and converge on the same schema. Audit rows, sequence IDs
and SQLite's deleted-row AUTOINCREMENT high-water survive repeated initialization.
Lifecycle appends set attempt count to one and last occurrence to the fact's
timestamp. Only `secret_unavailable`, `secret_expired` and `secret_revoked` enter
denial grouping and its 4,096-group cap. Retention cleanup excludes lifecycle
facts while their secret record or tombstone exists. A secret-record deletion
removes its lifecycle facts in the same SQLite transaction; the current
permanent-tombstone policy therefore retains them for the tombstone's lifetime.
Internal release/denial readers exclude those facts; public audit pages
include them. Release/denial authorization and summary accounting retain their
existing helper.

If secret invalidation contexts exceed their bounded coalescing budget, a
`scope:"device",truncated:true,secret_ids:[]` hint requests a full metadata
refresh for existing secrets subscribers. Per-secret revisions are metadata
versions, not a single scope-wide event cursor: do not discard one secret's
invalidation merely because another secret has a higher revision.
