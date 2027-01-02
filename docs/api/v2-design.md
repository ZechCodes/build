# A REST API and live updates for Build

## What changes

The app can follow the same links and send the same requests over HTTPS or WebRTC. One WebSocket carries live updates. The bridge keeps the current sign-in process.

- **Read** — `GET /v2/projects/p7/tasks?status=ready` returns a page of ready tasks.
- **Write** — `POST /v2/threads/th9/messages` with `{"body":"Check the fix"}` returns `201` when saved. Retrying with the same key won’t send it twice.
- **Live update** — A short reply arrives in the `changed` event. If the phone is up to date, it shows the reply without another request.

## How far we can go

Covering **11 API families** and retiring old routes totals roughly **85–167 engineer-days**. Use these figures to compare the size of the work. Agents will do it, so elapsed time will vary. Each stopping point leaves a usable app.

- **Steps 1–2 · 7–12 total.** Filter tasks and open long histories a page at a time. Existing writes and live updates still work.
- **Through step 3 · 11–19 total.** See agent replies live over the WebSocket and catch up after sleep.
- **Through step 4 · 17–29 total.** Track slow workspace creation, even after closing the app.
- **Through step 5 · 25–45 total.** Send messages and edit tasks safely across connection changes.
- **Through step 6 · 36–64 total.** Add resumable transfers and protected image links to the new API.

## 1. Finding the right resource

Design baseline `2461cb14dda9`. Section 6 shows six examples, section 9 gives cost and rollout, and section 10 maps all 228 existing HTTP operations. Prefix unversioned paths with `/v2`. Use the returned same-bridge links. IDs are opaque and case-sensitive. They select objects without granting access.

| Entry point | Where to go next |
|---|---|
| `GET /environments` and `GET /projects` | Discover configured sources, projects, workspaces and tasks. |
| `GET /projects/{project}/tasks` | Each task has a stable `/tasks/{task}` link. Comments are children. The timeline mixes comments and lifecycle events. A review belongs to a task and links to immutable snapshots. |
| `GET /workspaces?project=p7` | Directory and checkout links. Runs track work in a checkout. Plans are retained planning records. |
| `GET /entities/{entity}/agents` | The project, workspace or run links to its roster. Each thread link identifies the addressed owner, agent, conversation and generation, including shared transcripts. Refuse stale links after reset. |
| `GET /board` and `GET /alerts` | Stable inbox row IDs include checkouts without a conversation. Preferences and cursors belong to the signed-in principal. |
| `GET /directories` and `GET /checkouts/{checkout}/entries` | Authorized picker roots and scoped files. Resolve a private relative path via `POST /checkouts/{checkout}/entry-query`. Recheck the selected root, membership and source generation for files and Git. |
| `GET /operations/{operation}` | The caller’s saved outcome or progress, completed effects and result links. |

GET reads. POST creates a child or requests an explicit effect such as `/actions/merge`. PUT sets a named value. PATCH edits selected fields. Each action has a fixed route and typed input.

**Removal always uses DELETE on the member**, without a body. Require the current validator for versioned data. Project deletion also requires the confirmation from the deletion preview in `X-Build-Confirmation`, bound to the actor, project, selected task disposition and exact consequences. Send `tasks=delete` only if approved. For a webhook include `expected_pending` in the query. Recheck before removal. Reject changed consequences and require another preview.

**Close a task only with `POST /tasks/{task}/actions/close`.** This records the reason and applies the review rules. Reject edits into or out of Closed. Use reopen to leave it. Routing through v1 still invokes the same lifecycle checks.

**Removing a workspace.** Finish checks eligibility and records completed work in history. Reclaim checks active holds and Git safety, cleans up eligible branches and records outcomes on linked tasks. Plain delete removes the workspace without a completion record. All three remove local files and retain ownership and review protections.

## 2. Common rules

### Lists, searches and history

Use GET with declared query parameters. Decode once. Reject malformed paths, unknown selectors and duplicate scalar fields. Private or oversized selectors such as path lists or secret scopes use the named read-only POST queries in the map. Keep sensitive values out of URLs and logs. A secret’s management link uses an opaque handle.

- Combine different filters with **and**, repeated values of one filter with **or**. Omission imposes no condition. Include finished tasks unless filtered out. Support status, number, labels, assignees and exclusions, watch, blocking, activity, workspace, tracker, review, parent and placement filters. Use `true` and `false` for flags. Send `limit` for the page size. Lists return summaries. Fetch initial counts separately. Live updates can carry refreshed counts.
- Task order defaults to `sort=-number`. Also accept updated, priority and anchor. Minus means descending. Break ties by ID in the same direction. A page has `items` and `next_cursor`, null at the end. Bound by item count and encoded size. Give oversized content a versioned link.
- The opaque cursor binds principal, collection, filters, sort, last sort value and last ID. Continue strictly beyond that pair, even if the row was deleted. For descending order take rows with a smaller value or, on ties, a smaller ID. A busy list keeps moving. Deduplicate by ID, keep the newest revision and use change events to reconcile rows that moved across the boundary. Use scoped sync for a consistent rebuild.
- Repeat the same selectors with the cursor. A mismatch gives `400 invalid_cursor`. Expired history gives `410 cursor_expired`. Histories start newest first at a fixed upper bound. Use `after` for forward reads from an exclusive message position or `anchor` to include a particular comment. These are first-page selectors. Older-page cursors carry their own bounds.

**Conversation catch-up.** A thread’s current tail includes a `change_cursor` bound to its generation. Send it as `changed_since` to get new messages **and** updates to older messages, including delivery failures. Use the bridge’s update order (`bridge/src/store/conversations.rs:199–206`). Page to a fixed upper bound using `next_cursor`. Only the final page supplies the next `change_cursor`. Keep `after` for paging by message position. Never combine it with `changed_since` or advance the change cursor from a history page.

### Results and edits

| Response | Meaning |
|---|---|
| 200 | Read, edit or quick action with its result. Assignment and local Git actions finish in one round trip. |
| 201 + Location | Created resource, including a saved message. |
| 202 + Location | Durable acceptance of long work. The link identifies its operation. |
| 204 | Successful removal with no result. |
| 206 / 304 | Byte range or unchanged authorized representation. |

Use `application/merge-patch+json`. Missing fields stay unchanged, arrays replace, null clears a nullable value. Reject unknown or immutable edits atomically. Return a strong ETag with the exact editable item. Require `If-Match` on versioned edits, replacements and deletion. Use `If-None-Match: *` for create-only PUT. A parent action carries its expected version, Git heads or thread generation as appropriate. Recheck at commit. Independent appends can proceed concurrently. Merge read cursors only within the same generation and observed window.

Default to `Cache-Control: private, no-store`. The app paints from its authorized local cache. Recheck authority before returning 304 for `If-None-Match`. Use the validator of the exact representation, never a summary tag for an edit. Clear inaccessible data on logout or scope loss. Keep tickets and secret material out of the view cache.

### One error body

```json
{"status":412,"code":"version_conflict","message":"The task changed.","request_id":"r8","retryable":false,"details":{"current_etag":"\"t18\""}}
```

Branch on `code`. Include only safe details. Echo or assign `X-Build-Request-Id` on each attempt.

| Status | Meaning and recovery |
|---|---|
| 400, 405, 422 | Correct syntax, method or invalid fields. |
| 401, 403, 404 | Renew credentials, respect refusal or handle absence. Hide existence where required. |
| 409, 410 | Resolve conflicting state or recover expired data. |
| 412, 428 | Fetch current state before editing again. |
| 413–416 | Correct size, target length, content type or byte range. |
| 426, 429, 503 | Renegotiate version or honor Retry-After with jitter. |
| 500 | Preserve request ID and reconcile any uncertain effect. |

A transient failure never overrides the retry rules. If a byte stream fails after headers, terminate it and revalidate before resuming.

## 3. Retrying writes and tracking long work

**One client UUID per intent.** Save the pending input, destination, database ID, UUID and first-attempt time before sending. Use that UUID as `Idempotency-Key` and operation ID on both connections. The greeting carries the database ID separately. An offline draft keeps its UUID until sent. A changed database ID requires reconciliation before sending pending writes. Check the ID again on session renewal or a change of connection.

