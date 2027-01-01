# HTTP runtime dependency review

The HTTP adapter is part of the bridge daemon.
[The production manifest](../../Cargo.toml) and [lockfile](../../Cargo.lock)
pin the graph below. The standalone runtime harness exercises the same
listener and endpoint-state code in isolation.

| Package | Exact version / features | Reason and existing graph |
| --- | --- | --- |
| axum | 0.8.9; no defaults; http1, json, tokio | Maintained routing/body/SSE components. HTTP/2 is deliberately absent on the native listener. MIT; Rust 1.80 minimum. |
| hyper | 1.10.1; server, http1 | Already locked via reqwest; server configuration supplies header deadline/byte bounds. |
| hyper-util | 0.1.20; server, http1, tokio, service | Already locked; adapts the Router to native TLS sockets with Tokio timers. |
| tower-http | 0.6.11; no defaults; cors, limit | Already locked; explicit CORS allowlists. Streaming byte validation remains in the adapter, including chunked bodies. |
| tokio-rustls | 0.26.4; no defaults; aws-lc-rs, tls12 | Use the existing process provider and certificate validation. |
| bytes | 1.12.1 | Bytes::from_owner retains exact delivery and reservation guards through downstream buffering. |
| percent-encoding | 2.3.2 | Already locked; requested by resource-route owner for path segment decoding. |
| jsonwebtoken | 10.3.0; no defaults; aws_lc_rs | Standard compact EdDSA JWS, with proof validation covered by the account HTTP checklist. |
| aws-lc-rs | 1.17.0 | Existing provider version, also used directly to import the paired Ed25519 seed. See feature expansion below. |
| rustix | 1.1.4; fs | Direct dependency for nonblocking OS endpoint-state transaction locks. |
| rustls-native-certs | 0.8.4 | Already locked via reqwest's platform verifier. Imports platform trust anchors for offline personal HTTPS validation. |
| rustls-webpki | 0.103.13; no added features | Already locked via rustls. Verifies the presented chain for server authentication and matches the DNS or IP SAN using the configured provider. |
| x509-parser | 0.18.1; no added features | Already locked via rcgen. Reads certificate deadlines and KeyUsage for the verified path. |

Tokio stays at 1.52.3, rustls at 0.23.41, reqwest at 0.13.4 and
rustls-pki-types at 1.14.1. The standalone harness pins the same Tokio/provider
versions and preserves the baseline transitive lock instead of resolving every
existing dependency to a newer release. The only new runtime framework packages
relative to that source lock are axum 0.8.9, axum-core 0.5.6, matchit 0.8.4,
mime 0.3.17 and serde_path_to_error 0.1.20.

Reusing a provider version does not imply an unchanged feature graph:
jsonwebtoken's aws-lc dependency enables defaults (ring-io/ring-sig-verify),
adding untrusted 0.7.1 alongside the source's untrusted 0.9.0. The authorization
owner has included this expansion in its independent dependency review. There
is no second rustls crypto provider added by this runtime.

PEM parsing uses the existing rustls::pki_types::pem::PemObject API, with bounded
regular-file reads, owner-only key validation and certificate/key consistency
checking. ACME symlinks resolve to the opened file whose permissions are checked.
Personal HTTPS verification uses platform roots and any explicitly configured
private CA bundle. The private CA bundle follows the same 64 KiB limit as the
chain and key. The deadline is the earliest expiry of the leaf and the
intermediates WebPKI verified. Clients using a private CA must have their own
trust configured.
No rustls-pemfile dependency is proposed: its
[RustSec unmaintained advisory](https://rustsec.org/advisories/RUSTSEC-2025-0134.html)
and [maintainer migration guide](https://github.com/rustls/pemfile/releases/tag/v%2F2.2.0)
direct users to the underlying API already present in the source graph.

Relevant maintained interfaces are the
[Axum server interface](https://docs.rs/axum/0.8.9/axum/fn.serve.html),
[tower-http CORS](https://docs.rs/tower-http/0.6.11/tower_http/cors/index.html),
and [PemObject](https://docs.rs/rustls-pki-types/1.14.1/rustls_pki_types/pem/trait.PemObject.html).

Tests establish adapter behavior, not peer receipt or a total-process heap cap.
Application reservations exclude already handed-off TLS/kernel buffers, and
parsed/normalized/base64 copies coexist within the separate large-work limits.
No certificate bypass, reverse-proxy trust profile, public deployment, live
service change or durable sync implementation is part of these dependencies.

Endpoint persistence serializes the whole read/check/write/fsync transaction
with an exclusive, nonblocking OS lock on a permanent sibling `<record>.lock`.
The record is atomically renamed; the lock inode is never renamed or unlinked.
Canonical parent directories make relative and symlinked parent paths share
ownership across processes. Final-component record/lock symlinks and hard links
are rejected explicitly. This assumes a trusted state directory and a filesystem
that supports OS advisory locking; every writer must use this transaction API.
Contention fails with `HTTP endpoint state is busy`, without reading or writing
the record. File close, error unwinding and process exit release ownership.
[The production supervisor](supervisor.rs) runs prepare and acknowledgment
transactions in blocking workers with bounded retries. The filesystem lock
acquisition itself is nonblocking.

Terminal WSS uses the existing Hyper 1.10.1 HTTP/1 server upgrade and
tokio-tungstenite 0.24.0. The codec and handshake helper use the existing
`connect`, `handshake` and `rustls-tls-webpki-roots` feature set. The server
starts the codec on Hyper's upgraded, guarded TLS I/O. The HTTPS listener
terminates inbound TLS, and the server disables compression. The manifest
and lockfile already pin this dependency graph.

The codec requires masked client frames and limits a complete inbound message
to 128 KiB across its fragments. Tungstenite retains its write staging after
flush. Its 512 KiB buffered-wire limit leaves headroom within the 1 MiB
codec reservation for retained allocation growth. The terminal sender must
fragment larger envelopes into a single binary message and retain the
application reservation through the final flush.
