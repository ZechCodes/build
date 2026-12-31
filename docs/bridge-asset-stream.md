# HTTPS asset streams

Hosted and personal HTTPS Openings advertise `transport.asset_stream: {"version":1}`
on the session POST and PATCH. Clients can keep using `fs.read`,
`thread.attachment`, and `tasks.attachment` as JSON resources on any bridge.
Library streaming additionally requires `transport.library_asset_stream: {"version":1}`.
Clients without this offer can use `project.asset_read` in pages. The existing
JSON operation manifest and wire version stay compatible.

## Request

Send a GET to the bridge's `/v1/assets` URL with no query or body. Supply the
usual bearer with `bridge:read` and the exact current `X-Build-Session`. Use the
configured application Origin for browser requests. The bridge applies the
usual HTTPS peer or hosted connector source checks to each request.

`X-Build-Asset` contains UTF-8 JSON encoded as unpadded base64url. Use the
existing selectors for the source.

| Kind | Selector |
| --- | --- |
| `file` | Scope-relative `path` and the selection accepted by `fs.read`. An explicit workspace uses `workspace_id` and `source_id`. An original source uses `project_id` and `source_id`, with optional `source_path` to reject a moved source. The older project, run and external-worktree scopes work too. |
| `thread_attachment` | `entity_id` and `path`, with optional `agent_id`, `conversation_id` and `thread_id` from the conversation address. Pass the attachment's exact stored path. The current generation must own a registered upload or the path in a retained message. |
| `task_attachment` | `task_id` and the exact attachment `path` on the task or one of its comments. An upload that has yet to be attached to the task becomes eligible when its task or comment is saved. |
| `project_asset` | Exact `project_id`, `asset_id` and numeric `version` from the project's library. Each full or range request checks that the project is present and the catalog still lists that version. Earlier versions remain readable as long as the catalog retains them. |

A file locator before encoding.

```json
{"kind":"file","workspace_id":"ws-example","source_id":"src-example","path":"out/example.bin"}
```

A later request for part of the same version.

```http
GET /v1/assets HTTP/1.1
Host: bridge.example
Origin: https://app.example
Authorization: Bearer synthetic-grant
X-Build-Session: synthetic-opening
X-Build-Asset: eyJraW5kIjoiZmlsZSIsIndvcmtzcGFjZV9pZCI6IndzLWV4YW1wbGUiLCJzb3VyY2VfaWQiOiJzcmMtZXhhbXBsZSIsInBhdGgiOiJvdXQvZXhhbXBsZS5iaW4ifQ
Range: bytes=10-19
If-Match: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
```

## Response

A full request returns `200` with the whole file, including an empty
file with `Content-Length: 0`. A request for a single range returns `206`
with the bytes and the exact inclusive bounds in `Content-Range`. Supported
forms are `bytes=10-19`, `bytes=10-`, and `bytes=-10`. Endpoints beyond
EOF are clipped. A malformed, multiple or unsatisfiable range returns
`416 range_not_satisfiable` with `Content-Range: bytes */<size>` and a JSON
error body. Successful responses and 416 advertise `Accept-Ranges: bytes`.

```http
HTTP/1.1 206 Partial Content
Content-Length: 10
Content-Range: bytes 10-19/100
Accept-Ranges: bytes
ETag: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
Content-Type: application/octet-stream
Content-Disposition: attachment
X-Content-Type-Options: nosniff
Cache-Control: private, no-store, no-transform
CDN-Cache-Control: no-store
Cloudflare-CDN-Cache-Control: no-store
```

Each successful response has an opaque quoted ETag for its opened file
version. A full request or first range can omit `If-Match`. When combining
ranges, reuse the exact ETag as `If-Match` for each later request. A mismatch
returns `412 asset_changed`. The bridge checks the source or owner binding,
the open file, and its current name before and after each read. A change
detected through the final post-read check ends the body before the affected
bytes are sent. Once the final requested bytes pass that check, a later file
replacement can leave the response complete with the checked version. Reusing
its ETag in `If-Match` against the replacement returns `412 asset_changed`.
Library reads also recheck project presence and catalog changes while the body
is open. The ETag binds the open file to the exact catalog entry.

Request authority remains in force through the final socket flush and can
end output even after the final read. Discard a failed body or one shorter
than its declared length. File versions have the precision of the underlying
filesystem's change timestamps and inode metadata. Clients must restart
from a fresh response after a version change.

Missing credentials or Opening authority return `401`. A bearer without
read scope or a refused browser Origin returns `403`. A missing asset or
wrong attachment owner returns `404`. Invalid request fields return `400`.
Capacity refusals return retryable `429`. JSON refusals use the existing
`error_code` and `retryable` fields.

The browser preflight permits Authorization, X-Build-Session, X-Build-Asset,
Range, and If-Match for configured origins. JavaScript can read ETag,
Accept-Ranges, Content-Range, Content-Length, and Content-Disposition.
Signature-checked passive media gets its media type. HTML, SVG and unknown
content are octet-stream attachments. All responses on the asset route,
including policy failures and preflights, opt out of browser and CDN caches
and MIME sniffing. The asset route does not redirect.

The shared byte reader holds one regular-file descriptor with chunks of at
most 256 KiB and no read-ahead queue. Eight downloads can run on the bridge
and two on each Opening. Attachment ownership lookups leave their SQLite
connection before file I/O. Download concurrency is separate from REST
buffers and Application SSE. The HTTPS listener enforces the existing
stalled-write timeout and checks the exact request authority through
socket flush. Closing the body releases the stream slot once outstanding
file work and socket output have settled.

## Desktop app

The desktop app uses this endpoint through its trusted Electron IPC. It
requires preload `assetStream: 1` and the same Opening offers as the browser.
Without both offers, the existing paged reads serve that asset kind. Main
validates the selector and uses the discovered HTTPS origin, current bearer
and exact Opening. Only the trusted top-level document can open, pull from
or close a read. Main returns passive media or octet-stream metadata and
at most 256 KiB per pull. It disables HTTP caching and redirects and cancels
open readers when their document or account authority retires.

The SPA keeps using the account cache for preview rendering and its service
worker for video ranges. Small saves go through the download manager. For a
large save, main displays the system Save dialog, writes one verified body
to a temporary file beside the selected destination and renames it after a
complete read. For Files downloads without a recorded size, the SPA closes
the first body after reading its headers. Main uses that ETag on the full
GET after the destination is selected. Dismissing the picker starts no save
request. A canceled, incomplete or changed stream discards the temporary
file.