1. Authenticate and authorize. Claim the UUID once within the database and principal. Compare the canonical method, target, input, preconditions and dependencies. Ignore transport, trace ID and credentials. Return the saved result for the same request, checking its receipt before retesting stale preconditions. Reuse with different input gives `409 key_conflict`. Concurrent copies share one execution.
2. For local writes commit the state, any delivery intent and receipt together. For external effects record intent first, then settle against actual state. Preserve existing message, voice filing, creation and review identities. Keep creator dependencies and `X-Build-After`. A quick action still returns its final result directly.
3. On a lost reply check `GET /operations/{uuid}`. If absent on the same database, retry with identical content and UUID. Stop automatic retries after 24 hours. From then on, check status and reconcile before any user-directed retry. **The app never resends a write 90 days or more after its first attempt**, even with user direction. The bridge may no longer recognize the key. If age is unknown, reconcile without resending.
4. Keep full settled results for at least **30 days**. After compaction, preserve a marker with identity, request fingerprint and outcome. Keep it permanently only for environment, project and workspace creation. Delete all other markers 90 days after settlement. While the marker exists, an identical repeat gets `410 result_expired` and the known outcome without re-execution. Keep unresolved effects until reconciled. Always recheck access to saved results. Store no raw secret for deduplication.

Reads, temporary watches and stream controls need no business receipt. Chunks use upload identity and offset. Preserve the limited lifetime and single-use semantics of temporary services such as dictation.

**Long work.** Return 202 only after saving recoverable work such as provisioning, network Git or a merge. Return `queued`, `running`, `succeeded`, `failed`, `partial` or `needs_reconciliation` on the operation resource. Include progress, completed effects and a result link or nested failure. A successful lookup returns 200 even when the work failed. Poll using Retry-After or watch the ID. Losing the connection stops waiting. On restart check actual effects and revalidate ownership and versions before continuing. Never blindly redo a merge, push, deletion or agent launch.

## 4. One application WebSocket

Keep discovery and the current session lifecycle at `/.well-known/build-bridge` and `/v1/sessions`. Add separate offers for resource families and application events. The bridge calls an authenticated session an Opening.

1. Use the existing bearer, `X-Build-Session`, peer or hosted connector checks, browser Origin and scope rules. POST `/v2/event-tickets` with `{}`. Bind the short-lived single-use ticket to this caller, origin, session, authority and predecessor binding. For replacement, name the last binding in `X-Build-Subscription`.
2. Upgrade `wss://bridge.example/v2/events` offering `build.events.v2` and `ticket.<opaque>` as subprotocols. Echo only `build.events.v2`. No credentials in URLs or logs. Recheck authority and capacity. Consume the ticket, compare the predecessor and install the sole new binding atomically. Fence the old sender. Send hello first. A lost hello with unknown binding requires a fresh session.
3. Register the client with `PUT /session/client`. Install a watch with `PUT /subscriptions/{id}` on the binding. Choose a fresh ID. To change interests install the successor first, refresh, then DELETE the old one. Reject conflicting reuse. Ignore late events from removed IDs or old sockets. Start buffering before the PUT and return success only once the watch is active.
4. Only registration and watches require a live event binding. Verify any supplied binding. Recheck permissions on renewal, while idle and before sending. Cancel queued and blocked output when authority ends. Close and clear affected data on loss of scope.

The application event vocabulary follows. Each line is a separate JSON message.

```json
{"type":"hello","binding":"b17","database_id":"db3"}
{"type":"changed","subscription":"chat9","resource":"/v2/threads/th9/messages","before":"u72","after":"u73","data":{"items":[{"position":"42","id":"m42","author":"agent","body":"The panel fits in portrait."}],"removed":[]}}
{"type":"operation","subscription":"jobs7","resource":"/v2/operations/20af0011-8c28-4e19-9002-000000000008","state":"succeeded"}
{"type":"ping","nonce":"p1"}
{"type":"pong","nonce":"p1"}
{"type":"reset","reason":"slow_reader"}
```

### Carry small changes for open views

Negotiate `changed.data` for WebSocket, WebRTC and SSE. Without it, keep the existing event format and read behavior. A `changed` event always names the watch and resource. For an open view, include `before`, `after` and `data` together when the bridge can supply the **complete** change between those two cursors. Otherwise send only the link and watch ID in `changed`.

- **Contents.** `data.items` contains new or updated records in the same representation as their GET. `data.removed` lists IDs that left this view, including rows that no longer match its filter. Remove them only from this scope. Related fields use the same GET representations. Never send a partial change with an advanced cursor.
- **Scope.** Use the exact authorized view, including filters, projection and generation. `before` and `after` are the source’s opaque sync cursors, or thread change cursors for messages. They are independent of history page positions. Use the same starting cursor as the current GET. If the source cannot provide one, send the link.
- **Size and access.** Cap `data` at **16 KiB (16,384 bytes)** of uncompressed UTF-8 JSON after redaction. Above that, send the link. File contents, large diffs, older history and anything the viewer has not opened always use links. Apply the GET’s authorization and redaction to every field and removal ID. Never include secret values. Recheck authority before sending and discard revoked output.
- **Queue.** Prepare bodies outside the app lock. Charge the entire encoded event, including `data`, to the outbound byte budget. If another change for the same watch and resource is already waiting, replace both with one link, release the displaced bytes and keep that link until sent. This avoids joining changes across a gap.

For the board, carry changed rows and removals to avoid reloading the board and environments. For a project task list, include changed summaries and absolute column counts in `data.columns`. For an open task, include `data.task` and changed timeline entries in `data.items`. Each view advances its own cursor. Skip a roster read when the matching agent state already supplies the complete roster. Apply the same rule to small model, harness, icon metadata, webhook, secret-name and library changes. Keep v1 pushes intact.

Deliver in order on each live connection. Replies may race events. Bound the queue by bytes and count. On overflow or a stalled send, try reset and close even if reset cannot be delivered. Ping periodically, echo the nonce and close on timeout. Probe on foreground resume. Recover after any unexplained close.

Keep SSE for legacy clients and networks that cannot upgrade. Negotiate the same v2 notifications on the existing physical SSE subscription when offered. Use heartbeat comments there. Never run two authoritative streams or downgrade after an authorization failure. Terminal and voice retain separate tickets and streams because ordered input, screen output and audio have their own timing and backpressure requirements.

## 5. After sleep, disconnection or reset

**On a live change**, check the active binding and watch first. In one cache transaction compare the exact view’s committed cursor with `before`. On a match with complete `data`, merge by ID, apply removals, update related fields and save `after`. Skip the reads for that view, including any counts or detail the event supplied. Refresh the screen from the cache without a request. If the body or a cursor is missing, `before` differs from the saved cursor, or recovery is in progress, ignore the body and mark the view dirty. Use the recovery read below from the last committed cursor. Never install `after` from a hint or let an older reply overwrite a newer view.

Keep displaying cached authorized data. Reconnect with jittered backoff. Renew or reopen the session, compare database identity, register and reinstall watches **before** reading. Ignore old replies. A socket replacement alone leaves an upload intact.

- Use `GET /sync/{scope}/head`, `/changes?cursor=…` and `/snapshot` for device, project task summaries and task detail. Obtain scope links from the session, resource or watch. Bind them to authority and filters. Page through a fixed upper bound. Only the final page supplies the durable `sync_cursor`. Apply updates and deletions with that cursor atomically.
- If history expired or the database changed, stage a fresh snapshot. Replace only that scope and preserve pending drafts. If scope sync is unavailable, refetch the watched resources. For a thread, use `GET /threads/{thread}/messages?changed_since=…` with the last committed change cursor. Merge by message ID, preserving position, and commit the new cursor with the last page. On a changed generation or expired cursor, invalidate stale history and fetch a fresh tail with its change cursor. Check pending operations independently.
- While rebuilding, keep only dirty resource links from incoming events. Catch up those resources after installing the snapshot. A change during a reread marks it dirty again. Serialize the final drain and return to live processing with incoming notifications. Bound the dirty set and restart recovery on overflow. No event history is required.

