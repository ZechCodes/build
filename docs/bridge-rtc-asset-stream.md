# WebRTC asset streams

An authenticated `session.hello` on the peer's `app` channel may offer
`asset_datachannel: {"version":1,"binding":"<32 lowercase hex digits>","payload_protocols":["dtls-binary-v1"]}`.
The offer names that peer's ordered, reliable, negotiated `assets` DataChannel
(id 3). A client that supports version 1 sends a sealed `bind` control on it
and waits up to five seconds for `bound`. Only the acknowledged channel
exposes the asset opener. A peer without this feature can use the existing
paged file and attachment methods. The asset channel carries over the
current direct or TURN connection and never participates in rendezvous.

Repeated greetings on the same live app carrier preserve the offer and its
streams. Replacing the Opening or app carrier retires its asset binding.
The asset channel cannot keep an Opening alive. The bridge resolves the
verified app carrier and read scope when binding and checks them before
dispatching file work and polling a native send. Closing the asset channel
ends its streams independently of the app and terminal carriers.

## Encryption

DTLS encrypts this channel between the app and the bridge, including through
TURN. Records used to be sealed a second time under the session key. They no
longer are when both ends support `dtls-binary-v1` (#2186), so nothing but DTLS
keeps file contents from whoever carries the traffic.

The bind stays sealed. It proves that the app holding this session's key is on
this peer's channel, and no file work happens before it. An app that wants
records under DTLS alone adds `payload_protocol: "dtls-binary-v1"` to its
sealed `bind`, only when the greeting offered it. The sealed `bound` repeats
the name, and every later record in both directions is then the plain record
below. The app sends nothing between `bind` and `bound`.

Without that field, or with an older app or bridge, every record stays sealed.
The bridge refuses a name it does not know, and the app refuses a `bound` that
does not repeat exactly what it asked for. Neither end guesses a record's form
or changes it again: a sealed record on a plain channel, or a plain one on a
sealed channel, closes it. Plain records are still checked for binding,
direction and sequence.

## Records

Every DataChannel message is binary and at most 16 KiB. A plain message is the
record itself. A sealed one is a 24-byte nonce followed by the record's
secretbox ciphertext under the session key, and the limit includes the nonce
and authentication tag. Nonces use the existing transport's random nonce
generator. All integers in the header are unsigned and big endian.

| Bytes | Field |
| --- | --- |
| 0–3 | `BAS1` |
| 4–19 | The binding from the greeting, decoded from hex |
| 20 | Direction, 1 from the app and 2 from the bridge |
| 21 | Kind, 0 for JSON control and 1 for data |
| 22–29 | Sequence within this direction, starting at 1 |
| 30–33 | Stream ID, with 0 reserved for bind and bound |
| 34 onward | Control JSON or data |

Each data body starts with an eight-byte absolute file offset followed by
1–16,000 bytes of file contents. Control bodies are UTF-8 JSON up to 8 KiB.
Bad authentication, direction, sequence, binding or framing retires the
channel. The app allocates strictly increasing nonzero stream IDs. The
bridge tracks the highest opened ID and ignores late credit and cancellation
for retired streams.

| Direction | Control | Fields |
| --- | --- | --- |
| App | `bind` | optional `payload_protocol` |
| Bridge | `bound` | `payload_protocol`, when the bind asked for it |
| App | `open` | `locator`, optional `range: { start, end? }`, optional `etag`, `credit` |
| Bridge | `opened` | `asset: { size, offset, length, etag, mime }` |
| App | `credit` | `count` |
| App | `cancel` | None |
| Bridge | `finished` | None |
| Bridge | `error` | `code`, `retryable` |

Each control has a `type` field. `open` uses the same
[authorized asset locators](bridge-asset-stream.md#request) as HTTPS. A range
end is exclusive and clipped at EOF. The bridge verifies the current input
through the shared reader on every open and every chunk. Further ranges use
the first response's ETag. The client checks contiguous offsets, the exact
declared length and `finished` before closing its stream successfully. This
includes an empty file, which receives `opened` then `finished` without data.
The existing preview and save code selects safe media and handles the bytes.

## Backpressure

Each Opening has two stream slots and the shared asset reader has eight
slots across the bridge. The browser holds up to four further opens for an
available slot, for at most 30 seconds. A stream has at most eight data
credits. A credit covers a frame from the time the bridge starts reading it
until the consumer frees its space. The browser grants the initial credits
with `open` and returns them as its reader pulls bytes.

One bridge writer serves the asset channel. It reserves credit and capacity
before dispatching a chunk read and checks capacity again before handing the
record to SCTP. The association can have at most 64 KiB outstanding
from asset records, with 16 KiB reserved from that cap for asset controls.
It includes the next complete frame in the budget. Data can use up to 48 KiB
while app output is idle and up to 32 KiB while app output is pending. The
writer yields between frames. The app and terminal use their existing
writers and keep their existing order.

The browser serializes up to 12 outbound controls and up to 32 inbound
records, including in-flight crypto work on a sealed channel, and limits native outbound controls
to 32 KiB. Cancellation removes a queued request or tells the bridge to
remove an active reader even with zero data credit. A canceled blocking read
holds its bridge permit until the file operation settles. Streams without
progress expire after 30 seconds. Session replacement, channel loss and
revocation fail unfinished transfers, including output waiting for credit.

## Local functional qualification

Use the `download_bench` executable prepared from the bridge revision under
test with the download-speed benchmark fixture. The smoke runner uses that
executable, the benchmark's synthetic media and issuer, and its own private
repository and Chromium profile. Install the SPA and transport JS packages
with the repository's pinned toolchain first.

Set `RTC_RESULT_DIR` to an existing scratch directory on Projects. Set
`RTC_BENCH_BINARY` to the example executable, `RTC_BENCH_MEDIA` to the
generated media directory, `RTC_BENCH_ISSUER` to the benchmark's `http.py`,
and `RTC_BENCH_PYTHON` to the fixture Python. Use the issuer in the prepared
checkout that contains the current `spa/public/sw.js`. The TURN case also needs
`TURN` and `TURN_LIBS` pointing to the local coturn executable and libraries.

```sh
node scripts/rtc-asset-qualification/run.mjs direct
node scripts/rtc-asset-qualification/run.mjs turn
node scripts/rtc-asset-qualification/run.mjs direct client
node scripts/rtc-asset-qualification/run.mjs turn client
```

For a new browser against an older bridge, point `RTC_BENCH_BINARY` to the
paging control executable and pass `bridge` as the last argument. The
`client` runs use the same browser code without the optional channel. Both
legacy cases save through paged reads. The streamed cases verify the actual
selected path, saved SHA-256, progressive playback and seek, active and
queued cancellation, scope removal, file replacement and disconnection.
The runner emits a JSON record after each successful check. Its board read
and synthetic push assertions verify progress during a stalled transfer.