## 6. Six examples

Illustrative requests and responses. Omitted context includes authentication, the current session, request IDs, JSON content type and unrelated fields. Secret material, file bytes and upload proofs are placeholders.

### A. List and filter tasks

```http
GET /v2/projects/p7/tasks?status=ready&label=bridge&sort=-updated&limit=1

200 OK
ETag: "list92"

{"items":[{"id":"t8","title":"Resize panel","status":"ready","updated":"2027-01-02T10:00:00Z"}],"next_cursor":"pg2"}

GET /v2/projects/p7/tasks?status=ready&label=bridge&sort=-updated&limit=1&cursor=pg2

200 OK

{"items":[{"id":"t3","title":"Inspect logs","status":"ready","updated":"2027-01-02T09:00:00Z"}],"next_cursor":null}

GET /v2/projects/p7/tasks?status=done&cursor=pg2

400 Bad Request

{"status":400,"code":"invalid_cursor","message":"Start a new page for these filters.","request_id":"r3","retryable":false}
```

The second page continues below the original time and ID of t8 even if t8 changed since the first read. A matching watch update moves or removes the row in the cached list.

The task list accepts repeated `number`, `state`, `status`, `label`, `assignee`, `exclude_assignee`, `workspace`, `tracker`, `review`, `exclude_review`, and `parent` selectors. An assignee is `agent:<id>`, `user`, `project_agent`, `dispatch_pending`, `any`, or `none`. Review selectors accept `pull_request` and `snapshot`. A parent or workspace ID must belong to the task's project. The scalar flags are `watched`, `blocked`, `held`, `undelivered`, `unfinished`, `top_level`, and `later`. Activity selectors are `attention_rule=asked|legacy` and `done_since` in epoch milliseconds. Each page defaults to 100 items and accepts up to 500. Looking up a task by its number is the same list with `number` set.

### B. Open a long task and read older comments

```http
GET /v2/tasks/t8/timeline?include=task&limit=2

200 OK

{"task":{"id":"t8","title":"Resize panel","revision":"17"},"items":[{"id":"c93","type":"comment","body":"Ready to test."},{"id":"e92","type":"move","status":"ready"}],"next_cursor":"older92","sync_cursor":"t93"}

GET /v2/tasks/t8/timeline?include=task&limit=2&cursor=older92

200 OK

{"task":{"id":"t8","title":"Resize panel","revision":"17"},"items":[{"id":"c91","type":"comment","body":"Reproduced."},{"id":"c90","type":"comment","body":"Try portrait."}],"next_cursor":"older90"}

GET /v2/tasks/t8/timeline?include=task&limit=2&cursor=older90

410 Gone

{"status":410,"code":"cursor_expired","message":"Reopen near the last visible comment.","request_id":"r6","retryable":false}
```

Recover with `GET /v2/tasks/t8/timeline?anchor=c90`. Preserve position by ID. Use `/tasks/t8/comments` for comments alone. Request `include=task,secret_refs` only with explicit permission. Voice can find an older ask by anchor without requesting secrets. For an edit, read the individual task’s ETag and PATCH with If-Match. On the 412 in section 2, keep the draft and reconcile it with the new record.

**A comment arrives on the open task.** The initial read saved `t93` for the open task. It receives one event.

```json
{"type":"changed","subscription":"task8","resource":"/v2/tasks/t8/timeline?include=task","before":"t93","after":"t94","data":{"task":{"id":"t8","title":"Resize panel","revision":"18"},"items":[{"id":"c93b","type":"comment","body":"Looks good on my phone."}],"removed":[]}}
```

The app saves the task, comment and `t94` together. It displays the comment with no follow-up request. The older-history cursor stays separate.

### C. Send a message, lose the reply and see the agent answer

The roster supplies the exact thread link. The phone has saved messages through position 40 and the tail’s change cursor `u70`.

```http
PUT /v2/subscriptions/chat9
X-Build-Subscription: b17
If-None-Match: *

{"topic":"thread","thread_id":"th9","kinds":["messages","delivery"]}

201 Created
Location: /v2/subscriptions/chat9

{"id":"chat9","read":"/v2/threads/th9/messages"}

POST /v2/threads/th9/messages
Idempotency-Key: 20af0011-8c28-4e19-9002-000000000007

{"body":"Check the fix"}

201 Created
Location: /v2/threads/th9/messages/41

{"id":"m41","position":"41","delivery":"queued"}
```

Suppose the 201 is lost when the phone switches to WebRTC. Reconnect to the same database, reinstall the watch under a fresh ID and check the saved UUID. Keep one pending bubble until matched.

```http
GET /v2/operations/20af0011-8c28-4e19-9002-000000000007

200 OK

{"state":"succeeded","result":"/v2/threads/th9/messages/41","delivery":"queued"}
```

The message is saved. During reconnect, two updates queued for this watch collapse to one link. The phone catches up from `u70`.

```json
{"type":"changed","subscription":"chat10","resource":"/v2/threads/th9/messages"}
```

```http
GET /v2/threads/th9/messages?changed_since=u70

200 OK

{"items":[{"position":"41","id":"m41","author":"user","body":"Check the fix","delivery":"delivered"},{"position":"42","id":"m42","author":"agent","body":"The panel fits in portrait."}],"next_cursor":null,"change_cursor":"u73"}
```

A later event supplies message 41’s read time even though the phone already holds 42.

```json
{"type":"changed","subscription":"chat10","resource":"/v2/threads/th9/messages","before":"u73","after":"u74","data":{"items":[{"position":"41","id":"m41","author":"user","body":"Check the fix","delivery":"delivered","seen_at":"2027-01-02T10:04:00Z"}],"removed":[]}}
```

With `u73` committed, update m41 in place, keep m42 and save `u74` atomically. A phone still at `u70` instead reads `?changed_since=u70`. Paging with `after=42` would miss the update.

If reset happened before the original save, keep the draft and confirm the new destination. The POST would have returned this error.

```http
409 Conflict

{"status":409,"code":"thread_replaced","request_id":"r12","message":"This conversation was reset.","retryable":false}
```

### D. Create a slow workspace

```http
POST /v2/projects/p7/workspaces
Idempotency-Key: 20af0011-8c28-4e19-9002-000000000008

{"name":"panel-work"}

202 Accepted
Location: /v2/operations/20af0011-8c28-4e19-9002-000000000008
Retry-After: 2

{"state":"queued"}

GET /v2/operations/20af0011-8c28-4e19-9002-000000000008

200 OK

{"state":"running","progress":{"step":"prepare_directories","done":1,"total":2}}

GET /v2/operations/20af0011-8c28-4e19-9002-000000000008

200 OK

{"state":"succeeded","result":"/v2/workspaces/ws3"}

GET /v2/workspaces/ws3

200 OK
ETag: "ws3.1"

{"id":"ws3","name":"panel-work","status":"ready"}
```

A client watching `{"topic":"operations","ids":["20af0011-8c28-4e19-9002-000000000008"]}` can fetch on the operation event in section 4. On partial failure show the retained workspace and retry only the unfinished preparation.

```json
{"state":"partial","result":"/v2/workspaces/ws3","completed":["d1"],"error":{"status":409,"code":"source_moved","request_id":"r14","message":"The second source moved.","retryable":false}}
```

### E. Upload an image, resume and display it

Use the current signed resume mechanism for every v2 upload. Bind the stage to the authenticated session and verified destination. Keep the private signing key on the client. Do not send a watch or event binding.

```http
POST /v2/uploads

{"target":{"kind":"task_attachment","project_id":"p7"},"name":"panel.png","size":1024,"resume_key":"20af0011-8c28-4e19-9002-000000000009","resume_public_key":"PUBLIC","resume_signature":"PROOF_FOR_SESSION_A"}

201 Created
Location: /v2/uploads/u1

{"id":"u1","next_offset":0}

PUT /v2/uploads/u1/chunks/0
Content-Type: application/octet-stream

[first 512 PNG bytes]

200 OK

{"next_offset":512}
```

Replacing the WebSocket has no effect. If **the session** changes, sign for session B using the same key and original target. Repeat the reservation with `resume_only`. Reauthorize the client, serialize with pending writes and fence the prior session before returning the confirmed offset. Never allocate a new stage on this request.

```http
POST /v2/uploads

{"target":{"kind":"task_attachment","project_id":"p7"},"name":"panel.png","size":1024,"resume_key":"20af0011-8c28-4e19-9002-000000000009","resume_public_key":"PUBLIC","resume_signature":"PROOF_FOR_SESSION_B","resume_only":true}

200 OK

{"id":"u1","next_offset":512}

PUT /v2/uploads/u1/chunks/256
Content-Type: application/octet-stream

[overlapping bytes]

409 Conflict

{"status":409,"code":"offset_mismatch","request_id":"r17","message":"Use the confirmed offset.","retryable":false,"details":{"next_offset":512}}

PUT /v2/uploads/u1/chunks/512
Content-Type: application/octet-stream

[remaining 512 PNG bytes]

200 OK

{"next_offset":1024}

POST /v2/uploads/u1/actions/commit
Idempotency-Key: 20af0011-8c28-4e19-9002-000000000010

{}

200 OK

{"attachment_id":"a5","state":"staged"}

POST /v2/tasks/t8/comments
Idempotency-Key: 20af0011-8c28-4e19-9002-000000000011

{"body":"Portrait view","attachments":["a5"]}

201 Created
Location: /v2/tasks/t8/comments/c94

{"id":"c94","attachments":[{"id":"a5","content":"/v2/assets/asset5"}]}

GET /v2/assets/asset5

200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment
X-Content-Type-Options: nosniff
Cache-Control: private, no-store, no-transform
Accept-Ranges: bytes
ETag: "image5"

[1024 PNG bytes]
```

The split above illustrates recovery. Negotiate chunk size. An identical chunk retry returns the confirmed offset. On lost commit response check its receipt. If the stage expired, return 410 and reconcile before restarting. Recheck quota, target and overwrite permission before publishing.

Task bytes become readable only after association. Thread bytes require the registered generation and library bytes the catalog version. Recheck on every request. `Range: bytes=0-511` with `If-Match: "image5"` gives 206 and `Content-Range: bytes 0-511/1024`. Refuse a changed version with 412 or invalid range with 416. Use authenticated fetch, validate and decode the image, show a local object URL and release it on disposal.

### F. Wake a phone

The old connection died during sleep. The last durable task cursor is d90. Renew the session if needed. The ticket request below replaces a known predecessor on an existing session. Omit that header on a new session.

```http
POST /v2/event-tickets
X-Build-Subscription: b17

{}

201 Created
Cache-Control: no-store

{"path":"/v2/events","ticket":"example-ticket"}
```

The browser opens `wss://bridge.example/v2/events` with protocols `build.events.v2` and `ticket.example-ticket`. After the 101 upgrade the server sends hello.

```json
{"type":"hello","binding":"b18","database_id":"db3"}
```

```http
PUT /v2/session/client
X-Build-Subscription: b18

{"client":"phone"}

200 OK

{"binding":"b18"}

PUT /v2/subscriptions/tasks7
X-Build-Subscription: b18
If-None-Match: *

{"topic":"project_tasks","project_id":"p7"}

201 Created
Location: /v2/subscriptions/tasks7

{"id":"tasks7","scope":"sc7"}

GET /v2/sync/sc7/changes?cursor=d90

410 Gone

{"status":410,"code":"cursor_expired","request_id":"r25","message":"Refresh this project.","retryable":false}

GET /v2/sync/sc7/snapshot

200 OK

{"items":[{"id":"t8","revision":"19","status":"in_progress"}],"next_cursor":null,"sync_cursor":"d105"}
```

During the snapshot a link-only change arrives. The client marks the project dirty and catches up from the installed snapshot before finishing recovery.

```json
{"type":"changed","subscription":"tasks7","resource":"/v2/projects/p7/tasks"}
```

```http
GET /v2/sync/sc7/changes?cursor=d105

200 OK

{"items":[{"kind":"upsert","task":{"id":"t8","revision":"20","status":"in_review"}}],"next_cursor":null,"sync_cursor":"d106"}
```

Commit the new cache and d106 together. Ignore old replies and check any pending UUIDs. The screen stayed visible throughout.

## 7. WebRTC carries the same request

Build one request. Hand it to either connection. **Method, path including the query string, application headers and body bytes stay identical.** A `Location` or event link works directly on either. No operation-name translation. Return the same status, headers and body, including structured errors.

Here is the application request from example C on HTTPS.

```http
POST /v2/threads/th9/messages
Content-Type: application/json
Idempotency-Key: 20af0011-8c28-4e19-9002-000000000007
X-Build-Request-Id: r10

{"body":"Check the fix"}
```

For WebRTC an ordered, reliable data channel frames each request or response. Send the following metadata and then exactly the indicated number of body bytes. The request ID pairs concurrent replies and identifies fragments if needed. The body below has no trailing newline.

```json
{"method":"POST","path":"/v2/threads/th9/messages","headers":{"Content-Type":"application/json","Idempotency-Key":"20af0011-8c28-4e19-9002-000000000007","X-Build-Request-Id":"r10"},"length":24}
```

```json
{"body":"Check the fix"}
```

```json
{"status":201,"headers":{"Content-Type":"application/json","Location":"/v2/threads/th9/messages/41","X-Build-Request-Id":"r10"},"length":48}
```

```json
{"id":"m41","position":"41","delivery":"queued"}
```

A GET carries the literal target, for example `/v2/projects/p7/tasks?status=ready&label=bridge&sort=-updated&limit=1`, with no body. A failed POST carries the same 409 and JSON as example C. Carry validators, ranges, dependency and confirmation headers unchanged. Reject absolute URLs, undeclared methods and ambiguous headers at the shared matcher. Never forward to an arbitrary host.

**Only the connection differs.** HTTPS authenticates with its bearer and session. RTC uses authenticated signaling and bound peer channels. Transport credentials, Origin checks and upgrade plumbing stay with their transport. Bind the same user, scopes and session context before dispatch. The relay carries signaling only. A transport receipt does not prove a write committed.

- Reuse the RTC app channel for ordinary requests and the same event objects, beginning with hello. No WebSocket ticket on RTC. On a carrier change establish new watches, check the database ID and recover as in section 5.
- Use the assets channel for large byte bodies with the original method, path, headers, range and response contract. Keep bytes off the notification queue. Retain separate terminal and voice channels. HTTPS retains the existing terminal and voice upgrades and confirmed voice takeover. RTC retains its busy refusal.
- Negotiate the new framing before use. Old peers continue on their existing wire format.

## 8. One definition in the bridge

Keep the shared execution service and dispatcher. Add each declaration alongside its typed input, result and failure types in `bridge/src/api/v2/<family>.rs`. One small table per family supplies the method, literal path template, parsed fields, permissions, binding requirement, execution class, retry behavior and handler. Derive discovery and contract checks from those tables. Both transports use the same route parser. The service owns state, storage, activity marks, job recovery and notifications. The app owns presentation and draft reconciliation.

For example, `GET /projects/{project}/tasks` reads path and query into `ListTasks`, authorizes the project and runs on the SQL read lane. It returns `Page<TaskSummary>` or a typed error. `CursorMismatch` maps once to `400 invalid_cursor` and `CursorExpired` to `410 cursor_expired`. Create errors at the decision point. Keep diagnostic text internal. A wording change cannot change the status. Confine legacy classification to the v1 adapter during migration.

Avoid waiting on file work, response encoding or a slow reader under the app lock. Capture inputs, do expensive work outside the guard, revalidate and publish. Test the same requests on both carriers, including wrong scopes, stale targets, errors, retries and lost replies.

## 9. Shipping in useful steps

Each step ships behind an advertised capability. The 11 families are the 11 headings in section 10. Estimates include focused tests and review. They measure relative engineering work. Agents may work concurrently. The total assumes the remaining families and removal batches shown below.

| Step | Deliverable and release check | Engineer-days | Risk |
|---:|---|---:|---|
| 1 | Same filtered task GET on HTTPS and RTC, including typed errors. Verify identical pages and permission checks. | 3–5 | Medium |
| 2 | Task detail, older history, anchors and validators. Check long tasks, older Voice asks and secret permissions. | 4–7 | Medium |
| 3 | General WebSocket, subscriptions, v2 conversation reads and reconnect. Add the same RTC events and keep SSE fallback. Test small updates without a read, cursor gaps, oversized and merged events, sleep and failed upgrades. | 4–7 | High |
| 4 | Operation lookup and durable workspace creation using existing receipts. Test restart, changed database, lost 202 and partial work. | 6–10 | High |
| 5 | Thread writes, then task writes. Verify identical retries on a different connection, stale threads and conflicting edits. | 8–16 | High |
| 6 | Protected file reads, signed uploads and image links. Test event replacement, new sessions, interrupted commits and range reads. | 11–19 | High |
| 7a | Finish four partial families — tasks and inbox, conversations and runs, workspaces, sessions and recovery. Each takes 3–6. | 12–24 | Medium–high |
| 7b | Four untouched families — reviews, environments and projects, Git, secrets and hooks. Each takes 6–12. Check approvals, sources, partial effects and authority. | 24–48 | High |
| 7c | Device and speech families at 4–8 each. Check installer and session lifetimes. | 8–16 | Medium–high |
| 8 | Retire old application adapters in five reviewable batches at 1–3 each, after the support gate. | 5–15 | Medium |
| | **Total** | **85–167** | |

**Why step 3 can come early.** The bridge already publishes changes and indexes messages by update order. Step 3 builds on small pushes. Until writes migrate in step 5, the app can send through v1 and receive the agent’s reply directly in a v2 event. Verify zero follow-up requests for a matching open-task comment and agent status update, including on a slow phone link.

**Mixed versions.** Keep discovery, session negotiation and v1 shapes intact. Old apps use v1. New apps on older bridges use existing capabilities, including paged `tasks.secretDetail` when allowed. Never send paging selectors to v1 HTTPS task GET. With two new peers enable only mutually advertised features. Roll back by stopping new admissions while keeping status and recovery available. Never retry a pending write through another API version.

**Retirement.** Start the support clock only after complete coverage of supported v1 behavior on both transports. Announce replacements. Require both 90 days and two stable app releases, no supported callers or unresolved writes, and a reviewed rollback path. If uncertain, retain the adapter. Keep session bootstrap, terminal, voice and fallback SSE independent.

### Evidence behind the choices

At `2461cb14dda9`, `bridge/src/http/routes/mod.rs:122–126` rejects nonempty query strings. The SPA already pages authorized opens (`spa/src/core/taskTimelinePages.js:33–64`). Creation results use a 30-day retention policy and compact markers (`bridge/src/store/mutations/retention.rs:8,113–160`). Signed resume already proves possession on a new session (`bridge/src/app/fs/uploads/resume.rs:27–70`). V1 also checks event liveness. V2 deliberately removes that dependency from uploads. Workspace removal outcomes differ in `bridge/src/app/workspaces/deletion.rs:83–94`.

The architecture evaluation found one shared execution core. Controlled probes showed small updates waiting behind bulk pages and concurrent calls waiting for shared work. Preserve that core and keep large bodies separate. Measure follow-up requests, bytes and time to screen before and after. Tune queue limits, chunk sizes and scheduling during implementation.

## 10. Migration map · all 228 HTTP operations

Each line number identifies the old route in `bridge/src/http/routes/resources.tsv` at `2461cb14dda9`. Prefix targets with `/v2`. Shared targets use one handler. **Job** means 202 for long work. Where the input selects local work or provisioning, the table identifies which variant is a job. Local actions return 200 with the result. **Read** marks private POST queries. Preserve scope, source, review and visibility checks. Optional voice is included. One existing refusal remains retired.

### Tasks and inbox

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 143 | `tasks.list` | `GET /projects/{project}/tasks` | Summary page. Filter and sort before paging. |
| 144 | `tasks.lookup` | `GET /projects/{project}/tasks` | Single match by unique number filter. Empty page means absent. |
| 136 | `tasks.counts` | `GET /projects/{project}/task-counts` | Counts by status with optional agent filter. |
| 134 | `tasks.columns` | `GET /projects/{project}/task-columns` | Board order and column definitions. |
| 140 | `tasks.filterChoices` | `GET /projects/{project}/task-facets` | Page values for one dimension. |
| 137 | `tasks.create` | `POST /projects/{project}/tasks` | Create with parent, placement, dependencies and authorized attachments. |
| 139 | `tasks.file` | `POST /projects/{project}/tasks` | Filing uses the minimal title/body representation. Preserve receipt-only lookup by operation ID and incarnation. |
| 141 | `tasks.get` | `GET /tasks/{task}` | Current record. `GET /tasks/{task}/timeline` for bounded history, optionally including the record. |
| 142 | `tasks.secretDetail` | `GET /tasks/{task}/timeline` | Include task and authorized secret references explicitly. Never return secret values. |
| 165 | `tasks.update` | `PATCH /tasks/{task}` | Edit fields, placement and status except transitions into or out of Closed. |
| 133 | `tasks.close` | `POST /tasks/{task}/actions/close` | Only route into Closed. Record reason and settle any eligible review. |
| 146 | `tasks.reopen` | `POST /tasks/{task}/actions/reopen` | Only route out of Closed. Validate the new active state. |
| 130 | `tasks.assign` | `PUT /tasks/{task}/assignee` | 200 with the assignment and dispatch result, including deferred identity or retry details. |
| 135 | `tasks.comment` | `POST /tasks/{task}/comments` | Append comment or reply with refs, review anchors and optional opinion. GET this collection for comments alone. |
| 138 | `tasks.dismiss_ask` | `PUT /tasks/{task}/comments/{comment}/dismissal` | Acknowledge that ask. |
| 145 | `tasks.read_through` | `PUT /tasks/{task}/read-cursor` | Advance through an event without regression. |
| 166 | `tasks.waiting_on.add` | `PUT /tasks/{task}/dependencies/{prerequisite}` | Set the required condition on one edge. Validate cycles. |
| 168 | `tasks.waiting_on.remove` | `DELETE /tasks/{task}/dependencies/{prerequisite}` | Remove just that edge. |
| 167 | `tasks.waiting_on.blocks` | `GET /tasks/{task}/dependents` | Reverse edges, including conditions. |
| 160 | `tasks.set_inbox_pin` | `PUT /tasks/{task}/pin` | Set pinned boolean. |
| 161 | `tasks.set_level` | `PUT /tasks/{task}/notification-level` | Replace attention level. |
| 162 | `tasks.snooze` | `PUT /tasks/{task}/snooze` | Set expiry. |
| 163 | `tasks.unsnooze` | `DELETE /tasks/{task}/snooze` | Clear expiry. |
| 169 | `tasks.watch` | `PUT /tasks/{task}/watch` | Establish personal watch. |
| 164 | `tasks.unwatch` | `DELETE /tasks/{task}/watch` | Remove personal watch. |
| 11 | `alerts.list` | `GET /alerts` | Filter by project, agent, task and state. |
| 9 | `alerts.answer` | `PUT /alerts/{alert}/answer` | Commit one answer and its delivery intent. |
| 10 | `alerts.clear` | `PUT /alerts/{alert}/dismissal` | Dismiss without answering. |
| 12 | `alerts.snooze` | `PUT /alerts/{alert}/snooze` | Set expiry. |
| 13 | `alerts.unsnooze` | `DELETE /alerts/{alert}/snooze` | Clear expiry. |
| 15 | `board.list` | `GET /board` | Current board projection. Page its rows. |
| 14 | `archived.list` | `GET /archives` | Retained archive entries. |
| 43 | `entity.dismiss` | `PUT /inbox/rows/{row}/dismissal` | Mark through current lines or checkout head. Board supplies row ID even without an entity. |
| 44 | `entity.mute` | `PUT /inbox/rows/{row}/mute` | Replace muted boolean for eligible entity. |
| 45 | `entity.seen` | `PUT /inbox/rows/{row}/read-cursor` | Entry or agent window, bound to generation. Preserve unseen gaps. |

### Reviews and retained plans

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 153 | `tasks.review.open` | `POST /workspaces/{workspace}/reviews` | **Job.** Fix membership and publish a PR. Result links its review task. |
| 151 | `tasks.review.get` | `GET /tasks/{task}/review` | Current review, version and immutable snapshot links. Absent returns 404. |
| 150 | `tasks.review.diff` | `GET /tasks/{task}/review/snapshots/{snapshot}/directories/{directory}/changes` | Select comparison and page. Siblings /tree and /blobs/{blob} use the same snapshot. Mark live directories separately. |
| 159 | `tasks.review.update` | `PATCH /tasks/{task}/review` | Change authorized bases and recapture. Keep branch bindings fixed. |
| 154 | `tasks.review.push` | `POST /tasks/{task}/review/actions/push` | **Job.** Publish selected heads with explicit leases. |
| 152 | `tasks.review.merge` | `POST /tasks/{task}/review/actions/merge` | **Job.** Require current approval, snapshot and expected base heads. Record per-source outcomes. |
| 148 | `tasks.review.close` | `POST /tasks/{task}/review/actions/close` | End PR without integrating. Retain workspace and receivers. |
| 156 | `tasks.review.reopen` | `POST /tasks/{task}/review/actions/reopen` | Recheck retained workspace and receivers before reopening. |
| 155 | `tasks.review.refresh` | `POST /tasks/{task}/review/actions/refresh` | Reconcile received refs and health, including terminal reviews. |
| 157 | `tasks.review.retryDelivery` | `POST /tasks/{task}/review/deliveries/{comment}/actions/retry` | Retry failed handoff for the saved comment only. |
| 158 | `tasks.review.snapshot` | `POST /tasks/{task}/review/actions/refresh` | Compatibility only for a bound PR and unchanged bases. Refuse legacy capture. |
| 149 | `tasks.review.complete` | `POST /tasks/{task}/review/actions/complete` | Retained snapshot review only. Record versioned completion and description. |
| 147 | `tasks.review.act` | Retired | Already refuses. Preserve v1 refusal. PR integration uses merge, with no automatic translation. |
| 126 | `task.get` | `GET /plans/{plan}` | Legacy planning record with optional bounded conversation. |
| 125 | `task.doc` | `GET /plans/{plan}/document` | Read retained plan text. |
| 129 | `task.stages` | `GET /plans/{plan}/stages` | Ordered stages. |
| 128 | `task.stage_doc` | `GET /plans/{plan}/stages/{stage}/document` | Read retained stage text. |
| 127 | `task.stage_diff` | `GET /plans/{plan}/stages/{stage}/diff` | Read saved stage patch. |

### Conversations, agents, captures and runs

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 5 | `agent.list` | `GET /entities/{entity}/agents` | Include optional project workers and surfaces. Supply links to each current thread. |
| 3 | `agent.add` | `POST /entities/{entity}/agents` | Add a roster member with role, level, selection and creation identity. |
| 4 | `agent.choose` | `PUT /entities/{entity}/agents/{agent}/model` | Replace model choice against choice revision. |
| 6 | `agent.remove` | `DELETE /entities/{entity}/agents/{agent}` | Unlink the expected generation only. |
| 7 | `agent.start` | `POST /entities/{entity}/agents/{agent}/actions/start` | Start a harness, honoring unread work and generation checks. |
| 8 | `agent.interrupt` | `POST /entities/{entity}/agents/{agent}/actions/interrupt` | Signal the checked conversation, generation and execution. |
| 32 | `conversation.complete` | `POST /threads/{thread}/actions/complete` | End this chat and record its boundary. |
| 33 | `conversation.reset` | `POST /threads/{thread}/actions/reset` | Replace generation and return successor link. Fence old writers. |
| 34 | `conversation.settings` | `PATCH /threads/{thread}/settings` | Edit context limit. |
| 35 | `conversation.set_inbox_pin` | `PUT /threads/{thread}/pin` | Set pinned boolean. |
| 36 | `conversation.set_level` | `PUT /threads/{thread}/notification-level` | Replace attention level. |
| 37 | `conversation.snooze` | `PUT /threads/{thread}/snooze` | Set expiry. |
| 38 | `conversation.unsnooze` | `DELETE /threads/{thread}/snooze` | Clear expiry. |
| 40 | `conversation.watch` | `PUT /threads/{thread}/watch` | Start personal watch. |
| 39 | `conversation.unwatch` | `DELETE /threads/{thread}/watch` | End personal watch. |
| 177 | `thread.page` | `GET /threads/{thread}/messages` | Use `after` for position and `changed_since` for new and updated messages. Preserve optional activity and dismissals. |
| 171 | `thread.activity` | `GET /threads/{thread}/activity` | Page an activity range. |
| 172 | `thread.user_messages` | `GET /threads/{thread}/messages` | Filter author=user after a message position. |
| 179 | `thread.revision` | `GET /threads/{thread}/revisions/{revision}` | Read retained revision. |
| 178 | `thread.post` | `POST /threads/{thread}/messages` | Append a turn, including ordered multipart input, reply, choice, authorized attachments and delivery intent. |
| 176 | `thread.operation` | `GET /operations/{operation}` | Recover message receipt and delivery state, scoped to original address. |
| 175 | `thread.dismiss_failed` | `PUT /threads/{thread}/messages/{sequence}/dismissal` | Hide this failure in this generation. |
| 26 | `capture.create` | `POST /captures` | Create from text. |
| 27 | `capture.get` | `GET /captures/{capture}` | Current route and questions. |
| 24 | `capture.answer` | `POST /captures/{capture}/answers` | Append chosen option or text. |
| 25 | `capture.cancel` | `DELETE /captures/{capture}` | Cancel pending capture. |
| 28 | `capture.reroute` | `POST /captures/{capture}/actions/reroute` | Omit project to ask the router to choose again. Otherwise specify project and task or branch. |
| 16 | `branch.dispatch` | `POST /projects/{project}/actions/dispatch` | Join a run with an instruction. Provisioning a new checkout is a job. |
| 17 | `branch.finish` | `POST /projects/{project}/actions/finish-branch` | Check branch action and unlink policy. |
| 108 | `run.adopt` | `POST /projects/{project}/runs` | Adopt a named checkout or primary as a run. |
| 107 | `run.abandon` | `POST /runs/{run}/actions/abandon` | Stop work and apply checkout cleanup policy. |
| 111 | `run.message` | `POST /runs/{run}/messages` | Deliver to primary agent with legacy resume and viewing context. |
| 112 | `run.request_changes` | `POST /runs/{run}/change-requests` | Save review messages, comments and anchors together. |
| 110 | `run.git_action` | `POST /runs/{run}/actions/publish` | Local commit returns 200. Push and merge variants are jobs. Cleanup applies only after merge. |
| 109 | `run.diff` | `GET /runs/{run}/diff` | Read summary or paged patch with validator. |
| 218 | `worktree.diff` | `GET /projects/{project}/worktrees/{worktree}/diff` | Compare external worktree and its recorded base. |

### Environments and projects

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 46 | `environment.list` | `GET /environments` | Configured environments and links. |
| 221 | `environment.create` | `POST /environments` | **Job.** Prepare sources and optional first project. |
| 224 | `environment.rename` | `PATCH /environments/{environment}` | Change name. |
| 230 | `environment.delete` | `DELETE /environments/{environment}` | Check ownership and linked projects before removal. |
| 222 | `environment.discard_unused` | `POST /environments/{environment}/actions/discard-unused` | Verify creator receipt and continued non-use before cleanup. |
| 225 | `environment.add_source` | `POST /environments/{environment}/sources` | Register local source. Remote provisioning is a job. |
| 227 | `environment.update_source` | `PATCH /environments/{environment}/sources/{source}` | Edit binding and sync base. |
| 226 | `environment.remove_source` | `DELETE /environments/{environment}/sources/{source}` | Remove checked binding. |
| 228 | `environment.sync_source` | `POST /environments/{environment}/sources/{source}/actions/sync` | **Job.** Synchronize from captured source location. |
| 229 | `environment.set_isolation` | `PUT /environments/{environment}/isolation` | Replace isolation policy. |
| 47 | `environment.create_project` | `POST /environments/{environment}/projects` | **Job.** Provision with optional workspace, added sources and agent. |
| 95 | `project.list` | `GET /projects` | Projects accessible on this device. |
| 85 | `project.create` | `POST /projects` | Register sources. Provisioning a new project from a remote is a job. |
| 223 | `project.rename` | `PATCH /projects/{project}` | Change name. |
| 88 | `project.archive` | `POST /projects/{project}/actions/archive` | Stop eligible work and retain archive. |
| 89 | `project.restore` | `POST /projects/{project}/actions/restore` | Restore retained project and revalidate paths. |
| 87 | `project.delete_preview` | `GET /projects/{project}/deletion-preview` | Return consequences and confirmation for the selected task disposition. |
| 86 | `project.delete` | `DELETE /projects/{project}` | **Job.** Recheck preview confirmation and task disposition before removing local work. |
| 90 | `project.discard_unused` | `POST /projects/{project}/actions/discard-unused` | Verify creator receipt and absence of later use. |
| 84 | `project.add_source` | `POST /projects/{project}/sources` | Attach an existing source. Remote provisioning is a job. |
| 104 | `project.update_source` | `PATCH /projects/{project}/sources/{source}` | Edit name, binding, base and sync policy. |
| 98 | `project.remove_source` | `DELETE /projects/{project}/sources/{source}` | Detach checked source. |
| 103 | `project.sync_source` | `POST /projects/{project}/sources/{source}/actions/sync` | **Job.** Recheck captured location before sync. |
| 99 | `project.set_compaction` | `PUT /projects/{project}/compaction` | Replace context thresholds. |
| 100 | `project.set_isolation` | `PUT /projects/{project}/isolation` | Replace isolation policy. |
| 101 | `project.set_task_stall_thresholds` | `PUT /projects/{project}/stall-thresholds` | Set work and review timeouts. |
| 102 | `project.set_remote` | `PUT /projects/{project}/remote` | Set the remote using the checked Git policy. |
| 92 | `project.ensure_conversation` | `PUT /projects/{project}/conversation` | Ensure primary conversation. Apply choice only on creation. |
| 93 | `project.init_git` | `POST /projects/{project}/actions/init-git` | Initialize repository in selected project. |
| 91 | `project.disk` | `GET /projects/{project}/disk` | Latest measurement and age. |
| 96 | `project.measure_disk` | `POST /projects/{project}/disk-measurements` | **Job.** Walk storage and publish a fresh sample. |
| 81 | `project.activity` | `GET /projects/{project}/activity` | Time buckets for bounded from/to. |
| 82 | `project.activity_commits` | `GET /projects/{project}/activity/commits` | Page commits within one bounded time range and revision. |
| 94 | `project.library` | `GET /projects/{project}/library` | Indexed pages and versioned asset links. |
| 97 | `project.page` | `GET /projects/{project}/pages/{page}` | Structured page with linked resources. |
| 83 | `project.asset_read` | `GET /assets/{asset}` | Pinned library version via protected bytes. |

### Workspaces

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 207 | `workspace.list` | `GET /workspaces` | Optional project filter. |
| 200 | `workspace.create` | `POST /projects/{project}/workspaces` | **Job.** Provision named workspace and its initial directories. |
| 204 | `workspace.get` | `GET /workspaces/{workspace}` | State, directory IDs and optional bounded chat window. |
| 211 | `workspace.rename` | `PATCH /workspaces/{workspace}` | Change name. |
| 199 | `workspace.add_directory` | `POST /workspaces/{workspace}/directories` | Attach a local directory. Provisioning a checkout is a job. |
| 210 | `workspace.remove_directory` | `DELETE /workspaces/{workspace}/directories/{directory}` | Reject protected directories. Checkout removal with filesystem cleanup is a job. |
| 202 | `workspace.ensure_conversation` | `PUT /workspaces/{workspace}/conversation` | Ensure primary chat with initial choice and level. |
| 205 | `workspace.git_init_options` | `GET /workspaces/{workspace}/sources/{source}/git-options` | List permitted targets. |
| 206 | `workspace.init_git` | `POST /workspaces/{workspace}/sources/{source}/actions/init-git` | Initialize selected target. |
| 208 | `workspace.measure_sizes` | `POST /workspace-measurements` | **Job.** Measure explicit set or project. |
| 214 | `workspace.set_auto_suspend` | `PUT /workspaces/{workspace}/auto-suspend` | Set idle policy. |
| 215 | `workspace.set_compaction` | `PUT /workspaces/{workspace}/compaction` | Set context thresholds. |
| 216 | `workspace.set_locked` | `PUT /workspaces/{workspace}/lock` | Set protection flag. |
| 217 | `workspace.suspend` | `POST /workspaces/{workspace}/actions/suspend` | **Job.** Preserve recoverable state. `GET /workspaces/{workspace}/suspension-preview` for estimates. |
| 212 | `workspace.resume` | `POST /workspaces/{workspace}/actions/resume` | **Job.** Restore usable checkout and agents. |
| 213 | `workspace.retry` | `POST /workspaces/{workspace}/actions/retry` | **Job.** Retry failed preparation against current attempt. |
| 203 | `workspace.finish` | `POST /workspaces/{workspace}/actions/finish` | **Job.** Check eligibility, save completion history and remove files. |
| 209 | `workspace.reclaim` | `POST /workspaces/{workspace}/actions/reclaim` | **Job.** Verify holds and Git safety, reclaim files and branches, record task outcomes. |
| 201 | `workspace.delete` | `DELETE /workspaces/{workspace}` | **Job.** Stop sessions and remove files without recording completion. |

### Files, uploads and protected bytes

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 50 | `fs.list` | `GET /directories/{directory}/entries` | Device folder picker. Start at authorized roots, follow returned IDs. |
| 51 | `fs.mkdir` | `POST /directories/{directory}/children` | Create a picker directory under an authorized parent. |
| 53 | `fs.tree` | `GET /checkouts/{checkout}/entries` | Page tree under optional parent ID. |
| 48 | `fs.createDirectory` | `POST /checkouts/{checkout}/entries` | Create kind=directory with parent and name. |
| 49 | `fs.createFile` | `POST /checkouts/{checkout}/entries` | Create kind=file, initially empty. |
| 52 | `fs.read` | `GET /checkouts/{checkout}/files/{file}/content` | Protected bytes and revision. File metadata links here. |
| 58 | `fs.write` | `PUT /checkouts/{checkout}/files/{file}/content` | Replace bytes conditionally. Use staged upload for large writes. |
| 55 | `fs.uploadBegin` | `POST /uploads` | Reserve with signed proof or resume from the confirmed offset on a fresh session. |
| 56 | `fs.uploadChunk` | `PUT /uploads/{upload}/chunks/{offset}` | Send raw bytes at the confirmed offset. |
| 57 | `fs.uploadFinish` | `POST /uploads/{upload}/actions/commit` | Check length, destination and overwrite version. Publish a complete file or register an attachment. |
| 54 | `fs.uploadAbort` | `DELETE /uploads/{upload}` | Drop uncommitted staging only. |
| 131 | `tasks.attach` | `POST /uploads` | Stage against the project with signed resume. Bind on task or comment save. |
| 132 | `tasks.attachment` | `GET /assets/{asset}` | Protected bytes after binding to task or comment. |
| 173 | `thread.attach` | `POST /uploads` | Stage against a thread generation using signed resume. |
| 174 | `thread.attachment` | `GET /assets/{asset}` | Protected bytes registered to this thread generation. |

### Git inside a checkout

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 74 | `git.status` | `GET /checkouts/{checkout}/git/status` | Validator covers working state. |
| 69 | `git.refs` | `GET /checkouts/{checkout}/git/refs` | Branch and tag choices. |
| 65 | `git.log` | `GET /checkouts/{checkout}/git/commits` | Cursor over history with optional since commit. Reset if unreachable. |
| 70 | `git.show` | `GET /checkouts/{checkout}/git/commits/{oid}` | Commit and bounded patch. `POST /checkouts/{checkout}/git/commits/{oid}/patch-query` for private path lists. |
| 62 | `git.diff` | `POST /checkouts/{checkout}/git/diff-query` | **Read.** Ordered, private path list and byte window. Keep paths out of URLs. |
| 59 | `git.changeset_diff` | `POST /checkouts/{checkout}/git/changeset-query` | **Read.** Multiple private path selectors and conditional patch window. |
| 75 | `git.unpushed` | `GET /checkouts/{checkout}/git/unpushed` | Summary or bounded patch against upstream. |
| 61 | `git.commit` | `POST /checkouts/{checkout}/git/actions/commit` | 200 with the commit result for the checked index. |
| 71 | `git.stage` | `POST /checkouts/{checkout}/git/actions/stage` | Update index from selected paths at checked worktree state. |
| 63 | `git.discard` | `POST /checkouts/{checkout}/git/actions/discard` | Restore explicit paths after destructive checks. |
| 60 | `git.checkout_ref` | `POST /checkouts/{checkout}/git/actions/checkout` | Switch to validated full ref. |
| 64 | `git.fetch` | `POST /checkouts/{checkout}/git/actions/fetch` | **Job.** Update remote refs. |
| 67 | `git.pull` | `POST /checkouts/{checkout}/git/actions/pull` | **Job.** Apply specified integration mode. |
| 68 | `git.push` | `POST /checkouts/{checkout}/git/actions/push` | **Job.** Publish under ref and force policy. |
| 66 | `git.merge_abort` | `POST /checkouts/{checkout}/git/actions/abort-merge` | End the checked in-progress merge. |
| 72 | `git.stash` | `POST /checkouts/{checkout}/git/actions/stash` | 200 with the resulting working state. |
| 73 | `git.stash_pop` | `POST /checkouts/{checkout}/git/actions/pop-stash` | Check expected top, apply and drop only on success. |

### Sessions, notifications and recovery

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 80 | `ping` | `GET /health` | Authenticated liveness. |
| 119 | `session.hello` | `PUT /session/client` | Register declared client and initial push interests on current binding. Return greeting. |
| 180 | `user.present` | `POST /session/arrivals` | Record user arrival and return user session. |
| 29 | `changes.subscribe` | `PUT /subscriptions/{subscription}` | Install a fresh watch ID. GET reads it. Change interests with a new ID. |
| 30 | `changes.unsubscribe` | `DELETE /subscriptions/{subscription}` | Remove this binding’s watch. |
| 220 | `writes.subscribe` | `PUT /subscriptions/{subscription}` | Watch specific operation IDs under a fresh watch ID. |
| 219 | `writes.status` | `GET /operations/{operation}` | Single outcome. `GET /operations` with repeated id and cursor for a bounded set. |
| 123 | `sync.head` | `GET /sync/{scope}/head` | Current high-water mark, incarnation and retention floor. |
| 124 | `sync.snapshot` | `GET /sync/{scope}/snapshot` | Page a finite authorized snapshot. |
| 122 | `sync.changes` | `GET /sync/{scope}/changes` | Changes from a durable cursor through fixed head. |
| 170 | `term.list` | `GET /terminals` | Roster with existing selectors. Interactive controls stay on the terminal stream. |
| 105 | `push.registerKey` | `PUT /push-keys/{subscription}` | Set current public key. |
| 106 | `push.revokeKey` | `DELETE /push-keys/{subscription}` | Revoke registration. |
| 31 | `connections.setup` | `POST /connection-exchanges` | Create a challenge. `PUT /connection-exchanges/{exchange}/submission` for sealed input and `GET /connection-exchanges/{exchange}` for pending or sealed answer. Keep nonce private. |

### Secrets, hooks and integrations

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 114 | `secrets.create` | `POST /secrets` | Create sealed grant with scope, lifetime and request identity. |
| 117 | `secrets.list` | `POST /secrets/metadata-query` | **Read.** Sensitive stage bindings and lists of secret and request IDs stay out of URLs. |
| 116 | `secrets.inventory` | `POST /secrets/inventory-query` | **Read.** Privileged inventory with private management scope and selectors. |
| 113 | `secrets.audit` | `POST /secrets/audit-query` | **Read.** Private stage, audience and secret lookup selectors belong in the body. |
| 115 | `secrets.edit` | `PATCH /secrets/{secret}` | Apply a checked revision, expiry, destination and optional sealed replacement. Retrieve scoped receipt by operation ID. |
| 118 | `secrets.revoke` | `POST /secrets/{secret}/actions/revoke` | End grants with explicit scoped proof and retained audit. |
| 197 | `webhooks.list` | `GET /webhooks` | Project filter and cursor. |
| 195 | `webhooks.calls` | `GET /webhooks/{hook}/calls` | Page delivery history. |
| 196 | `webhooks.delete` | `DELETE /webhooks/{hook}` | Require the expected pending count as a query parameter. |
| 198 | `webhooks.rotate` | `POST /webhooks/{hook}/actions/rotate` | Apply specified credential rotation policy. |
| 76 | `github.repos` | `GET /github/repositories` | Available remote repositories. |

### Device, settings and updates

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 120 | `settings.get` | `GET /settings` | Device settings with version. |
| 121 | `settings.set` | `PATCH /settings` | Apply selected fields and explicit resets. |
| 41 | `device.metrics` | `GET /device/metrics` | Current sample. |
| 42 | `device.metrics_history` | `GET /device/metrics/history` | Time range filter. |
| 23 | `bridge.stats` | `GET /bridge/diagnostics` | Authorized counters. |
| 22 | `bridge.update_status` | `GET /bridge/update` | Check and installation state. |
| 18 | `bridge.check_update` | `POST /bridge/update/actions/check` | Ask upstream and refresh release state. |
| 19 | `bridge.install_update` | `POST /bridge/update/actions/install` | **Job.** Confirm replacement and restart timing. |
| 20 | `bridge.install_rift` | `POST /bridge/rift/actions/install` | Check an existing copy. Installing a pinned version is a job. |
| 21 | `bridge.rift_install_status` | `GET /bridge/rift` | Installation state. |
| 77 | `harnesses.list` | `GET /harnesses` | Detected harnesses. |
| 78 | `harnesses.refresh` | `POST /harnesses/actions/refresh` | Return the refresh receipt directly. |
| 79 | `models.list` | `GET /models` | Optional dynamic catalogue with completeness flags. |

### Speech

| Line | Current | Target | Effect or constraint |
|---:|---|---|---|
| 182 | `transcription.configure` | `PATCH /transcription/settings` | Change engine preferences. |
| 191 | `transcription.settings` | `GET /transcription/settings` | Current preferences. |
| 184 | `transcription.engine_install` | `POST /transcription/engine/actions/install` | **Job.** Install selected engine release. |
| 183 | `transcription.engine_cancel` | `POST /transcription/engine/actions/cancel` | Stop the active installation. |
| 185 | `transcription.engine_remove` | `DELETE /transcription/engine` | Remove installed engine. |
| 186 | `transcription.engine_status` | `GET /transcription/engine` | Engine and installation state. |
| 192 | `transcription.start` | `POST /transcriptions` | Create a recording job with bounded audio. Lifetime limited to the service. |
| 193 | `transcription.status` | `GET /transcriptions/{job}` | Poll volatile recording result. |
| 181 | `transcription.cancel` | `DELETE /transcriptions/{job}` | Cancel and forget. |
| 189 | `transcription.live_start` | `POST /dictations` | Create private session bound to this Opening. |
| 187 | `transcription.live_append` | `PUT /dictations/{dictation}/chunks/{sequence}` | Ordered PCM chunk with optional finish. |
| 188 | `transcription.live_cancel` | `DELETE /dictations/{dictation}` | Cancel live session. |
| 190 | `transcription.live_status` | `POST /dictations/{dictation}/actions/collect` | Requires write authority because it consumes the final result. |
| 194 | `voice.services.list` | `GET /voice/services` | Authorized discovery. `POST /voice/services/actions/check` for an active probe. |
