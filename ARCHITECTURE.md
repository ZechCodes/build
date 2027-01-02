# Architecture

How Build's two main pieces are built: the **bridge** (`bridge/`, a Rust daemon on
the user's machine) and the **SPA** (`spa/`, the web client). This file describes
the code on `main`. The specs in [`planning/v2/`](planning/v2/) record intent and
can lag behind; where they disagree with the code, the code wins. Paths are
relative to the repository root.

## System topology

The diagram shows sign-in and the WebRTC path. Devices can also use verified
HTTPS.

```
                    getbuild.ing                relay.getbuild.ing
┌─────────┐  HTTPS ┌────────────┐  /internal/*  ┌────────────┐  wss ┌─────────┐
│ browser │◄──────►│ skriftapp  │◄──────────────│ Rust relay │◄────►│ bridge  │
│  (SPA)  │        │ api + SPA  │ X-Internal-   │ ciphertext │      │ (user's │
└──┬─┬────┘        └─────┬──────┘    Secret     │ rendezvous │      │  box)   │
   │ │                   ▼                      └────────────┘      └────┬────┘
   │ │             Postgres 16                        ▲                  │
   │ └────── wss /ws/client (while negotiating) ──────┘                  │
   └╌╌╌╌╌╌╌ WebRTC DataChannels (direct; Cloudflare TURN fallback) ╌╌╌╌╌╌╌┘
```

| Piece | Where in the tree | Runs on |
| --- | --- | --- |
| SPA | `spa/` (built into `skriftapp/buildapp/static/`) | the browser, or inside the desktop app |
| skriftapp | `skriftapp/buildapp/` | getbuild.ing (`deploy/k8s/app.yaml`) |
| relay | `bridge/src/bin/relay.rs`, logic in `bridge/src/relay_server.rs` | relay.getbuild.ing (`deploy/k8s/relay.yaml`) |
| bridge | `bridge/src/main.rs`, library in `bridge/src/lib.rs` | the user's machine |
| desktop app | `desktop/` (Electron; loads the hosted SPA, see `desktop/src/security-policy.mjs`) | the user's desktop |
| E2EE protocol | `transport/js/` (SPA/web binding), `transport/python/` (reference/tests); Rust in `bridge/src/transport.rs`. Compatibility tests and fixtures live in this checkout | both ends; Python is test-only |

A WebRTC session goes like this:

1. The SPA signs in to skriftapp and asks it for a gateway token and the device
   list (`spa/src/api.js`). Presence and each device's transport key come from
   skriftapp, never from the relay.
2. The SPA opens `/ws/client` on the relay, seals a session key to the device's
   transport key, and negotiates WebRTC over that socket with `rtc.*` messages
   (`spa/src/core/rendezvous.js`).
3. Two negotiated DataChannels open, `app` (id 0) and `term` (id 1)
   (`NEGOTIATED_CHANNELS` in `bridge/src/rtc.rs`, `spa/src/core/peerLink.js`). The
   SPA then closes the relay socket. Every RPC, push and terminal byte from then
   on goes peer to peer, directly or through TURN. DTLS is the only encryption
   on those channels ([below](#what-encrypts-webrtc-traffic-2186)).
4. The bridge refuses application traffic that arrives over the relay: the
   relay is a rendezvous, not a data plane (`bridge/src/carrier.rs`). A device
   using WebRTC is shown as blocked when both direct and TURN paths fail.

Verified app greetings can offer a separate [asset channel](docs/bridge-rtc-asset-stream.md)
for preview ranges and file saves. The same negotiated channel works on a
direct connection or on TURN.

The browser gets its ICE server list from skriftapp (`POST /api/rtc/ice-servers`,
`skriftapp/buildapp/ice_servers.py`) and hands it to the bridge inside the sealed
`rtc.offer`. The bridge does use the short-lived, per-user TURN username and
credential in that list: `offered_server` in `bridge/src/rtc.rs` copies them into
its ICE configuration. The long-lived Cloudflare TURN key they are minted from
stays on skriftapp and never reaches a browser or a bridge.

- WebRTC encrypts traffic end to end between your app and bridge, including through TURN.
- For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends.
- Hosted HTTPS passes through Cloudflare. Cloudflare tunnels encrypt traffic
  in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.

A device connected by personal URL uses its verified HTTPS endpoint.
Application calls use REST and changes arrive over SSE. When terminal WSS is
available, the same endpoint carries terminal traffic on a separate socket.
Electron main makes native HTTPS and WSS connections for the hosted SPA.

Cloudflare terminates public TLS and forwards REST, SSE and WSS through the
[hosted connector](bridge/src/http/hosted/session.rs) to the bridge's local
ingress. Both HTTPS paths use the bridge HTTP API. Hosted bridge names share
the tunnel-only `builduser.net` zone and its
`*.builduser.net` edge certificate. Prod uses `b-<32 lowercase hex digits>`
and dev uses `bd-<32 lowercase hex digits>`. The app, issuer and relay use
`getbuild.ing`. The provisioner scopes tunnel names and DNS
ownership by zone and prefix. The issuer validates the exact assigned origin,
and the bridge accepts only those two prefixes in an assigned hostname.
See [Connection state machine](#connection-state-machine) for selection policy,
[REST and Application SSE](#rest-and-application-sse) for the HTTP lifecycle
and [Terminal WebSockets](#terminal-websockets) for the terminal route.

### Independent connection grants

Account admission, approval and ownership still gate every route. The issuer
reads `AccountPolicy.build_webrtc` (default true within those gates) and
`build_tunnel` independently. An explicit false denies the corresponding
service. A null tunnel override inherits legacy `tunnel_access` or the
[invite rollout](skriftapp/README.md#independent-grants-rollout). The
migration leaves existing false policies denied for operator review. Neither
the Build role nor the alpha plan enables a service. Grant revisions are
audited independently. The heartbeat combines revisions into a change hint
that prompts another claim.

The bridge adds `independent_rtc: true` inside the signed one-use
`hosted-tunnel-claim` proof. Challenge binding, the proof-only request body
and strict reply JSON stay compatible. The issuer matches device, owner,
creation time and authorization epoch. Every valid claim replaces support.
Only literal true counts. Revocation removes the report. The issuer echoes
`X-Build-RTC-Independent: true` alongside `X-Build-RTC-Allowed`. Only a
positive pair of headers permits simultaneous signaling after hosted
readiness. A legacy answer restores bootstrap behavior. No application
wire version or relay protocol changes.

The issuer checks WebRTC at gateway and ICE mint, renewable session binding,
TURN credential release, session checks and relay admission and routing.
A WebRTC withdrawal queues outstanding logins for revocation. The worker
also reconciles missed withdrawals. Existing peer authorization, heartbeat
refusal and outage bounds still apply. A tunnel withdrawal fences hosted
claims and HTTP grants and lets normal cleanup run. It leaves personal
registrations alone.

A bridge that has signed support once requires explicit tunnel setup for
this pairing, even after a bridge downgrade. A capability report allocates
nothing. Pending and ready assignments retain their hostname and generation.
The existing setup action reserves a slot. Using the tunnel requires a
separate choice and Cloudflare disclosure. Legacy pairings keep their
previous provisioning policy.

### Connection usage

The issuer reports the **Invite-only alpha** allowances of 10 GB of TURN egress
per UTC month and three hosted tunnels. These alpha limits may change.
`skriftapp/buildapp/plans.py` resolves the plan and any per-account overrides
from `AccountPolicy`. The Build role (member or admin), Skrift permissions,
alpha membership, tunnel access and promotion revision are independent.
[Operator changes](tools/buildctl/README.md#hosted-account-policy) retain the
old and new values and actor. Usage never gates a connection.

After the usual RTC eligibility check, `turn_tags.py` gets or creates a
random 128-bit tag per channel and account. Only the issuer database links
it to a user. Cloudflare gets the opaque tag as `customIdentifier`. If the
mapping fails on a legacy request, the issuer sends the original TTL-only
request. If a legacy tagged mint fails, it retries once without the tag.
Those logins last 86,400 seconds.

A bridge supporting #897 adds `turn_renewal: true` to the encrypted
`session_accept`. The app can opt in with `turn_renewal=1` and a device ID.
The issuer binds an opaque `rtc_session_id` to the account, pairing epoch and
sign-in in the transaction that reserves the tagged login. It records the
result and rechecks authority in a second transaction. Each successful
renewable mint carries `turn_ttl_s: 600` and the account's usage tag goes to
the provider. Missing tags, tracking failures and temporary provider failures
return STUN, a checked session ID and a `retry` notice without a TURN lifetime.
Unconfigured TURN also returns STUN. A 401 or 403 from this negotiated
endpoint marks a sign-in refusal with `X-Build-RTC-Access: refused`. The
app retries unmarked and redirected errors within the current login's
lifetime. The bridge independently checks sign-in even with an older issuer.

For each configured TURN mint, `turn_logins.py` commits a reservation under
the account and pairing locks, releases the locks for the provider call,
then records the opaque username and checks access again before handing out
the ICE list. A lost race or unavailable tracking returns STUN only. The
issuer stores no TURN password. The username stays out of diagnostics and
usage views. Rows survive account deletion and are purged at expiry.

Device removal queues that pairing's logins. Older tabs can omit the device
ID. A single approved device is inferred, and ambiguous logins are queued on
any device removal for that owner. The issuer saves the candidate pairings
to catch missed removals. Membership loss queues the whole account.
Browser logout queues only that sign-in. For desktop, `turn_sessions.py`
links verified access token binding digests to the matching refresh family
on token exchange, falling back to the exact access token for older grants.
Desktop sends `X-Build-Sign-Out: 1` on explicit logout to end that family.
Token retirement during reauthentication only ends the old token's logins.
Only clients that contact the issuer can signal logout. The worker checks
committed authority at startup and every ten seconds, leases pending work
in batches and retries failures or abandoned claims after a minute. No
withdrawal waits for Cloudflare. Logins issued before tracking expire
naturally within 24 hours.

**A 204 acknowledges the revoke request. It gives no cutoff guarantee.**
In two dev measurements on 2026-12-31 (#891), active relay connections
stopped 136 and 143 seconds after revocation. The same login still opened
new connections ten minutes after revocation, the latest attempt observed.
Those connections lasted 139–249 seconds. A reconnecting client could
therefore keep sending bursts until credential expiry. These observations
are specific to those runs. Negotiated peers now use ten-minute logins
and the bridge checks the sign-in independently. An issuer or relay
outage alone must preserve working direct connections.

Keep the 24-hour path while any supported app or bridge, including a
rollback version, needs it. Before retiring it, verify that active clients
have upgraded and legacy mints have stopped. Once the issuer stops
issuing legacy credentials, allow the last 24-hour login to expire and
check for remaining legacy peers before removing compatibility code.

With [analytics configured](deploy/k8s/dev/README.md#turn-usage),
`turn_poll.py` runs at startup and every five minutes. It fetches the last
hour of completed five-minute UTC buckets for the configured key, grouped
by tag and independently by key. It replaces a complete window atomically
under a PostgreSQL transaction lock and discards older responses. Failed
or truncated polls leave the last estimates intact. Only locally known
tags are stored individually. Deleting an account removes its mapping and
leaves its egress unattributed. Monthly views sum stored buckets across keys.
The job never sees a credential username or session content.

Both read APIs accept `?month=YYYY-MM` (default current UTC month), return
`Cache-Control: no-store` and report the current plan and live assignments
even for a historical TURN month. A pending, idle or removing assignment
holds its slot until deleted. The capacity comes from the provisioner's
`HOSTED_TUNNEL_CAPACITY` ConfigMap entry.

- `GET /api/usage` uses the browser or desktop membership guard and derives
  the owner from that identity. It returns `plan`, `turn` (estimated bytes,
  coverage, update and reset times), `history` and `tunnels` with device IDs.
- `GET /api/admin/usage` requires an active Skrift administrator session.
  It returns key totals, attributed, unknown and untagged bytes, sampling
  difference and delay under `turn`, current `tunnels` count and capacity,
  `total_accounts` and a page of `accounts` by UUID. Use `page` (from 1),
  `page_size` (1–100), `sort` (turn, tunnels, account) and `order`
  (asc, desc). Default order is highest TURN first, 50 per page.

The read-only **Usage** page at `/admin/usage` shares the administrator
API's queries and active-administrator check. It compares this channel's
TURN estimate with Cloudflare's shared allowance. Other Realtime traffic
can change the bill. The page separates untagged and unknown traffic from
the sampling difference, warns about missing intervals and checks the
newest covered interval even across a month boundary. Accounts are
searchable by name, address or UUID. Near limit starts at 80% of either
allowance. Last connection is the latest device heartbeat.
`/admin/usage/{account_id}` shows monthly estimates, paired devices,
held slots and the operator who last changed each current override.
Names, addresses and audit details stay out of the usage API.

`unavailable` means no successful poll covers the month and byte counts
are null. A measured zero is distinct. `stale` means the last poll trails
the earlier of now and month end by more than 15 minutes. `available`
indicates recent coverage. Check `coverage_start` and `covered_buckets`
for partial months or gaps. After refreshing the last hour, the job scans
for missing buckets in the current UTC month and, on days 1–3, the previous
month. It fills the newest gaps first within Cloudflare's retention window.
A stored provider total, including zero, marks each complete bucket. The
next poll resumes from those markers even after a restart.

---

## The bridge

One Rust crate: `bridge/Cargo.toml` builds the `build-bridge` binary
(`bridge/src/main.rs`) on the `build_bridge` library (`bridge/src/lib.rs`), plus
the relay binary `bridge/src/bin/relay.rs`.

### Process and subcommands

`main()` in `bridge/src/main.rs` dispatches on the first argument:

| Subcommand | What it does |
| --- | --- |
| `serve` (default) | runs the daemon |
| `connections help` | manage the local Direct HTTPS address, test the files and recover access without an app, pairing connection or running daemon |
| `secrets get --id <id> [--env <channel>]` | reads a value from the private release socket using only launch-supplied `BRIDGE_SECRET_*` context; exact stdout bytes, fixed stderr errors |
| `secrets stage-task --env <channel> --stdin --target <target> --draft-id <uuid> --request-id <uuid> --name <name>` | sends a bounded stdin value after `ready` on the purpose-specific staging socket. Existing targets require `--task-id`, and `--ttl-seconds` is optional. Stdout is tagged metadata. Exit 0 means `staged`, and exit 3 means `already_staged`. |
| `secrets stage-status --env <channel> --request-id <uuid>` | looks up task-stage metadata and state using the current staging authority. Exit 0 reports `stage_status`. |
| `pages skill`, `pages init <folder>`, `pages preview <folder>` | the project page kit (`bridge/src/page_kit.rs`), offline: prints the skill, writes the starter, builds a standalone preview |
| `mcp --task <owner>` | the stdio MCP server an agent's harness launches (`mcp_stdio`) |
| `pair` | device-initiated pairing: prints a code, the short fingerprint and an approve link (`<web>/app/#/pair/<code>`), all within 80 columns, and waits for approval in Build (`bridge/src/pairing.rs`); an identity stored as approved that the api's status answer reports `revoked` or `unknown` (or, from an older api, just not approved) is renamed to `identity.json.retired-<device id>` and a new identity is paired in its place, when that answer comes from the api that approved it (`approved_by` in the identity file, recorded only when a pairing through that api completes, else the default api; urls compared by scheme, host and effective port) or `pair --retire` says so; another api's answer ends `pair` with the identity untouched and exit status 3, which `install.sh` answers with `pair --retire` |
| `install-service` / `uninstall-service` | systemd user unit or launchd agent (`bridge/src/service/`); both gate on the same status answer as `pair`, and uninstalling keeps the identity file and says so |
| `update-helper` | the detached self-update helper (`bridge/src/update/installer.rs`) |
| `--vault-format` | reports the highest supported vault format for updater admission without opening device state |
| `provision`, `backup` | print an identity bundle; online SQLite backup |
| `--version` | prints the version |

The daemon's configuration comes from environment variables. Most are read at
startup in `bridge/src/main.rs` and `bridge/src/config.rs` (`BridgeConfig`). A
few are owned by the module they tune and read there instead. Examples:
`BRIDGE_TERM_SHELL` in `bridge/src/terminal_environment.rs`,
`BRIDGE_CHILD_SCOPE` (child placement) in `bridge/src/priority.rs`, and the
`BRIDGE_ICE_*` policy in `bridge/src/rtc/policy.rs`. To find a variable, grep
for it.

`config.rs::resolve` selects `BRIDGE_CHANNEL` (`prod` when absent; `dev`;
anything else errors before command dispatch). Dev defaults API/web to
`https://dev.getbuild.ing`, relay to `wss://relay-dev.getbuild.ing`, and all
bridge state to `~/.local/state/build-dev/`: identity, config, tasks/SQLite and
documents, projects, worktrees, `mcp.sock`, and logs. Individual `BRIDGE_*`
overrides still win, but dev refuses any resolved state path or environment
project path at or inside the production state root (`~/.build`). The check
resolves symlinks and missing leaf components without creating files; inability
to resolve a path is an error. This includes the state and log roots, identity,
config, tasks, the task-derived harness root, projects, worktrees and MCP socket.
Dev MCP and project registration consume the validated paths, including home
expansion. Backup and service installation use the same resolved paths as serve.
Service environments pin the channel, URLs and resolved paths;
MCP launches carry the channel and socket, while private-key stripping remains.
Dev ignores environment-provisioned device keys and pairs its own identity.

The processes the daemon starts inherit its environment, with two exceptions
for agent sessions (PTY harnesses, the ADK session, the codex app server) and
CLI version probes: they drop a parent agent's session markers
(`INHERITED_AGENT_MARKERS`) and the daemon's identity (`DAEMON_IDENTITY_VARS`:
`BRIDGE_IDENTITY_FILE` and env-provisioned keys), both in
`bridge/src/harness/mod.rs`. A user's own terminal tab keeps the identity, so
`build-bridge pair` typed there finds the identity the daemon uses (#320).

On Linux, `core_dump.rs` captures the launcher's core limit and dump filter
before the main runtime starts, then sets the daemon's soft `RLIMIT_CORE` to
`min(1, hard)` and `/proc/self/coredump_filter` to zero. The hard limit and
dumpability stay unchanged: deploy verification and self-update must still
open the running bridge through `/proc/<pid>/exe`. A launch hard limit of zero
keeps the soft limit at zero and produces a startup warning, rather than
failing with `EINVAL`. Other policy installation errors fail startup before
credential reads.

On Linux, `core_dump::command` normally uses the restore shim in
`bridge/src/core_dump/restore_shim.rs`. It starts `/proc/self/exe` without
a pre-exec hook so Rust can use `posix_spawn` and avoid copying the daemon's
page tables. Before `main`, the shim restores the launcher's core limit
and dump filter in its fresh address space and execs the target in the
same process. Restoration clamps both limits to the current hard limit.

`core_dump::forked_command` forces a full fork for programs the shim cannot
preflight, including relative paths, so callers get direct spawn errors.
The runtime launcher readiness probe uses it for the target's `ETXTBSY`
errno. The hosted connector, webhook sandbox, custom transcription commands and
PR hook writer use it for their own pre-exec work. Forks through portable-pty
and libgit2 also use the registered policy hook when they reach
`pthread_atfork`. For an
ordinary full fork, the allocation-free child hook opens the proc filter
before clearing dumpability, then restores the filter and clamps the
limits to the current hard limit. The child stays non-dumpable while it
holds inherited daemon memory, and exec resets that flag. The
`core_dump_command_guard` test checks that production commands use the
protected factory.

For renewed fork-latency investigation, start with `fork_timing slow_fork`
in the daemon log. The `serve` reporter in
`bridge/src/core_dump/fork_timing.rs` logs recorded forks of at least 10 ms
with running totals for the samples processed through that line and a
separate count of dropped samples. Faster forks after the last line have
no published total until another slow fork is logged. The hook sees only
forks that reach `pthread_atfork`. The thread ID is the only attribution
in the log.

Connector spawns use a scoped const-TLS marker to skip ordinary restoration,
keeping the daemon policy across fork. Their own pre-exec hook sets both core
limits to `min(1, current hard)` and the dump filter to zero. Marker cleanup
runs even when spawn fails; concurrent ordinary forks use their own thread's
policy.

### Files the daemon maps, and a bus error's trace

Reading a mapped page past the end of a file raises SIGBUS and ends the
process, and every agent with it. Agents truncate and rewrite files at any
moment, so the daemon must not map a file an agent can change (#901). It reads
them into memory instead: a file that shrinks partway through is then a short
read, which is an error or a retry for that one view.

libgit2 was the code that did it. Upstream maps working files while a diff
renders, and packs, their indexes, `packed-refs`, the commit graph and loose
objects. Every build therefore compiles the copy in `bridge/vendor/libgit2-sys`
with `NO_MMAP` and never links the machine's own; `bridge/vendor/README.md` has
the patch. `packed_repository_reads_keep_no_file_mappings` fails if a build
goes back to mapping.

What the daemon still maps:

| what | why it stays |
| --- | --- |
| its own program and shared libraries (the loader, and std's symbolizer when it prints a panic backtrace) | installed files, replaced by rename and not edited in place |
| the `-shm` file beside each SQLite database in WAL mode | private state, not workspace files. SQLite itself only truncates it while nobody else is connected. Database files are not mapped: `mmap_size` stays 0 |

`bridge/src/fatal_trace/linux.rs` covers what is left. On Linux, `serve` installs a
SIGBUS handler that writes one line to the bridge's log and then lets the
signal end the process; it never resumes. Core dumps stay off. The line holds
numbers only:

    fatal SIGBUS tid=… code=2 addr=0x… base=0x… libc=0x… pc=0x…

- `code` is the kernel's reason. 2 fits a page past the end of a truncated
  file, but doesn't prove it: other bad mappings give 2 as well. Zero or less
  means a process sent the signal, and then there is no `addr`.
- `pc` is the faulting instruction. If it lies in the bridge, subtract `base`
  and pass the result to `addr2line -Cfie` with the same binary. It may instead
  lie in libc, in `memcpy` for one: subtract `libc` and use that machine's
  `libc.so.6` with its debug symbols.

There is no backtrace. The unwinder can take a lock, and a handler stuck on one
would hold the bridge up and hide the cause. For the same reason the line is
dropped if stderr is a full pipe or socket. A second SIGBUS at the same moment
can also end the process before the line is out. A forked child logs nothing.

The handler replaces Rust's own for SIGBUS, which prints a message when a stack
overflow arrives as one. Rust's SIGSEGV handler, which reports the stack
overflows Linux normally raises, stays.

Exactly 1 is Linux's recursion sentinel: the kernel aborts a piped dump before
writing any ELF bytes. For file cores, 1 is below the ELF minimum, so no core
is written. For pipes the kernel otherwise ignores the size limit and passes
it to the collector as `%c`; systemd-coredump honours the soft limit. Filter
zero remains a second layer excluding normal memory mappings. Residuals are:

1. Same-user ptrace, `gcore` or `/proc/<pid>/mem` against the still-dumpable
   bridge, depending on Yama policy.
2. Root or operator capture.
3. A launch hard limit of zero: soft can only be zero, so a collector ignoring
   `%c` may still receive ELF notes containing register-held credential bytes.
4. Kernel socket-mode collectors (`core_pattern=@…`), where the limit-1 abort
   remains unconfirmed; systemd-coredump honours the limit, and filter zero
   still excludes normal memory mappings.

The connector credential and serialized inputs are zeroized on drop; the
owner-only runtime file holds the current credential while needed. SQLite
backups exclude runtime files. Hosted capability remains Linux x86_64/aarch64
only (`http/hosted.rs::CAPABLE`). macOS/Windows have no legitimate hosted
assignment or connector path; equivalent platform-specific crash protection
and child-inheritance evidence are required before enabling that capability.

### Secret runtime command

The installer, management deploy/rollback and self-update install the embedded
`bridge/runtime/buildctl` launcher at `<bin>/.build-runtime/buildctl`. Agent
launches prepend only that private directory, after recognizing the Build
wrapper; ordinary terminal PATH and global `buildctl` remain untouched. A
foreign runtime destination is skipped with a warning. The launcher forwards
`buildctl --env <channel> secrets get`, `stage-task` and `stage-status` to
`../build-bridge` without a checkout or language runtime. The
repository management facade execs the launch-supplied absolute
`BRIDGE_SECRET_BRIDGE` and retains its production management restrictions.

`secret_cli.rs` dispatches before daemon configuration and never opens device
state or keys. It requires the dedicated socket/channel/owner/agent/token
context, checks any explicit environment against that channel, sends one bounded
request, buffers at most 16 KiB under an absolute I/O deadline, and writes exact
value bytes with no added newline. Diagnostics use a fixed error allowlist.
Values are intentionally visible to stdout consumers and their transcripts.
Task staging matches the explicit channel and uses only the issued stage socket
and stage token. The CLI reads up to 16 KiB plus one overflow byte directly
from stdin into wipeable memory, then sends a bounded header. It sends the
value after `ready` and half-closes the write side. Both stdin acquisition and
socket exchange have absolute six-second budgets. Status reads only the
scoped request UUID and can reconcile a lost reply. Stage and status emit one
validated metadata line on success and fixed diagnostics on failure. See
[private agent task staging](#private-agent-task-staging-1291) for server-side
admission, framing and quotas.
Codex extends the user's effective shell policy, preserving inheritance,
custom settings and filters while restoring the six release variables and the
two stage variables when issued. Runtime PATH enters the harness environment, not the policy set.
Secret setup is optional: home/probe/profile failures keep Codex launchable,
with no secret environment, overlay or injected runtime PATH, and one fixed
reason warning. The TUI uses a unique 0600 profile under CODEX_HOME, removed
through a held handle on session end. A bounded private registry under harness
state records exact names and parent/file dev/ino before capability publication.
Registry metadata leases end explicitly; quota admission and startup cleanup
boundedly retry metadata or profile locks retained through a child's fork-to-exec
gap, while a lock that remains live through the deadline keeps its record.
Startup enumerates only registry records and checks exact entry identity
immediately before unlinkat; the remaining same-user check-to-unlink race is an
accepted boundary (documented in `docs/device-secret-release.md`);
it never scans a user Codex home. App-server start/resume uses private stdio
configuration. The known TUI capability-on-disk
exposure and provider persistence qualification are recorded in
`docs/device-secret-release.md`.

### Module layout

Modules are declared in `bridge/src/lib.rs`. The main groups (paths relative to `bridge/src/`):

| Area | Modules |
| --- | --- |
| RPC and state | `app.rs` + `app/` (`AppState`, `app/rpc.rs` dispatch, one submodule per area: `board`, `captures`, `checkout_counts`, `config`, `conversations`, `git`, `tasks`, `projects`, `rtc`, `runs`, `runtime`, `tracker`, `updates`, `watchers`, `workspaces`, `worktrees`) |
| Wire contract | `api/` (`API_VERSION`, capabilities, `ApiError`), `api/v1/` (typed verbs, one file per family) |
| Transport | `carrier.rs` + `carrier/` (relay socket or DataChannel adapters), `execution.rs` + `execution/` (shared admission, workers, caller authority and output bindings), `transport.rs` (E2EE), `relay.rs` (relay client), `rtc.rs` + `rtc/` (WebRTC peer, ICE policy, chunking), `liveness.rs`, `presence.rs`, `reachability.rs`, `device_authority.rs` |
| Push | `changes.rs` (`ChangeBus`) |
| Persistence | `store.rs` + `store/` (SQLite), `identity.rs`, `workspace.rs` (manifests) |
| Checkouts | `worktree.rs` + `worktree/` (`WorktreeManager`), `isolation/` (git worktree, Rift, plain copy), `lifecycle/`, `watch.rs`, `diff.rs` + `diff/`, `gitgui/`, `git_process.rs` |
| Agents | `harness/` (providers), `pty.rs`, `screen.rs`, `agent.rs`, `thread/`, `delivery.rs`, `reaper.rs`, `resume.rs`, `priority.rs`, `mcp.rs` + `mcp/` |
| Work model | `orchestrator/`, `plan.rs`, `run.rs`, `branch.rs`, `capture.rs`, `router.rs`, `tracker.rs`, `attention.rs`, `operation.rs` |
| Services | `update/` (self-update), `service/` (install), `notify.rs` + `notify/` (web push for what adds to the unread counter, #191, its content sealed to each browser's notification key, #200; see [Sealed push content](#sealed-push-content)), `reclaim.rs` + `reclaim/` (workspace reclaim, run by `app/workspaces/reclaim.rs`) |

### RPC and push events

**The design rule** is that the bridge is RPC plus push events. Product logic
belongs in the SPA. Logic that must run while no client is connected (agents,
watchers, presence, updates) belongs in the bridge as services isolated from
the RPC and event layer. New work should move toward that.

**Task assignment** records durable authority in schema-17 delivery intents
before provisioning or admitting a message. The saved target, actor, note,
operation identity and generation survive restart. Waiting assignments create
no worker or workspace. `app/tracker/delivery_service.rs` runs from shared
startup without a client, claims bounded work, runs checkout work off the app
lock, and revalidates scope and generation before admission. Explicit immediate
assignments use the same delivery steps. Frozen message parameters and origin
land before receipt admission, whose transaction checks current graph and
authority. The conditional closure assessment set must still match when the
receipt is admitted. A closure or reopening can invalidate an unadmitted brief. Recovery settles
an existing receipt without rebuilding its message.
The durable notice outbox tells the coordinator about unassigned releases and
holders about reblocking. Assignment and coordinator briefs list every retained
prerequisite closed without Done and direct assessment and user escalation.
`completion_authority.rs` binds Complete to the assignment operation actually
consumed through Sent/Seen. A queued replacement cannot authorize an older
turn's report. Before automatically handing a task to In review,
`app/tracker/activity.rs` checks the persisted required sub-task counts used
by the board. An unfinished required child leaves the parent in its current
column. Explicit task moves continue through their own write path. The RPC
and push layer remains separate from this service.
Background provisioning owns the ordinary filesystem-job count until settlement,
so lock, rename and reclaim refuse while it waits for source synchronization.
Reserved deferred workspaces prepare their unfinished saved sources through the
same manifest retry path and canonical SyncLock as workspace retry; changed
project settings cannot redirect the saved cut or leave Git materialization
without a pinned commit. Worker source-location holds remain independent.

**Frames.** A request is `{id, method, params}`, with optional typed `write`
metadata (`operation_id`, optional `after`) for journaled commands; a reply is
`{id, ok: true, result}` or
`{id, ok: false, error, error_code, retryable, details}`. A push is a frame
with a `type` that answers no pending request. The SPA's
`spa/src/core/sessionRpc.js` first matches `id` against its pending calls
(replies and admission receipts), and treats a frame with a `type` that
matches none as a push. Contract fixtures for
every verb live in `fixtures/api/v1/` and are checked by
`bridge/tests/api_contract.rs` and `spa/test/apiContract.test.js`.

**Admission.** `ExecutionService` in `bridge/src/execution/service.rs` owns the
shared application entry. `Invocation` uses the existing typed v1 normalization;
legacy parameter objects preserve their existing domain validation and unknown
fields. `RequestContext` captures an exact opening, live authorization lease,
independent reply sink and optional exact event binding. HTTP and WebRTC share
the dispatcher and read workers. No adapter creates another execution pool.
The [implementation interface](docs/shared-execution-api.md) describes the
restricted caller constructors, cancellation and adapter handoff.

`FrameIntake` in `bridge/src/carrier.rs` remains the WebRTC adapter:

- It refuses non-signaling frames that arrive over the relay.
- It answers `ping` itself.
- It sends a receipt as soon as it admits a request.
- It answers signaling (`rtc.*`) and attachment writes at once, without
  queueing, so a negotiation never waits behind other work.

The thirteen SQL-lane methods (`thread.page`, `thread.activity`, `thread.operation`,
`thread.revision`, `thread.user_messages`, `tasks.list`, `tasks.get`, `tasks.waiting_on.blocks`,
`tasks.filterChoices`, `tasks.counts`, `tasks.lookup`, `writes.status` and
`writes.subscribe`) enter a separate lane
before terminal or write admission. `execution/sql.rs` owns eight dedicated
threads and a fair queue with at most 16 waiting callers per session opening.
Callers waiting for a read connection still count against that bound. Excess
SQL parks ordered intake on its carrier; it never returns capacity `busy`.
Queued compatible callers may fold, but a new caller never joins a running
query. Carrier release prunes its queued callers and fences running replies;
a replacement carrier keeps its opening usable. Close signaling wakes a
parked intake independently of the channel event pump. Stats and the existing
ping/signaling fast paths bypass this lane. The daemon calls
`FrameHandler::start_read_workers` after creating its shared handler and before
constructing intake or accepting relay/client work, so all eight SQL workers
are ready before the first read. Handler clones share that executor.

The sixteen published reads (`board.list`, `project.list`, `environment.list`, `workspace.list`,
`workspace.get`, `agent.list`, `settings.get`, `models.list`, `harnesses.list`,
`bridge.update_status`, `capture.get`, `task.get`, `task.stages`, `tasks.columns`,
`stream.events` and `stream.state`) answer at intake from immutable snapshots.
They take no SQL permit, dispatch slot or app lock, including when those lanes are
full. Typed parameter normalization and result validation still apply to v1
verbs; the two stream reads retain their legacy shapes and QA-only gate.

`environment.list` and the board's carried `environments` list share the same
producer-owned source observations. `environment.list` returns environment
identity, home and source metadata, isolation, project IDs and the device name.
`environment.create_project` takes an existing environment, a project name,
an optional `added_sources` list and optional `project_agent` and `workspace` objects. It requires
frame `write.operation_id`. The creation journal returns the project and any
requested conversation and workspace. For `environment.create` these options
live under `project` and the result also includes the new environment.
`project.list` rows carry `environment_id`, `environment_name`, `project_key`,
`diverged`, `device`, `open_tasks`, `total_tasks` and `workspaces` counts, and
`added_sources`; their `path` remains the project home and `sources` lists
effective sources.
Workspace rows carry `environment_id` resolved from their project.
`board.list` carries `environments` beside its projects and feed data.
Board-scope change pushes carry `environments` as a third ownership list beside
`projects` and `workspaces` when those lists change; project-list changes also
refresh environment membership. Environment recovery
uses a capability-gated fresh list pull; no durable whole-board row is added
to device sync.
Project list task counts are captured with task publication, so list intake
continues to avoid SQL and the app lock.

The task detail and stage snapshots follow committed owner publication,
including changes to a linked implementation. Task history is rendered from
the same published conversation history as workspace detail; unwindowed task
reads retain the resident-history boundary. Maintenance captures plan IDs under
the app lock, probes canonical document directories in its existing unlocked
phase, and commits versioned availability observations. Successful ingestion
publishes availability directly, fencing older observations. Capture writes
publish their saved record, and retirement removes it. QA stream producers
publish each event and its updated head together; an incremental output digest
keeps state reads independent of log length. The SPA still calls `task.get`
and `term.list`, so both surfaces remain available. `task.get` is a registered
v1 planning read; `term.list` retains its legacy wire contract.

Terminal listing's membership snapshot publishes independently of temporarily
borrowed plan/run owners. Listing reads each terminal's coherent atomic size
pair, updated after resize, so it does not wait on screen parsing or PTY output.

The observation reads (filesystem/Git, stage documents, review reads,
attachments, archives, project details, GitHub repositories, device metrics,
transcription settings and progress, what is installed on the machine, Git
initialization options and `term.list`) enter an independent fair I/O lane
before write admission. A method in `EXTERNAL_READ_METHODS` is answered there
and nowhere else, so it needs a job in `app/observation_reads`.
`webhooks.list` and `webhooks.calls` are reads too, but need the verified
caller: they are in `CALLER_READ_METHODS`, and the ordinary route answers them
with the network call left for after the app lock.
It reuses the SQL lane's bounded per-opening queue and queued-only folding, with its own
16-caller backlog and up to eight dedicated I/O threads. I/O threads start on
demand and are reused; they are not all started before the first read. Excess
intake waits without capacity refusals. Review and task-attachment metadata preparation runs on the
same fixed SQL executor as ordinary SQL reads; its transaction and connection
are released before any filesystem/Git work. Pure I/O reads take no SQL read
slot or pooled read connection. Carrier closure cancels preparation waits and suppresses replies
from released carriers; compatible callers on surviving carriers remain live.

Mixed jobs remain counted in the same 16-caller opening backlog while pending,
preparing metadata or ready for I/O. Separate asynchronous metadata coordinators
wait for the shared SQL executor and connection pool; physical I/O coordinators
select only pure jobs or fully prepared jobs. Already admitted pure jobs can
advance within that opening or on other openings while metadata waits for SQL.
A full opening still parks its subsequent ordered intake. Queued-only folding,
carrier cancellation and the eight-worker physical-I/O bound remain in force.

Other queued work uses the worker pool in
`bridge/src/execution/dispatch.rs`, which runs handlers on blocking threads.
Before that pool, a bounded per-wire admitter in `carrier.rs` feeds frames in
arrival order; its overflow answers retryable `busy`. The pool has eight
workers and separate foreground/background queues, with at most two workers
running background frames. Terminal lanes and immediate handlers run outside
that eight-worker bound. Deferred writers release the app lock during external
work and retain their dispatch worker until they finish.

Shared sessions admit at most 32 unfinished requests per opening. Cancellation
suppresses queued work and output; running effects and deferred settlement retain
their request permits and reply-owned budget guards until completion. Event
replacement fences old producers independently of ordinary request replies.
Legacy work already admitted to ordinary dispatch retains the original opening
lifetime when a carrier closes; reads and output keep their exact carrier fence.
Internal owner close cleanup remains valid after retirement.
Session expiry/revocation retires the exact opening; the daemon's coalesced
cleanup pass releases dead producer resources without per-close task spawning.

The HTTP adapter reserves buffers from two pools in `bridge/src/http/limits.rs`.
RPCs reserve their full request and response maxima before execution from the
288 MiB `TOTAL_BUFFER_BYTES` budget. Each authenticated credential family and
each opening is capped at 144 MiB, enough for sixteen default 1 MiB-in/8 MiB-out
calls. The reservation holds reply capacity through execution and socket flush,
including for mutations. Desktop mirrors these limits. Each SSE stream
reserves its 1 MiB queue (`MAX_QUEUED_BYTES`) from the separate 32 MiB
`STREAM_BUFFER_BYTES` pool, allowing 32 streams at once. The 288 MiB of RPC
and 32 MiB of stream buffers bound reserved wire bytes before parse and
encode copies. One credential family holds at most eight live streams
(`MAX_FAMILY_STREAMS`), so no family can fill more than a quarter of the pool. The
stream reservation, and the family's count, are held until the stream's body
drops: a replaced stream whose socket write is stalled keeps counting against
its own family until it is cut. Streams never draw on the RPC budget, so streams
held by stalled clients cannot cause an RPC to be refused with 429. When the
pool is full, or the family is at its cap, the next stream GET is refused with
429 `overloaded` and `retryable` set, and reserves and binds nothing. Openings
are capped separately, at 16 per family and 1,024 in all, with one stream slot
each. There is no per-account stream limit.

A large call is a resource call whose request body may pass 1 MiB
(`DEFAULT_BODY_BYTES`): `thread.attach`, `tasks.attach`, `fs.write` and
`fs.uploadChunk`. One runs per opening and two per bridge, and their
reservations together stay inside the 22 MiB `BULK_BUFFER_BYTES` pool. Attachment
uploads return file metadata and upload chunks return a byte count. Those three
routes reserve a 64 KiB reply, bringing the full reservation to 7,121,580 bytes
for an attachment and 5,723,480 for a chunk. With file writes at 9,852,248 bytes
each, any two large resource reservations fit in the pool.

The total byte pool refuses at once. Large calls also get an immediate refusal
from the family and opening byte pools. An ordinary call that reaches either
of those caps may wait up to 250 ms before reading its body. Up to eight
ordinary calls can wait per bridge. Each holds a socket and takes its full
reservation when room returns. If it times out or the waiting slots are full,
it receives retryable 429 `overloaded`.

A large call that finds its turn taken waits for it at admission, before its
handler reads the body. The waiting calls of every opening stand in one line,
oldest first. A turn is an opening's one, one of the bridge's two and the
call's bytes of the bulk pool, taken together or not at all, so a waiting call
holds its place in the line and a socket: no part of a turn, and no bytes of
any pool. The next turn goes to the oldest waiting call whose own opening has
no large call running. A call waiting behind its own opening's running call
cannot take a turn, so it holds up no other opening, and it keeps its place:
when that call ends, it goes before every call that arrived after it. A call
that could take a turn but for the bridge's two or for bulk room holds up
every later call, even a smaller one that would fit sooner, and a call that
arrives is behind every call in the line. A turn can end while another call is
looking for one, so a call reads the line last, with the whole turn in hand,
and keeps the turn only if no call ahead could take one at that moment. An
ending turn gives its opening back first, so the call waiting behind it is
next before the rest of the turn is free. A call waits at most five seconds
(`LARGE_CALL_WAIT`). The clock is read with the turn in hand too, and a turn
held only after the five seconds is given back: one that frees as the wait
runs out, or that a late look finds, goes to the next call. Once the five
seconds are up a call is refused without another look, however often the line
changes after that. At most four calls wait on one opening and sixteen on the
bridge, and a call past either cap is refused at once.

A waiting call is cancelled when the listener detects that its client
disconnected. Hyper reads one chunk of a body (at most 16 KiB here)
ahead of the handler and then leaves the socket alone, so the listener watches
each accepted socket for the peer's close itself
(`http/listener/peer_close.rs`). A close arrives behind everything the client
sent before it, and nothing past the socket's receive buffer arrives while the
body is unread. A client that disconnects with more of its body sent than that
is not seen while its call waits. That call takes a turn if one comes within
its wait, as a call whose client disconnects after admission does.

An HTTP application binding holds at most eight ordinary logical change
subscriptions and one reserved `s-thread` subscription. The SPA upserts this
one ID with the mounted conversation's entity scope as the reader moves.
The reservation uses the existing subscribe and unsubscribe resources and
wire fields. The WebRTC application channel uses the legacy caller path,
which does not impose the eight-slot logical limit.

A stream also ends, and returns its reservation, on any of these:

- a full queue;
- a socket write that stalls for 10 s;
- any failed push to its binding.

**Dispatch.** Each handled frame goes to `dispatch_frame` in
`bridge/src/app/rpc.rs`, which tries these in order:

1. `signaling()`: `rtc.offer`, `rtc.ice`, `rtc.close`, answered without the app
   lock (`bridge/src/app/rtc.rs`).
2. the update-admission gate (`bridge/src/update/admission.rs`). `AppMutex`
   keeps the handle it was built with, so admission never waits for the app
   mutex.
3. `session_scoped()`: verbs that need the caller's own `SessionSender` or the
   shared state (`session.hello`, `bridge.stats`, `term.*`, `agent.attach`,
   `agent.start`, `agent.interrupt`).
4. `routed()` → `AppState::route` → `crate::api::v1::dispatch`, then the legacy
   arms (`ping` and the QA stream fixtures). Native read frames
   have already entered their snapshot, SQL or observation lane at intake.

**Session control (#1549).** `session.hello`, `changes.subscribe` and
`changes.unsubscribe` (without write metadata) never reach `dispatch_frame` from
HTTP or WebRTC intake. `FrameHandler::session_control` hands them, right after the
snapshot lane, to one FIFO thread in `bridge/src/app/session_control.rs`. That
thread answers from services captured when the handler is built: the greeting
snapshot, the update-admission gate, the change bus, the worktree watchers, the
committed facts and the per-session push registry (`session_pushes.rs`, a leaf
lock that replaced the three producer maps on `AppState`). A reconnecting client
is therefore greeted and re-subscribed while the app mutex is held and the
ordinary pool is full. Bounds and refusals, all retryable `busy`:
- A full queue (256) is refused at intake.
- A `project_source` scope missing from the committed facts takes the app mutex
  only through `try_lock`.
- A subscribe whose kinds need a worktree waits on a separate reconcile thread
  that answers every waiter of a pass at once. Waiting is capped at 256 waiters
  and 5 s. Expiry or a panicking watcher pass returns `busy` and withdraws
  only registrations that have not been replaced. A panicking request gets
  `handler failed` as in ordinary dispatch. Both workers continue serving
  subsequent requests.

Within a session, the three verbs keep their order relative to each other, but not
relative to ordinary verbs. `FrameHandler::call` and the CLOSE path keep using the
original handlers. The ignored `reconnect_storm` test runs the 60 s multi-client
hold.

**Client presence (#6).** HTTP and WebRTC intake also route `user.present`
without write metadata through session control. A separate bounded FIFO
(256 slots) isolates its SQLite wait from greetings and subscriptions. A full
queue returns retryable `busy`. The worker checks caller liveness, update
admission, the published project deletion fence and typed parameters. It never
takes the app mutex or drains another request's work. The synchronous
`FrameHandler::call` path still goes through ordinary dispatch.

`app/session_summaries.rs::Presence` owns one device-wide session. User actions
and terminal creation fold their timestamps into the same atomic value as
presence. Task read contexts reference that cell, so publishing older roster
metadata cannot restore an older session. Only the writer that advances a
session boundary signals a task refresh for each project. Live saves use
`save_user_session_if_newer` outside the atomic update. The presence worker
waits for the save attempt before replying. A failed save is logged and the
next changed observation writes the whole session. Boot recovery folds stored
actions into the persisted row before admission.

The ignored `resume_during_40_busy_agents` timing test exercises a verified
HTTP lease, greeting, subscription, presence and task sync beside 40 status
pumps. It bounds each frame to one second through reply and requires zero
measured app-lock wait. The mounted HTTP tests separately exercise opening
and the first SSE event with application state held.

Application dispatch receives an explicit neutral `CallContext`; it does not
recover caller identity from thread-local state. Base execution greeting reads
register no producers. Explicit `session.hello` activates update/model/harness
subscriptions only on its captured live Application binding; repeated hello
upserts that binding. Stored producer contexts omit request reply resources.

Routed requests retain their update-admission lease through the reply and
share it with delivery and compaction workers. Their drain does not acquire
another gate handle or lease. A request admitted without an update service
is distinct from an exempt liveness request, whose drain still checks the
gate independently. Project-deletion refusal runs inside the routed dispatch
guard before deferred work can be taken. Session-scoped and standalone drains
keep their existing admission checks.

Idle update handoff reserves a pending claim under the admission mutex, then
runs its busy probe without that mutex. The claim blocks new non-read work;
read lanes can still acquire counted leases. Handoff closes admission only
after a quiet probe and a brief recheck that no leases remain. Rollback and
reopen invalidate the claim before notifying waiting work.

**The verb registry** is `bridge/src/api/v1/mod.rs`. Each family file (`board.rs`,
`changes.rs`, `environment.rs`, `git.rs`, `harnesses.rs`, `push.rs`, `tasks.rs`, `lifecycle.rs`, `thread.rs`, `updates.rs`,
`workspace.rs`) has a `methods()` table built with the `v1_method!` macro, which
names the verb, its handler and its typed params and result. Handler signatures
never take `serde_json::Value`; a test in that module enforces it. Slow git work
is deferred and runs with the lock released.

The scoped file mutations in `api/v1/git.rs` are individually announced
capabilities, added in wire 3.13.0 (#391) and 3.16.0 (`fs.createFile`, #433):

| Verb | Params beyond scope | Result |
| --- | --- | --- |
| `fs.createDirectory` | `parent`, `name` | `path` |
| `fs.createFile` | `parent`, `name` | `path` |
| `fs.uploadBegin` | `parent`, `name`, `size`, optional `replace` | `upload_id`, `path`, `chunk_bytes` |
| `fs.uploadChunk` | `upload_id`, `offset`, `content_b64` (no scope) | `received` |
| `fs.uploadFinish` | `upload_id` (no scope) | `path`, `size` |
| `fs.uploadAbort` | `upload_id` (no scope) | `{}` |

Creation and upload begin resolve the same server-owned source/worktree ids
as `fs.tree`. Their `parent` is scope-relative (empty means the root), and
`name` is one child name. Result paths are scope-relative too. Uploads accept
binary files in chunks of at most 4 MiB decoded bytes, staged until finish;
the initiating session owns the upload id. The default refuses an existing
destination with `already_exists`; `replace: true` explicitly permits file
replacement. The host-directory browser's `fs.mkdir` remains a separate verb.
Wire 3.85.0 advertises `fs.largeUploads`. Files and attachments accept up to
1 GiB per file. A composer sends an `attachment` object in place of a scope,
parent and replacement flag. It identifies a project for tasks and comments,
or the entity and thread for chat. The bridge checks the destination again
before publishing, hashes the chunks in order and returns the usual attachment
descriptor from finish. The checkout gets an independent copy via Linux
reflink where supported. Otherwise each chunk goes to both staged files.
A reservation on each filesystem accounts for all outstanding bytes and
leaves 512 MiB available. Partial writes release the corresponding promise
as they consume disk space. Each write rechecks the remaining promises against
current free space. Agent imports use the same staging and budget. Existing
checkout files are never replaced. A collision gets a new name in both homes,
and finish receipts return that same path.

A streaming reader sends `streaming: true` on `tasks.attachment` and
`thread.attachment` and checks each page's `version` before writing it.
Both metadata samples surround a read from one open file. A changed version
aborts the browser save. Unversioned clients and legacy bridge reads stay
within the former 50 MiB maximum and individual responses still cap at 5 MiB.

Each client can hold eight uploads. The bridge allows 64 in all and returns
`busy` when full. Disconnected resumable drafts count toward both limits.
An unsigned upload belongs to its initiating session and expires on disconnect
or after ten idle minutes. Signed uploads expire after one idle hour. A page
keeps a non-exportable P-256 key per device context. It sends `resume_key`
(UUIDv4), `resume_public_key` (base64 uncompressed SEC1) and `resume_signature`
(base64 raw ECDSA/SHA-256 over the UTF-8 lines `build-upload-v1`, the UUID
and the current session ID, LF-separated without trailing LF). On a fresh
authenticated opening the same page repeats begin with a fresh signature.
The bridge checks the key, signature, device, request and original destination.
After an offline cancellation the client signs a lookup with `resume_only`.
It can recover a lost begin reply and abort the same partial. A miss allocates
nothing. A first RTC offer can precede the pairing hint, so signed begins may
supply the post-greeting UUID in `quota_hint`. An established session group
takes precedence. Neither optional field changes the transfer identity.
It serializes the handoff with writes, retires the old opening's right to
write and returns the confirmed offset in `received`. Up to 256 finish
receipts survive for an hour so a lost final reply can be returned as
`completed`. Reloading loses the page key. Restarting the bridge clears
receipts and reclaims staging through the ledger below.

Abort can cancel an owned upload while reclaim reserves its workspace. Scope roots
are canonicalised before the no-follow parent walk. Staging is a
`.build-upload-<UUIDv4>.part` file beside its destination, owned by the
bridge's user with mode 0600. Creation refuses that reserved namespace as a
destination, including case variants, so a published user file is never
mistaken for staging.

A staging file is removed by the upload that created it or, when that upload's
process died first, by the next start of the same bridge. Before an upload
creates its staging file the bridge writes a marker named for the upload ID
into its own state directory, under `upload-staging/<process>/` where
`<process>` is a random name each process picks (`staging_ledger.rs`). The
marker records the staging directory as the bridge opened it, the place that
directory was (below) and, once the file exists, the file's inode. The ledger
must be private: `upload-staging` and the process directory are opened
without following a link and must be directories owned by the bridge's user
with no access for group or others. The marker is created exclusively, mode
0600, through that process directory, and removed through the same handle
when the upload settles: finish, abort, failed publication, session end or
idle expiry. An upload is refused when the ledger fails that check, when the
marker cannot be written, when the directory's place cannot be read, or when
the directory is not a plain absolute path that fits a marker (16 KiB).

Durability is best effort. Each marker write is synced, and every upload
syncs its process directory, `upload-staging` and the state directory before
it creates staging, whichever upload created them. Removing a marker is not
synced, so a settled upload's marker can reappear after a power cut; the next
start finds nothing, or something else, at its name and retires it. A process
that dies after creating a staging file and before recording its inode leaves
an empty `.build-upload-<uuid>.part` that is never cleaned up: its marker
names no file, removes nothing and is retired.

The place is the filesystem type and filesystem ID from one `fstatfs` and the
directory's inode from `fstat`, read from the descriptor the staging file is
created through. It is recorded only on Linux, only when the ID is not zero,
and only for the filesystems whose ID was read in the kernel source:

- Btrfs: the ID is the filesystem's UUID folded to 64 bits, with the
  subvolume's ID mixed in. Within one filesystem a native snapshot or another
  subvolume therefore reports a different ID. Nothing more is claimed for
  Btrfs.
- ext2, ext3 and ext4: the ID is the on-disk UUID folded to 64 bits. It is
  not the UUID itself.
- XFS: the ID is the number of the block device the filesystem is mounted
  from at the time, not anything stored on it.
- tmpfs: the ID is a UUID folded to 64 bits, generated when the tmpfs
  instance is created and reported by every mount of that instance. It does
  not survive a reboot, and neither do the files, which is why tmpfs is
  listed all the same.

On any other filesystem (NFS, FUSE, overlayfs, ZFS and the rest), on one that
reports a zero ID, and off Linux, a marker records no place and start-up
cleanup never unlinks for it (#69).

At start, the markers filed under earlier processes are the uploads those
processes left unsettled. That holds for one process per state directory: a
second process started on a state directory another still serves would take
that process's live uploads for left ones. Before it acts on any marker,
cleanup opens `upload-staging` under the same privacy check, and then every
entry in it that is named as a process names itself (a version 4 UUID of
the RFC 4122 variant, in the lowercase hyphenated spelling), other than the
running process's own. Each of those must be a private directory by that
check. If one is not (a link, a file, another user's directory, or one open
to group or others), cleanup reports itself unavailable and removes nothing.
An entry of `upload-staging` with any other name, a UUID of another version
or variant included, is not the bridge's: it is not opened, listed or
removed.

A marker is read only when it is a regular file owned by the bridge's user
with no access for group or others, opened without following a link and
without waiting on a pipe. Its record must be whole and spelled as
the writer spells it: at most 16 KiB, a plain absolute directory with no `.`,
`..`, doubled or trailing separator, a place the writer could have recorded,
and the inode, with nothing missing or added. Any other entry or record is
retired without touching a source.

Retiring a marker is best effort: one unlink of that one name, not recursive
and not checked. An entry it cannot remove, such as a directory, stays. A
process directory is removed once it is empty, so one that still holds such
an entry, or a marker kept for a retry, stays too, and each start passes
over it again.

For a whole record, cleanup opens the recorded directory without following a
link in its last component, reads the place from that descriptor and compares
all three values with the record, then looks up the upload's staging name
through the same descriptor. It unlinks the entry, through that descriptor,
only when it is a regular file owned by the bridge's user with the recorded
inode. An upload that settles while the bridge runs unlinks its staging the
same way through the directory it kept open, comparing with the file it still
holds. Both end in one of three ways:

- The staged file is there: it is unlinked and the marker removed.
- A verified mismatch: nothing is at the name, something else is, the
  directory is gone, is no longer a directory, cannot be opened by its
  recorded path because the path is too long, or is in a different place, or
  the record has no place. The entry is left and the marker removed.
- The marker, the directory, its place or the entry could not be read, or the
  unlink failed, for any other reason. The marker is kept and the next start
  tries again.

The comparison establishes one thing: the directory the unlink goes through
reports the recorded filesystem type, filesystem ID and inode number. It does
not prove that this is the directory the upload staged in. A link in an
earlier component of the recorded path is followed, and a replaced ancestor
can lead to another directory; cleanup acts there only when that directory
reports the same three values, and what tells two directories apart is no
more than the list above says for each filesystem. Nor does a match prove
the same allocation. Inode numbers are reused, so a staging file restored
under its original name into a recreated directory can be removed as the
orphan it is. These limits apply:

- The bridge removes a name only when, at check time, it is a regular file
  owned by the bridge's user with the recorded inode, in the directory the
  recorded path opens with its last component not followed, and that
  directory reports the recorded place. The check and the unlink are separate
  calls. An actor able to write in that directory can swap the entry between
  them, and one able to write in its ancestors chooses which directory the
  path opens; both are outside the guarantee.
- A writable block-level copy can match. An LVM snapshot, disk image or
  clone of a Btrfs or ext filesystem, made by an administrator and mounted
  writable, carries the same UUID, subvolume IDs and inodes, so it can report
  the recorded place. When the recorded path leads into such a copy, cleanup
  removes the copy's staging file. An XFS copy is told apart for as long as
  it is mounted from a device with a different number; once the copy holds
  the recorded device number, it matches as well. tmpfs has no such copy.
- XFS whose device number changed between the upload and the next start is a
  different place: the staging file is left and its marker retired.
- This was analysed from the kernel's source (v6.12: `btrfs_statfs`,
  `ext4_statfs`, `ext2_statfs`, `uuid_to_fsid`, `xfs_fs_statfs`,
  `shmem_statfs`) and documentation. It was not reproduced on a Btrfs
  snapshot, on a block-level copy or across a reboot.

This cleanup is handed the state directory and nothing else. It lists no
directory outside it, costs one directory open and one lookup per marker and
takes no app lock. A process has at most 64 uploads open, but markers kept
for a retry carry over from start to start, so the number of markers is not
bounded by 64. It runs off the runtime workers and the relay dial does not
wait for it, since a recorded directory can sit on a slow mount. The
boot-time sweep it replaces walked every known root with the app lock held
and kept client frames waiting 53 s on a large machine (#27).

Two bridges can serve one root (prod and dev share their project and
workspace roots after a migration). A peer writes its markers into its own
state directory, and `buildctl migrate` copies a fixed list of state entries
that does not include `upload-staging`, so this cleanup removes no peer's
upload staging on any root, mount or alias. Upload staging with no marker is
never removed automatically. That covers a peer's, and staging left by a
bridge older than #42 that stopped mid-upload: such a file stays beside its
destination until someone removes it by hand. So does staging whose marker
was retired with the file left, as above. A running owner removes its idle
staging after ten minutes, but the age of a `.build-upload-*.part` file does
not prove its upload has settled. A bridge older than #27 still runs the old
sweep when it starts and can remove a newer bridge's live staging on a shared
root. A newer bridge cannot prevent that; it ends when no such bridge is
running.

File writes, creation, host `fs.mkdir`, and upload operations use the deferred
drain in `app/fs/deferred.rs`. They capture source identities under the app
mutex, resolve paths and acquire filesystem-root serialization off it, then
validate the captured records before running filesystem service work. Final publication
invalidates observations and installs any reopened workspace record; its
manifest is persisted off the app mutex. The existing deferred-job count keeps
workspace removal and metadata changes out while these stages run.
Filesystem-root locks have their own namespace keyed by the canonical root,
separate from Git's common-directory `source_sync::SyncLock`, so a fetch or a
Git mutation does not make an editor save wait for the repository lock.
Editor writes and upload finish also hold a destination lock keyed by the
canonical parent and literal filename, so overlapping source roots serialize
revision checks and replacement. Their contention waits share a five-second
budget, and both remain held through final publication.
An in-memory lease also retains the recorded source root through that final
publication. `project.remove_source` refuses `busy` while that source is in use;
unrelated sources can still be removed. The check does not resolve paths or
wait for filesystem work under the app mutex.

Filesystem service and final publication are separate stages. A write can
already have changed bytes on disk when publication refuses a moved source
or a new reclaim reservation, or when persisting the reopened workspace fails.
The error response does not roll back those bytes. Closing this window belongs
to step 6b's acknowledgement and confirmation work; the current staging does
not make disk changes and publication one atomic operation.

Upload admission and quota accounting remain in app state. Staging descriptors
have separate ownership, so chunk writes, publication, cancellation cleanup,
session-end cleanup and idle cleanup run outside the app mutex. Finish claims
publication before its sync and rename: cancellation before that claim wins;
after it, finish owns the result and invalidation even if the session closes.
Cancellation does not wait for a staging mutex held by an in-flight service.
That service retains the staging file and performs cleanup after it finishes.
Intermediate stages retain the verb's original result-type check. Only the
final successful stage stamps user activity. The routed drain records it in
app state during settlement and persists it after releasing the app guard,
before sending the reply.

`thread.page` is a message-counted page with folded activity digests. Wire
3.20.0 announces `threads.leanActivity`: with optional `activity: "newest"`,
each activity run between non-activity items ships exactly its newest item,
including a live tail run. Messages and other non-activity items keep their
existing paging behavior. `activity_digests` retain the exact full-run span,
row count, tool-call count and newest tool call even when most rows are
omitted. The bounded store reader reads only the activity items it ships.
The mode works with `before_sequence`, `after_sequence`, and
`after_sequence` plus `newest: true`. Omitting `activity` or sending
`activity: "bounded"` keeps the existing per-run cap and page activity budget.
A client sends the new param only when the greeting names the capability;
`thread.activity` fetches the digest's span when the client opens that run.

`conversation.reset` belongs to the typed thread family. It reserves one exact
conversation, stops its processes and stages files outside the app lock, then
commits the replacement under the lock. Cleanup does not depend on a browser
staying connected. It takes the
project, entity, agent, canonical conversation and expected thread generation
along with an optional replacement harness/model/effort choice. A mismatched
address or stale generation is refused before any history or process changes.

**Push events.** `ChangeBus` in `bridge/src/changes.rs` collects changes.
`ChangeBus::run` flushes the first change on an idle bus at once, then holds a
250 ms window (`DEFAULT_COALESCE_WINDOW`) open before the next flush. Changes
noted inside the window go out together when it closes. Every session gets
`changes` frames only for what it subscribed to with `changes.subscribe`. A
greeting that omits `changes: "subscriptions"` is still accepted and gets the
same subscriptions session: the legacy invalidation pushes went in 3.0.0. A
subscription's scope is `board`, `entity`, `all` or, since 3.21.0,
`project_source` (one original project source; see Projects and sources). The
events the bridge announces are `ANNOUNCED_EVENTS` in the same file
(`changes`, `bridge.update_status`, `models.changed`, `rtc.diagnostics`,
`harnesses.changed`, `compaction.changed`). Terminal output
(`term.output`, `term.reset`, `term.closed`) comes from `bridge/src/screen.rs`.
Example pushes are in `fixtures/api/v1/events.json`.

Each WebRTC terminal attachment has an 8 MiB budget for output and reset
frames, sealed or not, at their size on the wire. The writer holds the bytes
through the last chunk. If a frame would exceed the budget, that attachment
pauses while the PTY keeps painting. The pump sends a fresh screen at the live cursor after the writer
drains, even if output has stopped. Clients that send `term.ack` also have a
1 MiB cursor window and must acknowledge their last sent cursor to resume.

At agent EOF, viewers keeping up get `term.closed` immediately. A paused
WebRTC viewer gets one final `term.reset` before `term.closed` when the writer
drains and any required ACK arrives, in either order. A later reset would
make the app show the agent as live again. The last queued frame can wake
the retained screen once, without a polling task or an app lock. A replacement
session, reattachment or permanent close cancels the pending delivery.
Reattaching to an ended agent returns the final snapshot and `live: false`.

Shell exit removes the tab and releases its screen immediately. A paused
shell viewer can miss the tail of a command that exits before the writer
drains. The bridge does not retain a retired shell or an extra snapshot
for a stalled connection.

### App state and its lock

Each device shares its `AppState` as `Arc<AppMutex>` through
`AppState::shared()` in `bridge/src/app.rs`. The handle couples a published
owner index with a private std mutex and a per-device `ScopeTable`. Every
synchronous state section reserves its keys before acquiring the mutex.
Direct guards, `LoggedAppLock` and `FrameTimer` all use `timing/scoped_mutex.rs`.
Their ordinary `lock` helpers request exclusive Device. Scoped helpers take
the grant their caller resolved, and `lock_device_read` takes shared Device.
The guard unlocks state before returning its reservation, including on unwind.
Direct callers retain poison recovery and immediate try-lock behavior.

Small device-wide values live outside the mutex in `app/device_signals.rs`.
Its `DeviceSignals` holds the notification throttle, the stall-sweep wakeup,
the review-verdict poll deadline and `ConfigWrites`. `AppMutex::signals()`
reaches it without a reservation. The creation worker reads pending attempts
from its own store handle. It reserves a state section for an eligible
attempt's archive check and for the execution steps that read or publish live
state.
Applying committed thread items edits only the plan or run that hosts the
conversation, under that record's scope.

`app/scopes/keys.rs` orders claims by Device, Project, the slot for a project
conversation before it has a run, Workspace, the Plan/Run/Task tier,
Conversation, then Agent. A plan and a run each own a complete roster and
history. Their typed IDs are independent of tracker tasks.
`ReadContext::resolve_scope_owner` keeps each committed owner addressable while
borrowed and includes every applicable workspace alias. Two runs can use one
checkout and a project run can have no workspace. Retirement names the typed
record, so a borrowed plan survives retirement of a run with the same ID.
The index retains raw checkouts and an immutable version of the observed roots.
A newly observed alias can therefore affect a borrowed record. Publication
refreshes admission on acceptance, before notices. Uncertain roots use
exclusive Device. Paths that depend on a plan's linked checkout keep Device
when the resolved owner set leaves that implementation out.

The builder adds shared ancestors, unions keys and keeps the stronger mode
for each key. Admission grants the entire set together. Conflicting requests
wait in FIFO order, and disjoint requests can pass. A grant below Device has
Device as a shared ancestor, so an exclusive Device waiter holds later scoped
requests behind it even while the app mutex is free. A try refuses behind a
conflicting waiter. Only bookkeeping holds the table mutex.

Output cleanup, restored recovery, review delivery and snapshot maintenance
probe their existing scopes before each periodic phase. On a miss they retain
one pending pass per service and retry after 25 ms. After 12 seconds of misses,
a phase can use one FIFO ticket with a 25 ms scope deadline. Earlier conflicting
work must drain inside that window for the ticket to acquire its grant. A missed
window leaves the phase pending and starts another 12 seconds of probes.
The timing log emits a deferral-count and duration summary when a phase resumes,
and records each bounded queue attempt with its duration. Review discovery and
writing have separate labels. A skipped review write leaves the durable outbox
eligible, and delivery uses the existing receipt and recipient fences.
Snapshot retries keep the pending install or publication with its version
checks. Session retirement and periodic output cleanup share a single coalesced
request, and upload pruning still checks the exact binding and resumability.

The dependency worker checks for pending work on a reader. It tries the
writer slot and starts SQLite before briefly trying shared Device and AppState
to capture archived and deletion-pending projects. An independent lifecycle
fence protects that capture through commit. Archive and deletion try the same
fence and return a retryable response while reconciliation owns it. Other
requests can keep using the app state and scope table during the transaction.

RPC and coding MCP dispatch consult the agent, tracker and workspace
`scoped.rs` hooks. A plain run post or a coding message can claim the
records, conversations and agents in `ReadContext::delivery_owners`.
A warm `entity.seen` that names an agent reserves the same records,
conversations and agents as a plain run post, including its aliases. After
admission it checks the current alias set, binding and thread generation.
Whole-entry marks and unresolved scopes use exclusive Device and retain the
full attention save and pruning.
A message between agents takes the union for sender and recipient. Agent
pumps, delivery and spawn phases resolve their own sets. Source moves keep
claims for the project or for the environment and its affected member
projects. Cut admission checks those owners' move revisions and common Git
directories. A serialized source edit uses shared Device to validate before
its Git work. Project remote edits also recapture observations under shared
Device after Git. Deferred Git verbs use shared Device for source validation
and observation recapture. `workspace.add_directory` uses it for local
source validation. Workspace creation and reclaim claims carry the workspace
identity and physical roots. Reclaim also keeps the observed common Git
registrations and a generation for the reservation it will settle.

The bridge still uses exclusive Device in these sections.

- Startup and whole-device recovery warm the live registry, repair rosters,
  and restore pending work. Update quiescence uses an immediate Device probe
  to check the live agents before it can proceed.
- Device registry reconciliation, legacy workspace adoption, project and
  environment registration or deletion, and whole-device snapshot install
  can change ownership across projects. Secret membership publication can
  try a Device grant. Shared config file serialization has its own slot.
- Device usage and retry batches, mixed review or delivery outboxes, and parts
  of the terminal and recovery sweeps still operate across owners. Some cache,
  fact, upload and receipt workers still use the legacy lock for their
  capture or publication.
- Cold or unresolved RPC/MCP targets, old terminal and router paths, linked
  plan dependencies, mixed attachment or task effects, and launches that
  may revive a parked project or retire another owner's tab use the legacy
  fallback. Deferred work without a valid settle grant can return through the
  same fallback.

Scoped seen merges the seen clock and reported cursor into the addressed
owner's SQLite row, with device-sync publication in the same transaction.
Both seen paths hold the app mutex through commit and badge publication, so
a full-map writer captures the new cursor. A failed save returns retryable
`busy` and leaves the live cursor and badge at their previous values.

The RPC selector first offers an `UnlockedRoute` the request without any
guard, then hands a `ReservedRoute` its existing timed guard. A scoped
handler can release the app mutex for persistence while keeping that grant.
`AgentWrite` checks the addressed keys, project, roster bindings and thread
generations before saving and again before installation. The old committed
record stays visible during the write. A roster save uses the last observed
checkout branch. A physical change reaches this field after a fresh checkout
observation and a subsequent save. The shared SQL writer can still serialize
saves. Publication and live roster replacement run under the app mutex.

`ConfigWrites` (`app/config/writes.rs`) is config's own serialization
service, a leaf below the app mutex: it never takes the mutex or a scope, so
the lock order is app → leaf. Its *settings turn* orders `settings.set`
operations end to end and is taken before any reservation. Its *slot* orders
every config file write: `persist_config` claims it under the app mutex, and
a settings write holds it through its file write and membership reconcile.
Settings that reached the disk but are not installed yet stay *committed* in
the slot, and a writer composing config from memory in that window overlays
them so it never writes them back. `settings.set` is an `UnlockedRoute`. Under
a Device-shared grant it validates and claims the slot, writes the file with
the app mutex released, then relocks to install and publish. Settings never
change which projects exist, so the write leaves the device lifecycle clean
and board moves keep their unlocked route. The settings write closes its
membership revision before it frees the slot, so a waiting writer's own
revision begins cleanly.

The tracker publishes task-to-project ownership after a committed task write.
An inline agent task write stages the saved task rows and project counts for
the snapshot that publishes the agent's own action message. If that edit
cannot publish the snapshot, the tracker tries up to two rebuilds from
committed state before sending notices. If both are rejected, it sends the
notices and queues a fresh publication after releasing the app mutex. A
person's task write publishes immediately.
Ask dismissal takes the affected Task exclusively. An ordinary board move
takes the task, its dependency neighbors and its parent chain exclusively.
It checks the affected set again in the SQLite writer and holds the grant through
publication of committed task and dependency observations.

A board move (`tasks.update`) is an `UnlockedRoute` and waits for the app
mutex only to publish after its commit. It reserves from the published read
context and, under the grant, rereads that context. It continues only while
the context is warm, the lifecycle flag shared with `AppMutex` is clean, no
project deletion is in progress, and the task's project is neither archived
nor deletion-pending. Writers that archive, delete or move task ownership
exclude the grant and publish before releasing it. A manual source edit can
mark the lifecycle dirty while it holds only its member projects. It excludes
moves in those projects, changes none of the facts a move elsewhere reads, and
any move admitted after its mark takes the locked route. The affected set
comes from the published workspace-to-project map and task owners. Identities
are captured from the edit's own SQL snapshot plus the published live overlay,
as reads derive them. A roster change whose save failed therefore reaches
neither. Anything the context cannot clear, including a move naming another
guarded address, takes the locked route, which checks under exclusive Device.
The task row version advances on every SQLite update, including dependency and
reconciliation writes. A whole-row writer checks that version in its
transaction before saving.

A tracked board move publishes the committed row before it reserves any
recipient conversation. Each recipient's notice rechecks that recipient's
binding, the committed event and tracking state before saving. When task and
recipient ownership resolve, this grant stays narrow during registry
reconciliation. Finishing a task still sends the last notice to the trackers
it removed. A failed conversation save leaves the task write and the other
recipients intact.
The last required child’s move to Done also checks the parent’s current
assignee and required-child counts before sending the parent’s notice.

Custody admission first reads the existing project recipient. A warm notice
claims its task, the recipient's roster and conversation owners, and shared
owners for the review parent and activity holder when applicable. It
revalidates the recipient and receipt under that grant, then saves the
conversation and custody receipt in one transaction before queuing the wake.
A missing coordinator is provisioned under exclusive Device. Admission then
resolves the recipient again before sending the notice.

A post captures the physical checkout in its receipt and queued turn.
A scoped run post releases the app mutex for that lookup while retaining
the record reservation. Replays keep the accepted path. Before a provider
interrupt, spawn decision, compaction or handoff, narrow admission takes
the roster grant first. It keeps that grant while probing the owner's live
path outside the app mutex, then verifies the raw path, ownership and
binding on reentry. A conflicting cached observation requires a Device
check. Handoff rechecks the target after preparatory reads and saves.
For legacy input, the final checkout probe runs inside the submission
transaction before it commits. A stale target rolls back the submission.
Changes to compaction inputs during a session poll require a fresh decision
before the ordinary prompt.

A failed session history save retires the child before pumps start.
One selected execution owns the agent's work clock and compaction. Earlier
tabs retain their own session history while a new checkout takes over.
The selected execution can publish its final status and save the agent's
resume ID, active model and effort after EOF while its registration is retained.
A later selection takes over those writes. Each tab can still name its own
session in history.
After saving a sent receipt, the delivery worker polls the process again.
It checks the binding and selected live instance before updating the clock.
An explicit stop invalidates outstanding polls for that agent across
checkouts, even if there was no clock yet. Reset retires all retained
registrations for each alias, including ended tabs at earlier checkouts.
An unmatched live tab, spawn claim or delivery ticket keeps reset busy.

Before exposing state, a narrowed dispatch reloads committed ownership under
the app mutex and checks the guard's grant for every key and mode in every
build. On a changed set it unlocks state, releases the stale grant and retries
up to three times. An unresolved set or missing record ancestor goes to Device
after both releases. If a resolvable set keeps changing, dispatch returns
retryable busy. The planned-lock helper can fall back to Device after retries.
Published facts and independent SQL reads bypass the gate. A source
subscription missing from facts tries a shared project claim. Cloning the
update-admission handle reads the copy `AppMutex` kept at construction and
takes no scope, so request and delivery admission never wait for the app
mutex. The update readiness probe scans live records and tries exclusive
Device.
Secret publication retries on contention.

The lock order in `bridge/src/app/scopes.rs` is reservation → review fences
→ Git common directory (`SyncLock`) → state guards → SQLite. The relevant
review fence, such as a merge lease or capture journal, comes before Git.
Git waits happen after state guards are released. New reservations happen
after any held `SyncLock` is released. Ordinary Git work completes and drops
its lock before state settlement. Independent SQLite reads use their own pool.

Deferred work carries claims and revalidates on return. Most Git, process
and filesystem work starts after releasing the dispatch reservation. Some
admission probes retain it, including the fallback that pins a launch
directory. Converting a timed guard back to a `Reservation` unlocks the mutex
while preserving the granted keys. The worker enters an `ActiveReservation`
for its synchronous section and returns the guard and activation before an
await. This also lets an owned write keep its grant through an off-lock save
and its subsequent publication. The bridge denies Clippy's
`await_holding_lock` and `await_holding_invalid_type` for these guards.

Blocking waits stay off runtime workers. A task that
needs the lock (the pumps in `bridge/src/app/runtime/pumps.rs`, the MCP control
socket in `bridge/src/app/mcp.rs`, the idle monitor, the terminal reaper, the
update checks, the workspace reclaim service's start and sweeps, an off-lock
job's apply phase) takes it inside
`off_the_workers` (`bridge/src/app/runtime/off_the_workers.rs`), which runs the
section on the blocking pool. A worker parked on the lock behind a slow frame
would stop the runtime's I/O driver; `bridge/src/app/tests/runtime/off_the_workers.rs`
holds that line on a one-worker runtime. Parts that must not wait on the lock have their
own: WebRTC peers sit behind an `RwLock` (`PeersSlot` in `bridge/src/app/rtc.rs`),
and `store/writer.rs::StoreWriter` wraps the sole writable connection. Store
clones and journal admission share that connection. The nine SQL-lane RPCs instead borrow
one of eight read-only, query-only WAL connections from `store/read_pool.rs`.
A fair asynchronous permit supplies one borrower; a fresh request transaction
covers all related rows and ends before the connection returns. Those RPCs
never acquire the app mutex or use the writer's connection. Remaining Store
callers still serialize on the writer connection. Routed v1 handlers receive
`&mut AppState`, and their Store calls can execute while the app mutex is held.
`off_the_workers` protects runtime workers from blocking; it does not remove
these serialization points.

Before publishing its eight readers, `ReadPool::open` initializes each SQLite
schema by preparing and dropping `SELECT 1 FROM main.sqlite_schema LIMIT 0`.
This is startup work, without an application-row/result cache or a retained
statement. The pool also retains the private writer connection until its last
reader closes, including cloned pools and outstanding borrowers. Closing the
readers before the final writer permits SQLite's final WAL checkpoint and
preserves database-file-only backups. Read paths do not acquire the retained
writer's mutex.

Task identity/done-at backfills and cursor key creation happen before reader
admission; task reads retain pure derived fallbacks for older records.
Parked-project revival, legacy workspace adoption, manifest refresh, board
attention and cache/sweep work run during initial warming and from lifecycle
or periodic producers. Published list/detail replies do not wait on this work. An observation of an
unregistered terminal workspace can schedule adoption on a separate thread.

`timing.rs::FrameClock` exposes per-method `queued`, `scope_wait`, `lock_wait`
and `held` aggregates through `bridge.stats`. Each includes `count`, `sum_ms`,
`p50_ms`, `p95_ms` and `max_ms`. Counts cover completed computations (one
for a folded read), including zero wait and hold for lock-free reads. Timed
acquisitions accumulate scope admission and app-mutex waits separately.
A scope wait over 100 ms emits `scope_wait=<family>/<ms>`. Off-lock job
applies and MCP frames use bounded `app.off_lock_job.apply.*` and
`mcp.control.*` families.

A spawn waiter gives back its reservation before waiting on the agent's
completion. The `spawn_wait_ms` interval covers this wait, including a
timeout. Fresh admission records its own `scope_wait` and app-mutex hold,
and rechecks the spawn target before deciding whether to wait again.

Queue time starts at carrier intake and includes per-wire
admission, dispatch and blocking-pool scheduling. Delivery batches measure
their queue time from before submission to the blocking pool. A fold keeps the
earliest caller intake, even when carriers reach dispatch out of order.
Immediate signaling and attachment handlers include blocking-pool scheduling
too. Intake-only pings and refusals and work dropped before a handler starts
remain outside the served counts.
Registered v1/legacy/QA methods and fixed internal work labels have bounded
records; unknown names share `other`. Histograms use fixed buckets, so
percentiles are estimates; sums/max retain microsecond resolution. Existing
total/hold keys and slow-frame log formatting remain. Per-acquisition
`lock_acquisition_wait` and `lock_hold` histograms distinguish individual mutex
waits and holds from those frame sums; `lock_holder` and `lock_holder_age_ms`
identify the observed named holder and its age when a waiter arrives. An
individual hold longer than 100 ms emits `app_lock_hold=<callsite>/<held_ms>`
after unlocking. The appended `cpu_ms` measures the holding thread over that
same acquisition (`unavailable` if sampling fails). Both clocks start after
scope admission and mutex acquisition. Wall time in excess of CPU includes
both blocking and time descheduled. On Linux each hold records the holding
thread's voluntary and involuntary context switches (`nvcsw`, `nivcsw`) and
minor and major page faults (`minflt`, `majflt`) as deltas from
`getrusage(RUSAGE_THREAD)`. These counts cannot identify the wait site or
its duration. All four fields read `unavailable` on other platforms, on
a failed sample or if a counter decreases. Each acquisition keeps its baseline
under its own mutex, so overlapping holds on distinct mutexes stay independent.
A condition-variable wait buffers the two endpoints of the old hold and the
next acquisition starts fresh. Counter subtraction runs after unlock when
the line is formatted. Deferred jobs retain the
`app.off_lock_job.apply.<family>` label and append a fixed `job_kind` and
`settlement=apply` or `settlement=abandon`. The `diff_refresh` family distinguishes
`run_stat`, `workspace_summary` and `external_scan` by kind. Accepted external
scans append `scan_result=unchanged`, `scan_result=age-only` or
`scan_result=material` to the same line. Each logged external-scan apply
also carries `scan_unchanged_total`, `scan_age_only_total` and
`scan_material_total`. The bridge counts accepted scans across all projects
since startup, including direct installs and holds of 100 ms or less.
Subtract two samples from the same bridge process to count scans between
them. Superseded, missing and abandoned results contribute nothing. The
app guard protects the counters and their snapshot. Formatting and logging
follow unlock. Hold logging covers
named frames and labelled raw guards. A hold ending at a condition variable
wait carries its recorded `released_at` timestamp when logged after the waiter
next drops the guard. Each holder sample describes one hold even
when a waiter encounters several. The priority queues' `p95_ms` fields describe
total frame duration, and their depth counts dispatch waiting.
Total duration, per-queue p95, slow-frame `total=`/`queued=` and the 200 ms
slow-frame threshold now measure from intake, including decrypt and admission;
compare them only against this change's baseline, not older logs.
`bridge.stats` answers at intake without an app lock or dispatch worker.

Activity observations begin an `agent.activity` frame before blocking-pool
scheduling, with pool wait reported separately. Self-report discovery runs
outside the app mutex; `ActivityPump::reported` then takes a timed lock. Its
frame ends after snapshot publication, before any required failure-delivery
drain. Status, surface-change and stream-close pumps have separate fixed labels;
their frames cover processing rather than pool scheduling. Broadcast overflow
increments `activity_lagged_reports` and consumption continues with the retained
tail; it does not reconstruct lost events.

The fixed `publication` histograms measure candidate `prepare` (including
`owner_prepare`), save attempts (`persist`), snapshot installation attempts
(`install`, including rejected stale deltas), and nonempty push flushes through
encrypted carrier submission (`push`). `push_pending` measures the oldest
pending batch through successful submission, including coalescing time. These
are batch/stage diagnostics, not per-event browser receipt timestamps. Prepare
spans nest, attempts may fail, and global totals include unrelated producers;
their sums cannot be added as an exclusive event breakdown. Production records
histogram atomics without request-phase observer locks.

An unchanged provider resume name skips its conversation edit only after the
canonical binding, reset reservation and all five session-instance identity
fields match the named lineage. Roster/model updates retain their own mutation
boundaries. A successful canonical activity save carries that owner's snapshot,
so the activity pump does not project it again. Shared conversation owners,
failed saves and complex turn-failure handling retain the explicit owner
projection fallback. This reduces repeated publication without changing commit
atomicity, stale-generation rejection or existing lock-held SQLite paths.

Fine-grained request-phase tracing is test-only: `timing/requests.rs`, its
observer fields and its call sites compile under `cfg(test)`. The non-test
`observation_reads::trace_phase!` expansion contains only the measured work.
Diagnostic test binaries retain that tracer; production retains the ordinary
FrameClock queue/wait/hold aggregates without request-phase observer locks,
frame clones or diagnostic timestamps.

**Independent SQL reads (#681 step 2).** `AppState::handler` captures the
read pool, update-admission service and an atomic immutable `ReadContext` slot.
Producer hooks publish project/path mappings, live owner admission, task
identity/workspace overlays before their replies. Presence has its own atomic cell. A roster
save adds admission only after success; actual retirement can remove it even
when persistence failed. Durable identity fields come from the read transaction,
so later metadata publication cannot expose a failed roster candidate.
Thread binding, aliases, reset generation, metadata and history share that
transaction. Retained SQL owners remain inaccessible without live admission.
The Store-free fallback is an immutable snapshot. Task timeline, dependency,
review-summary and durable-identity rows share one transaction, with live
availability supplied by the published overlay. Read replies retain typed
parameter normalization and result checks without deferred app state.

**Independent observations (#681 step 4).** `app/observation_reads.rs`
prepares owned jobs from a typed immutable identity context published with the
versioned `ReadView` delta. The context is staged under the existing committed
publication boundary, so failed saves and stale refreshes cannot publish
candidate identities. Preparation never reacquires the app lock or drains
deferred writes. Dedicated I/O workers execute filesystem/Git observations,
then validate source, owner and conversation fences against the latest
publication before returning the existing typed reply. GitHub observations
retain their service deadline and update admission spans the complete job.
Writer routing retains its existing mutation boundaries. MCP read scheduling
is described below under MCP tools.

Ordinary owner/global publication structurally shares unrelated observation
families and rows. Touched owner rows may be recaptured even when their fields
compare equal. Producer mutations identify affected inputs and stage their
family/key values under the committed publication boundary; dirty-key receipts
are acknowledged only after an accepted delta, so failed or stale candidates
retain pending work. Legitimate topology changes may rebuild thin owner/run
order indexes to preserve legacy tie precedence. An unrelated status publication
does not rebuild the complete observation graph or enumerate all retained
lineages, attachment homes and archive rows. Existing board rendering and legacy
producer maintenance remain separate work; this is not a claim that all
publication is constant time.

**Published snapshots (#681 step 3).** `app/read_view.rs` holds an atomic
`Arc<ReadView>` root with shared immutable response chunks. Chunk and history
maps use persistent ordered trees, so retaining a root and applying a small
delta copies bounded tree paths rather than every entry. Versioned deltas
merge disjoint updates through compare-and-swap; stale overlapping updates
are rejected as a unit, and deletion versions remain as tombstones. Producers
warm required observations before admission, then publish committed values
before change events and successful replies. Agent rows use observed paths,
compaction context and unread summaries. Workspace history shares immutable
history chunks; response paging preserves the existing cursor and full-history
contracts without cloning retained history on each publication. Inventory,
update status and CLI catalogs have their own atomic service snapshots.

An incremental publication captures project rows once, borrows those rows for
the structural layout check, then renders affected projects from that same
candidate-local capture. Observed remote and isolation values are still applied
at rendering. Full rebuilds capture independently; failed or stale candidates
retain no project-row cache across publications.

Plan/run finishers stage projections before saving and restore committed
canonical fields after a failed save. Their checkpoints exclude live PTYs;
actual retirement remains observable separately, even when a failed roster
save restores the configured agent. Configured idle agents remain available.
A conversation reset updates every affected owner's checkpoint from the
committed reset payload, so a later failed save cannot resurrect its history.
Permanent owner removal also retires its checkpoint. A failed durable candidate
cannot be exposed by an unrelated later publication. Nested owner mutations
wait until their shared projection can be published coherently. Seen and mute
mutations publish affected agent cursors and unread counts before replying.
New Git adoptions stage their compatibility workspace alongside the owner
before saving. A failed save removes only that staged in-memory alias, while
a successful save publishes both before notices, including branch dispatch
and implementation handover.

Plan/run finishers do not discover or reap unrelated terminals. The periodic
service in `app/runtime/terminals/cleanup.rs` captures registration identities
under a brief app guard, probes checkout roots outside the guard, then applies
each disappearance under its own guard. It rechecks the exact tab role,
session handle and lineage, or waiting-screen handle, before retiring anything.
Cleanup attempts the exact session's lineage and turn closure through its
canonical owner mutation. It publishes actual runtime retirement with committed
roster fields before completing even if that save fails. Known checkout removals
carry captured registrations through
their deferred work and clean up only those covered by a confirmed removal
receipt before replying. Merge prune uses the same registration checks after
successful removal; its existing synchronous filesystem work remains guarded.
Process kill and reap still run separately through `reaper.rs::Retirement`.

Terminal create, list, attach and close share scope capture and physical
resolution in `app/runtime/terminals/scope_resolution.rs`. Registered lists
capture and revalidate scope identity against the immutable observation
publication and resolve the path on the observation I/O lane. Scoped attach
and close capture the tab key and scope under a brief app guard, probe off-lock,
then recheck the key, scope identity and source ownership before taking the
attachment or retiring the tab. Calls by terminal ID alone skip scope probing.

When a terminal names an unregistered legacy workspace, only the selected alias
is discovered and prepared, including its Git and local metadata, off-lock.
A guard revalidates the source and installs the prepared alias in memory.
The device-registry dirty marker precedes the install, and SQLite reconciliation
uses a generation-fenced snapshot. Both store phases run outside the app mutex.

After resolving its scope, shell creation reserves a terminal slot and a
**per-checkout** lifecycle hold. The PTY opens outside the mutex. Another
off-lock path probe and a guarded identity check precede registration. Pending
shells count toward the cap and prevent movement, deletion, locking and reclaim
of their own checkout. Other checkouts remain available. A failed or invalidated
spawn retires its opened child before releasing the reservation.

Terminal open, close and cleanup update terminal rows only for the affected
checkout aliases, including aliases awaiting their first full publication.
They preserve unrelated snapshot chunks and use stored path observations for
notification aliases. Full publications refresh any terminal-only aliases that
remain registered. Opening a scoped terminal retains its workspace/run
interaction stamp and board revision bump. Its attention fields patch the
accepted shared rows without rendering workspace details or a global projection.
An asynchronous store merge preserves newer seen/mute/cursor state and the exact
captured resume boundary; the reply does not wait for this attention save.
Durable run/task rows fence insertion against deletion. External checkout stamps
may insert their first row while the captured full-map save epoch is current; a
later live-map replacement cancels that delayed write. Managed workspace IDs
update only existing rows, matching their exclusion from the old live-map save.
Terminal creation also records user activity and pushes the terminal row. Its
user-session persistence runs outside the app mutex, with a conditional save that
cannot overwrite newer activity. The reply still waits for that save; acknowledgment
before persistence belongs to the separate ack-then-confirm step (6b).

Task creation, updates and dependency edits capture their watched board rows
and affected neighbors inside the SQL transaction. A failed projection read
rolls back the write. Background observation failures retain the previous
rows; initial admission requires an authoritative first observation.

The push bus reads committed state, thread tails, terminal rows and whole
lists from the same immutable view. Git/filesystem observations belong to a
bounded independent producer; a flush does not wait for the app or Store
writer. Source identity fences reject obsolete observations. The existing
250 ms coalescing and wire shapes remain.

[`Bridge Concurrency Plan.md`](<planning/v2/Bridge Concurrency Plan.md>) records
the remaining observation-read and scoped-writer stages. Legacy writers still
serialize through the app mutex and Store writer.

Checkout-root refreshes use the reverse conversation lookup in
`app/workspaces/mod.rs`. It filters candidates against the queried run before
checking a matching workspace's owner, preserving the existing sorted workspace
and run precedence. This avoids scanning every run for every workspace for
every root, with repeated filesystem canonicalization under the app lock.
Counting tests bound the path comparisons for a refresh as runs and workspaces
grow; ownership tests retain direct IDs, terminal states, project conversations
and symlink aliases.
Each synchronous producer has a separate render context. Nested board, workspace,
agent and push projections share that context until its last guard drops.
Overlapping producers cannot read each other's candidate memos. Pure ownership indexes can reuse the accepted global
projection's structural data after validating current native paths, observed
aliases, state root, project and parked bindings, exact run states, roster order
and workspace name/ID precedence. Validation still walks the current inputs;
unchanged structure avoids rebuilding and sorting the indexes. Cold observation
state cannot reuse them. Task live locations use a qualified owner index with
the existing project/root checks and project-repository exclusion, so each agent resolves its
location without repeating registry scans. It indexes agent ownership and preferred
run outcomes in the existing precedence order, and reuses branch candidates and
canonical agent digests for matching render inputs. Updated canonical histories
are shared by unread projections and history staging; unread summaries are keyed
by the effective read cursor. Cached external checkout
rows are rendered in one pass and reused by push states, retaining the first
matching project and agent-root entry. Project-scoped workspace filters and
canonical conversation aliases retain their existing behavior without resolving
paths per agent. Board workspace summaries observe in-flight delivery roots
and live session status on each publication. A compatible layout reuses summary
rows and renders the workspaces affected by changed Git summaries or working
roots. The workspace push join takes the first matching summary by JSON ID.
It reuses joined rows when their workspace and summary inputs match the
accepted rows. Render memos belong to one outer guard and end before
persistence or canonical mutation. Only an accepted global
delta retains new pure structural data; failed saves and rejected candidates
cannot replace it. Metadata publication still refreshes runtime availability
and saved addressing independently. Adjacent immutable snapshot and read-metadata
publications share that capture within their wrapper, ending before change
notifications or later mutations. Complete local read-view deltas retain their atomic publication
boundary before replies and change notices. Counting tests include the
publication producer as well as the pure push reader.
Bounded push tail bodies are shared between publications while conversation
identity, publication sequence and resident tail geometry match. Each publication
still captures fresh tip metadata. Historical receipt rows retain their existing
bounded floor and generation fences.

Global board and list projections retain shared row fragments in the accepted
`ReadView`, alongside the layout inputs that justify reusing them. Known-owner
and committed task-observation publications replace affected rows; structural
changes use the full producer. Alias and shared-root dependencies, active
session observations, and elapsed-time fields participate in each refresh.
Registry identities use weak handles so a retained read root cannot keep a
retired session or terminal screen alive. Attention changes for known owners
use the same scoped publication; other board invalidations retain their full
refresh path. Layout reuse compares raw committed compaction policies alongside
workspace and project topology. The same settings capture serves the layout
check and the settings reply. Workspace detail refresh looks up affected owners
and aliases in the accepted detail index and the validated current ownership index. The
accepted detail index also locates elapsed-clock rows and obsolete conversation
variants. When current ownership evidence is unavailable, selection scans the
workspace registry. Fresh base rows and agent variants reuse matching JSON
subtrees. Workspace list rows with the same layout and saved session
timestamps keep their existing node.

Each incremental refresh validates the accepted owner layout against current
run, checkout, project, and conversation bindings. A compatible layout keeps
its dependency index. The refresh still discovers current active owners and
samples their native inputs. Project list capture reuses the workspace counts
and scratch conversation owners from the validated ownership structure. It
captures live conversation, task, and session fields on each publication.
The renderer and the input comparison share the session samples captured for
the same candidate. The accepted root retains roster, canonical history,
attention, run, and session inputs for reuse. Structural changes use the full
producer, and an owner with an unknown input or a missing creation clock still
gets rebuilt. Explicit, live, session-summary, state, and stat changes enter the
dirty set and follow the conversation and checkout dependencies. An owner leaving
the active set gets one cleanup refresh. Rows kept through an elapsed tick patch
working seconds from the saved start times using the candidate's clock. The
same update applies to board winners, workspace details, and the push states
for both winning and losing runs.

External checkout rows reuse their accepted source order while the scan inputs
and project layout match. Each publication still samples live tabs and attention.
Push facts likewise retain checkout subjects and entity membership on a
compatible capture and reconcile changed checkout, conversation, and terminal
IDs. A scan revision also covers age changes and vanished rows. An incompatible
capture rebuilds the indexes from current sources. Board item order retains
the producer order of equal anchors and splices changes by source slot. The
task index shares unchanged project slots, and the board reuses its ordered
array when those slots and the other items are unchanged.

The opt-in test verifier renders the retained rows again and compares their
wire fields except `working_time.seconds`, outside the publication work counts.

Each pending owner and its aliases carry a revision. Only an accepted
publication acknowledges its captured revisions. A second mark for the same
owner, a new sibling mark, or a rejected candidate leaves work for the next
flush. Aggregate candidates validate the cache and push facts they started
from as well as their sequence before the root swap. A later sequence cannot
replace an intervening sibling publication from a stale base. Disjoint chunks
and sparse observation changes keep their per-key checks.

Read-context writers recompute their changes on the latest accepted overlay
if another writer wins the compare-and-swap. All aliases of a reset still
publish together. Operations, address retention, and cold harness settings
preserve unrelated fields, including the project deletion fence. Persistence
and notifications stay outside the retry loop.

Within one candidate, an incremental board winner and its push state share the
same normalized branch wire row, keyed by owner and exact stat input. The raw
fold candidate remains separate, and losing owners retain their own push state.
This memo ends with the projection guard; full seeds keep their independent
construction. Observation scope installation still replaces every supplied run
input and updates lineage, but edits workspace membership only when the
workspace ID changes. Physical paths and other changed fields still install.

Within `StatusPump::observe`, attention persistence and dirty marks still
update immediately, while their wire projection joins the final owner
publication. Changed attention refreshes read metadata with that final
publication, using one fresh ownership capture after all later helpers have
finished. A `working_since` roster save keeps its independent committed
publication and admission update. Direct status APIs and end-of-stream handling
keep immediate attention publication. Context, reset and usage helpers keep
their existing save and failure behavior.
An individual provider working or turn-open transition also owes a state
notification after the final owner publication. This covers a stop after a
completion report already cleared the saved clock, even while a sibling keeps
the owner's aggregate attention working.

An RPC `thread.post` keeps its durable message publication and both attention
saves, but publishes the two human attention stamps together before returning
from its dispatch guard. The final owner delta includes every addressed and
canonical alias. A route error still publishes attention from any committed
prefix; a deferred job receives that publication before leaving the guard.
Successful interaction stamping retains its existing timing, including after
deferred completion. Direct and MCP posts keep immediate attention publication.
The temporary collection restores its state on unwind without publishing a
partially mutated candidate, and never spans external work or delivery drain.

Deferred status and RPC attention stamps retain revision-tagged notification
receipts for each affected owner and alias. Their ordinary early notices remain;
an accepted publication also emits fresh entity and board notices, so a flush
that consumed the early notices cannot leave subscribers on the old state.
Incremental candidates acknowledge only owners they refreshed, while a complete
candidate can acknowledge removed owners. Rejected or borrowed-owner candidates
retain their receipts, and an older accepted candidate cannot erase a newer
stamp. Notification receipts are independent of observation-capture receipts.

`read_view/shared_json.rs` composes immutable JSON leaves without caching a
materialized aggregate. Intake and push readers materialize their owned wire
answers after releasing the app guard. Historical receipt patches index exact
thread identities and replace only advancing leaves, updating cached row
fragments in the same atomic delta. Preparing or rejecting a candidate cannot
change the accepted fragments, and direct aggregate replacements invalidate
their reuse cache. Watched task observations retain unchanged payloads by `Arc`.
Every ten seconds snapshot maintenance takes an owned set of inputs, including
a persistent workspace map of shared rows, project and run identities, paths,
and task and review generations. Git HEAD, workspace capability and finish
checks, legacy alias discovery, parked-folder checks, path canonicalization
and review and task reads run after releasing the app guard. The installer
checks the captured workspace row identity, including edits that restored
the same value. Physical path and branch results carry revisions so a delayed
probe cannot replace a newer observation. Counts that merely aged out can be
served again without a walk (see [When counts are taken](#when-counts-are-taken)).
The per-pass HEAD cache shares a
checkout probe while preserving each run's recorded fallback branch.
Discovery also checks project registration and current reservations. Board
refresh schedules existing single-flight jobs from observed checkout paths.
Settled external scans and workspace summaries refresh periodically while a
live board subscription or a recent board or workspace snapshot read asks for
them. The ten-second interval for each scan or summary starts when its refresh
is claimed.
Periodic external scans and summaries share two workers, with at most one per
project. Initial fills and explicit checkout or Git refreshes can run without
board demand. Finish, reclaim and deletion still measure their own Git evidence.

External scans and exact-path updates order checkouts by newest HEAD commit
time, then canonical path, with undated commits last. The wire carries both
`head_committed_at` and the sampled `head_age_seconds`. Only the age is ignored
when deciding whether to notify the board. An age-only scan refreshes the
sample and scan TTL without advancing `changed_at` or publishing the board.
Clients can retain an older age until the next publication.

An exact-path update that changes only the sampled age quietly supersedes a
pending full scan, which may have seen an edit already undone. An identical
row leaves the scan in flight. Neither update extends the full scan TTL.

The first readable scan and the first failure in a sequence count as material
changes. Repeated failures retain readable rows and refresh the retry clock
without another board notice.
Recovery clears the failure timestamp and compares against the retained rows.
An identical or age-only recovery stays quiet.

Git settlement stamps each affected repository path and its observed aliases.
Capability, reopen and alias probes check these revisions because changing
HEAD can leave a Ready workspace row unchanged. A successful project scratch
repair records existence at a fresh revision before capturing finish eligibility.

When a parked folder returns, the worker loads its task counts and watched
rows alongside those of live projects. Only the matching registration revived
by that pass can receive them. Board notifications from revival and newly
observed checkout keys share the maintenance assembly. Each full capture
records the pending notification revision. An accepted publication delivers
the matching notification. A rejected or superseded capture leaves it pending.

The vanished-run sweep captures the project ID and registration generation
alongside the checkout, branch, base, repository and completed stages. Both
workers check each run's binding in memory as they reach it, since an earlier
fetch may delay later runs in the batch. They release the app guard before
probing the path or calling Git. For a still-missing checkout with completed
stages the second worker refreshes the upstream tracking ref once and judges
the commits from project refs alone. It never publishes a restored checkout.
Settlement repeats the identity and absence checks before archival, including
when a project has returned at its old ID and path. An inconclusive filesystem
probe leaves the run for a later sweep.

The guarded installation step applies validated changes, refreshes read
metadata even when no manifest changed, and captures row inputs and push
facts. The maintenance worker releases the guard to index, sort, join and
compare list fragments, then reacquires it for publication. A competing
aggregate can win during assembly. Rejection leaves dirty revisions pending.
Foreground saves retain their synchronous publication boundary. Live row
capture and lifecycle writes such as manifest updates and scratch repair
still need AppState while the individual owners migrate.

Each completed tick logs one `snapshot.maintenance.install` line after unlocking,
even for short holds. Its timestamp marks tick completion, after any publication.
The worker runs ticks serially at a ten-second interval and can catch up after
a stall. The `capture`, `install` and `publish` wall and thread CPU
totals exclude queueing, observation loads and off-lock assembly. The `apply`,
`metadata` and `projection` fields break down install. The `checks`, `swap`,
`drop` and `receipts` fields break down publication. The swap includes building
the next root and any cleanup inside the atomic operation. The guarded drop
phase retains root references for release after unlock, including the roots
from lost swaps. Retries of the main root swap accumulate in `checks`,
`swap` and `drop` with shared phase boundaries. On acceptance, `receipts`
includes `publish_scope_observations()` before notices. That work can rebuild
scope metadata and retry a separate read-context update.

For each clock, the install and publish totals already include their respective
subphases. Subtracting the subphase sum leaves the time between acquisition
and the first phase, and between the final phase and release. A deschedule
in either gap can increase the wall total alone. The separate `off_lock_drop`
field measures release of the retained roots and candidate delta (including
its row maps and receipts) on the same worker after unlock, outside the publish
total. An ineligible candidate also drops there. Full and incremental candidates are accepted
or rejected. A tick that could not capture a candidate reports
`mode=none outcome=skipped`.

Maintenance captures each project's task store key and
publication generation under AppState, then loads counts and watched-task
observations in one read-only SQLite transaction per project. The apply phase
installs both from a successful load only while the project is still registered
with the captured key and generation. Failed reads leave the accepted rows and
counts available for the next pass. Unchanged watched payloads retain their
shared identity. A subsequent delivery or parent edit copies a retained row
before changing it.

### Bridge memory diagnostics

On glibc Linux, the bridge lowers the default arena limit to 32 before starting
its worker threads when the CPU-derived limit exceeds 32. An explicit
`MALLOC_ARENA_MAX` or `glibc.malloc.arena_max` in `GLIBC_TUNABLES` takes precedence.

Periodic watched-task maintenance retains only the comment fields needed by
inbox rows. It reuses those fields while the SQLite comment revision stays the
same. Inserts, edits and deletions advance that revision in the same
transaction. Each pass still reads task and event changes and resolves live
actor labels when it installs the rows. Task detail reads canonical comments.


Every ten minutes the daemon's `bridge-memory` thread writes a
`bridge_memory` line with a UTC timestamp and numeric process and collection
measurements.
On Linux, `VmRSS`, `RssAnon` and `VmSwap` come from `/proc/self/status`.
Anonymous RSS is a cheap proxy for private residency. It excludes private
file-backed pages and lacks the precision of a page-table walk.
SQLite reports its current process-wide allocated bytes. The sampler loads
immutable read, scope and terminal snapshots and counts their entries and
stored item totals.
The published history inline byte count covers the
current treap nodes and item structures and excludes owned strings,
allocator overhead and older published snapshots.

Mutable app, delivery and carrier counters use try-locks and copy lengths.
Procfs, SQLite statistics, allocator statistics and log formatting all run
with those guards released. `app_counts_available=0` means the app counts
were skipped. Other unavailable fields are omitted. The worker exits when
its daemon handle is dropped.

On GNU/Linux the resolved dev channel also samples `mallinfo2` ten minutes
after startup and at each hour of uptime. It logs arena bytes in use, arena
bytes free, directly mapped bytes and the duration in microseconds. The sampled
arena counters can include cached blocks treated as in use by the allocator.
The allocator takes arena mutexes in turn, so the hourly cadence limits how
often the call can delay allocations. The production channel and other
platforms omit allocator fields.

### Liveness and signaling

`DedicatedRuntime::liveness()` (`bridge/src/liveness.rs`) is a small, separate
tokio runtime whose threads are named `bridge-live`. Nothing on it may take the
app lock. `run_daemon` in `bridge/src/main.rs` puts three things on it: the
relay socket, the presence reporter, and the WebRTC peer factory. That way a
busy app lock cannot starve the relay connection, the heartbeat or negotiation.

`DedicatedRuntime::push()` (`bridge-push`) carries what the bridge pushes to
its clients, which is CPU rather than waiting: the change bus's flusher (a frame
serialized and encrypted per subscriber per window) and every terminal's byte
pump (a vt100 parse per chunk, a frame per attached client every 10 ms).
`AppState::with_push_runtime` hands it to the flusher and, through the session
registry, to each tab's `TabPumps`. With none set (the tests) both run on the
runtime that starts them.

- **Presence** (`bridge/src/presence.rs`): a device-signed heartbeat to
  skriftapp's `/api/devices/heartbeat` every 30 s (`HEARTBEAT_INTERVAL`), sent
  while the relay socket is authenticated (`bridge/src/reachability.rs`) or a
  WebRTC peer is held. Holding a peer never marks the device as reachable in
  `Reachability`, but the api counts every accepted beat, so while only the
  relay is down the account's device list still shows the device as Online.
  `Reachability` is a watch channel, and the beat also goes out the moment the
  socket becomes authenticated, so a just-started or reconnected bridge is
  online within a second rather than an interval (#321).
- **Device authority** (`bridge/src/device_authority.rs`): one state shared by
  the heartbeat, which reports each answer to it, and `SessionPeers`, which acts
  on it (#1929). The api's exact refusal, a 401 whose detail is
  `heartbeat not authorized` (`bridge/tests/fixtures/heartbeat_refusal.txt`,
  read by both test suites), ends every peer at once: the device was revoked, or
  its account disabled or removed. Legacy peers still end after one hour
  (`LONGEST_UNCONFIRMED`) without an accepted beat. A peer with a sign-in
  handle survives issuer silence, even past that hour.
- **Sign-in authority** (#897). The first sealed `rtc.offer` pins the opaque
  handle or the legacy choice for this opening. The bridge independently
  signs a POST to `/api/rtc/session` at registration and every 30 seconds
  after each response. This check continues with the app asleep or the relay
  gone. A complete 200 response with `active: false` invalidates matching
  openings, including pending answers, and closes their peers and voice.
  An outage can leave a removed device or signed-out client using an existing
  direct connection until the issuer answers. The next explicit refusal ends
  access. TURN renewal separately needs a successful mint.
- **Signaling**: the `rtc_offer`, `rtc_ice` and `rtc_close` handlers in
  `bridge/src/app/rtc.rs`. The ICE policy is `bridge/src/rtc/policy.rs`, set by
  `BRIDGE_ICE_POLICY`, `BRIDGE_ICE_RELAY_MIN_WAIT_MS` and `BRIDGE_ICE_INTERFACES`.
  Large messages are split and reassembled by `bridge/src/rtc/chunk.rs`.

### REST and Application SSE

`bridge/src/http/runtime.rs` mounts the account-authenticated bridge service
on both HTTPS paths. Signed registration and discovery at the approving
issuer bind a paired device to the exact endpoint. The client sends an opaque
device bearer over HTTPS. The bridge verifies it with its approving issuer
and uses the verified family and endpoint epochs to fence admission and
output (`http/discovery.rs`, `http/auth.rs` under `bridge/src/`).

`POST /v1/sessions` requires a successful issuer check, negotiates the wire
version and returns an Opening, greeting and mounted operation IDs. Browser
and desktop clients send `PATCH /v1/sessions/{session_id}` roughly every
20 seconds with jitter. Each PATCH checks with the issuer, keeping the same
Opening and generation. A new bearer replaces the previous one only after
verification. An expired Opening stays ended. `DELETE` retires it.

During an issuer outage (#963), a timely PATCH with the exact credential
already verified for this live Opening can continue it for another 30 seconds.
Both tunnel and Direct HTTPS keep serving requests and streams, even across
bearer expiry. Only that Opening can use this authority. The client keeps
trying to rotate the bearer, and every renewal still contacts the issuer.
This trades prompt revocation during an outage for availability. A signed-out
client, removed device or blocked account can retain an existing session
until the issuer answers. An explicit refusal fences access immediately.
Local shutdown, endpoint replacement and missed renewal deadlines still end
access. Neither an outage nor a saved address authorizes a new session.

Explicit REST resources use
`X-Build-Session` and the shared reply frame, including for journaled writes.
The catalogue and generated resource contract live under
[`http/routes/`](bridge/src/http/routes/README.md).

`POST /v1/subscriptions` issues one Application handle for that Opening.
The client uses `X-Build-Subscription` to replace the last-issued handle or
to bind a resource request to the current stream. The one-use events GET
first sends `event: hello` with `durable: false`, then wraps shared pushes
in `event: event` with their original JSON `type`. The heartbeat is the
comment `: keepalive` followed by two line feeds every 15 s. There are no
durable event IDs. `Last-Event-ID` returns `400 cursor_unsupported`, and
reconnection refreshes current state with the client sync and epoch fences.
`http/sse_stream.rs` and `http/listener.rs` recheck local authority every
25 ms while idle or waiting for output. A stalled write is cut at 10 s.

Each routed session POST produces one `http_session_open` log line. It records
verification, the two capacity checks together, POST completion, subscription,
SSE startup, explicit greeting and the first other resource frame. Each
observed stage has a duration in milliseconds. Later requests also have
arrival offsets from the POST (`_at_ms`). SSE startup ends when the server
offers the first event to Hyper. Browser receipt is outside this measurement.
Only authenticated requests matched to the opening contribute later stages.
The method comes from the resource manifest. The record omits identifiers,
headers and bodies.

The line is emitted on the first non-greeting resource result, refusal,
cancellation, retirement or shutdown. A failed greeting can be retried
within the same opening. The record retains the latest greeting timing and
result, the number of attempts and the first failure category. A reaper pass reports incomplete mounted openings
after 30 seconds without closing them. A dash means the stage was unseen,
and `pending` marks one still in progress.

HEAD returns an empty 405 with `Allow: GET` before Opening lookup. A
second GET on a consumed handle returns 409 while the original stream
can still deliver events. See the
[lifecycle contract](planning/v2/bridge-http-905/PROPOSAL.md) and
[#977 acceptance evidence](scripts/bridge-http-qualification/CROSS_TRANSPORT.md).

### HTTP ingress admission

The HTTP verifier caches bearer digests and short-lived hosted evidence. It
reserves 16 of 64 waiter and lookup-job slots and three of eight concurrent
issuer lookups for established credentials and live-Opening renewals. A
previously verified digest can qualify while its exact verified binding has a
live Opening. An Opening can have two renewal attempts in flight, including
issuer work that outlives its request. The outage exception above keeps
the same binding, scopes and local revocation checks. It never extends the
verifier's reusable cached evidence or authorizes a rotated bearer.

A resource call refused with 429 `overloaded`, by its buffer admission or by
the verifier's, writes one bridge log line
(`http/runtime/admission.rs`):
`http_admission_refused method=<method> limit=<limit> waited_ms=<n>`. The
method is the RPC method, such as `thread.attach`. For a large call whose wait
ran out, the limit is the one it last found in its way:
`session_large_call` when its own opening had a large call running,
`bridge_large_calls` when two were running on the bridge, and `bulk_bytes`
when the running call left too little of the bulk pool. A call that found all
three free and an earlier call still waiting for its turn names that call:
`session_large_call` for one on its own opening, `bridge_large_calls` for one
on another. The limit is `session_waiters` or `bridge_waiters` for a call refused
because too many were waiting, and `session_bytes`, `family_bytes` or
`total_bytes` for a byte pool. A verifier refusal has `method=-` and
`limit=authorization`. The first refusal of a method at a limit is written at
once. Repeats are written once per ten seconds, each ending with the count of
those not written (`(+3 alike in the last 10s)`). The line names no session,
family, account or path. A call that left the line
because its client disconnected is not a refusal and writes nothing.

Personal listeners use the accepted socket peer. The dedicated hosted loopback
listener uses a single valid `CF-Connecting-IP` from the connector and falls
back to the socket peer for missing or invalid values. Bearer and discovery
source budgets share prefix accounting. IPv4-mapped addresses use IPv4
buckets. IPv4 sources are individual addresses within /24 prefixes. IPv6
sources are /64s within /48 sites and /32 prefixes. Each table allocates one
slot per wide prefix and tracks narrower shares inside that slot.

| Budget | Window | Per source | Per IPv6 /48 | Per IPv6 /32 or IPv4 /24 | Active wide prefixes |
| --- | --- | ---: | ---: | ---: | ---: |
| Unknown bearer | 10 seconds, fixed | 16 | 32 | 64 | 1,024 |
| Discovery request | 60 seconds, rolling | 10 | 20 | 40 | 1,024 |
| Discovery signing | 60 seconds, rolling | 4 | 4 | 4 | 128 |

Discovery charges the request budget before reading the bounded body and the
signing budget after schema and replay checks. The 128 signing slots can spend
at most 512 attempts within a minute. The device cap is 600 attempts per minute.
A fresh wide prefix needs an available slot. Each active wide prefix occupies
one slot regardless of its narrower shares.

The configured CORS allowlist uses canonical HTTPS origins. Browser requests
must match the serialized origin exactly. Personal endpoint policy stores the
canonical list. A legacy record containing aliases can register a new endpoint
epoch on its first startup with this policy.

See the [verifier admission](bridge/src/http/auth/admission.rs),
[renewal handler](bridge/src/http/runtime/renewal.rs),
[client attribution](bridge/src/http/listener/client_source.rs),
[discovery limits](bridge/src/http/discovery_limits.rs) and
[CORS policy](bridge/src/http/policy.rs).

### Terminal WebSockets

The bridge's HTTP/1.1 listener owns the socket through Hyper's upgrade and
the Tungstenite session. The default HTTP runtime serves
`POST /v1/terminal-tickets` and `GET /v1/terminal` with Upgrade. Opening
POST and PATCH advertise the v1 WSS descriptor and retain
`"terminal":"webrtc"` for older clients.

The ticket POST requires a verified owner bearer with `bridge:read` and
`bridge:write`, the `X-Build-Session` header and the current
`opening_generation`. A valid owner-approved URL grant with both scopes
authorizes interactive shells. The registry stores a digest of the
single-use ticket and binds it to the exact Opening allocation and
generation, issuer, account, device, family, bridge HTTPS authority,
endpoint and authorization epochs,
credential proof, initiating Origin and expected Terminal binding predecessor
(including its closed record). A ticket expires at the earlier of 15 seconds
and the proof deadline. The limits are one pending ticket per Opening, eight
per family and 128 globally, with a per-family burst of eight and one refill
per second. Issuing again replaces the pending ticket for that Opening.

Both routes require the configured Host and one explicit, allowlisted HTTPS
Origin. The upgrade checks Origin before handshake syntax and redemption, and
requires the same Origin that minted the ticket. The client offers
`build.term.v1` and `ticket.<token>` as subprotocols. The server selects only
`build.term.v1`. The ticket authenticates the upgrade. On personal HTTPS,
TLS protects the connection to the configured TLS endpoint. On hosted HTTPS,
Cloudflare terminates TLS and can read the upgrade ticket and terminal
traffic. The browser uses a different hostname from the hosted app even when
the ports differ, keeping the app cookie out of the handshake. The hosted CSP
allows exact HTTPS and WSS authorities for eligible endpoints and the live
initiating discovery candidate. See the
[route contract](bridge/src/http/routes/README.md#terminal-websocket)
and [terminal security checklist](<planning/v2/Terminal WebSocket Security Checklist.md>).

Redemption checks capacity before spending the ticket and compares and
replaces the exact predecessor. A capacity refusal leaves the ticket
unspent. If the listener begins stopping between redemption and upgrade
acceptance, acceptance can return 503 after the spend. The next connection
needs a new ticket. The listener permits 16 held terminal sockets, eight
per credential family and one current Terminal binding per Opening.
Superseded sockets count until physical I/O drops. Terminals retain their
permits under the listener's 128-socket cap and use a separate binding from
Application SSE.

Each binary WebSocket message carries one UTF-8 JSON envelope with the
existing reply, cursor and base64 PTY fields. Client messages cap at 128 KiB
across fragments, with 64 KiB of decoded input per call. The allowlist is
`term.create`, `term.attach`, `term.input`, `term.resize`, `term.ack`,
`term.close`, `agent.attach` and `ping`. Output uses `term.output`,
`term.reset` and `term.closed`, with WSS-only attachment controls. Each
call captures the current proof and exact Terminal binding before invoking
shared execution. Input, resize and ACK also require an active interest on
that socket for the current terminal ID. See
[the shared execution contract](docs/shared-execution-api.md#terminal-websocket-adapter).

Each socket permits eight outstanding calls, 64 active or pending interests
and a 128-item, 2 MiB ordinary outbound budget with eight items and 8 KiB
reserved for controls. Ordinary outbound messages cap at 1 MiB. Successful
shell and agent attach replies and resets can use up to 12 MiB with at most
64 KiB of JSON metadata. The writer serializes messages, flushing each
fragment of up to 256 KiB. Snapshot work reserves one of two 80 MiB bridge
slots and the Opening's single slot together before capture, holding them
through final flush or I/O drop. The 224 MiB adapter allowance accounts for
the snapshot slots and sixteen 4 MiB sockets. Screen model, TLS and kernel
memory have separate costs.

Terminal credit follows the attachment's PTY byte cursor starting at its
snapshot. WSS rejects ACKs above the last flushed cursor. An interest over
its 1 MiB unacknowledged window pauses independently of siblings and REST/SSE.
An ACK through its last delivered cursor schedules a fresh reset and resumes
live output. Missing ACKs alone never cause a socket timeout.

The listener cuts a pending WSS write or flush after 10 continuous seconds
without TCP write progress below TLS. Bytes accepted by TCP reset this
timer even when the TLS operation stays pending. A pending tracked TCP
write can also try a direct nonblocking send, subject to Tokio's cooperative
budget. The snapshot deadline is independent. It starts at grant and covers
encoding and final flush, with a budget of
`min(192 s, max(30 s, ceil(encoded bytes / 65,536) s))`. The 192-second
ceiling applies before the encoded size is known. A partial write can reset
the stall timer and leaves the snapshot deadline fixed. A slot waiter holds
neither slot and expires after 10 seconds with pane-local, retryable
`snapshot_busy`. That refusal is sent or queued ahead of the next snapshot
for the same Opening.

The following Close codes apply while output authority and the wire permit
a Close frame.

| Code | Cause |
| --- | --- |
| 1000 | The last attachment on the socket detaches. |
| 1002, 1003, 1007 | Invalid protocol or envelope, text where binary is required, or invalid UTF-8, respectively. |
| 1009 | An inbound aggregate or ordinary outbound message exceeds its cap. |
| 1011 | The writer cannot reserve or queue actual output, or encounters an internal delivery failure. |
| 4008 `snapshot_write_timeout` | The absolute snapshot deadline expires. |

Snapshot timeout releases its slots immediately and attempts the 4008 Close
only at a writable frame boundary. The Opening records the reason so the
next automatic ticket POST returns 409 `snapshot_write_timeout` even if
the client sees an abnormal close (1006). A physical stall or retired
authority can end I/O without a Close frame. Pane-local snapshot errors use
a correlated refusal or `attachment_error` and release the affected interest.

A verified Opening PATCH can extend a still-live terminal proof only when
the exact credential and scopes match. Rotation requires a new ticket and
socket. Scope loss, expiry, observed revocation, Opening retirement and
replacement fence input, queued effects and output, including writes and
flushes below the WebSocket codec. A socket close releases attachments and
waiters while launched processes keep running. Update drain stops admission,
invalidates pending tickets, fences pending and active upgrades, and joins
or aborts their listener tasks within the existing five-second teardown.
Recovery after restart requires fresh verification and a new Opening.

### Experimental Voice WebSocket

A bridge on either channel mounts one voice registry and one conversation slot.
It reads the channel state root's private `voice.d/` directory and independently
accepts the original owner-only `voice.json` for the reserved legacy entry.
New channel state directories are created with owner-only permissions. Startup
removes all group and other access from an existing channel state root
when it is a real directory owned by the bridge user. Parent directories and
provider-owned paths keep their own permissions. Pairing repeats the state root
check before saving an identity. A custom identity directory keeps its existing
permissions and logs a warning if other accounts can write there. Voice debug
logging identifies the directory that failed its path checks when it cannot
open its storage.
The bridge rescans every five seconds and before listing or admitting a service.
Invalid registrations are reported with a generic warning. Each entry names a
fixed loopback port or a Unix socket. Before each probe and session the bridge
checks that a socket and its folder belong to its account and are private, then
verifies the connected peer's UID. Programs under the same account can still
open it. A list reports names, opaque bindings and readiness observations.
Checked discovery has a three-second total budget and runs at most two
one-second probes at a time. It returns completed observations alongside the
last known state of the remaining services. Start checks the selected provider
independently within its five-second setup budget. A refused registration
invalidates admission while preserving its saved binding until the bridge
observes removal or a valid endpoint change. A binding store fault preserves
unchanged bindings already known to the running bridge. A new or changed
service becomes selectable by binding after its association is saved.

Directory registrations choose `edgeinstant` or `build` explicitly. The adapter
is part of the binding identity even when both programs use the same address.
`voice-bindings.json` keeps the original EdgeInstant grammar. Build v1 bindings
live in a separate private document. The bridge retires an association before
publishing its replacement under the other adapter.

Before saving Build v1 associations, the bridge marks the EdgeInstant document
with trailing JSON whitespace. An older bridge reads the document normally and
omits the marker when it replaces the file. A missing marker leaves downgrade
history uncertain even if the rows match. The bridge durably clears the prior
v1 bindings before publishing a new marker or issuing replacement bindings.
For a v1 adapter switch, endpoint change or confirmed removal, the bridge first
removes the marker. It publishes a fresh marker only after the retirement is
durable. An interrupted retirement leaves the next process with uncertain history.
If removing the marker fails, the bridge attempts to persist the retirement
directly and withholds replacement bindings until it can verify the history.

`voice/service_v1.rs` speaks the [local voice service contract](voice-service/README.md).
It requires a bounded readiness document with major 1, the exact
`build.voice.service.v1` subprotocol and the exact `session.updated` echo before
the app sees `session.created`. The app and bridge opt into service options with
`voice.service_options.v1` and a supplied tool array, which can be empty. The
bridge selects from the readiness and socket offers. It reports selected options
to the app and keeps speech-only sessions compatible with earlier clients.
One five-second deadline covers readiness, upgrade and negotiation. A stalled
offer or echo after upgrade receives a bounded WebSocket Close with code 1011.
The app gates options per service. Older apps see a Build service as incompatible,
including when reading a cached list. Ticket, peer and desktop frames retain the
same Build voice protocol.

The v1 microphone starts closed. A close finishes delivered input and sends
no silence. Lost input produces a gap at the current delivered offset. Playback
cuts name one turn, leave other turns queued, and acknowledge only a contiguous
rendered prefix. The bridge caps the receipt at its first dropped sample.
Hold retires all output while input still follows the mic gate.

For tool-enabled v1 sessions the bridge sends the latest delivered app capture
position with each turn. A proposal while the mic is open waits for the next
input block or gate to check for loss across the open boundary. The bridge
records loss for the affected request. The app binds each fresh turn to the
sound it captured and the current permission revision. A continuation keeps
its original request and a clean next request needs no quiet interval. An
update alone has no capture receipt. User sound after a dropped update can
own the next turn. Service speech reports have no permission authority.
A pure cut leaves earlier proposals pending.
Withdrawal, Hold, expiry, cancellation and Stop retire the relevant calls.
An overflow notice for a superseded tool round leaves the newer turn alone.

The Opening advertises Voice WSS and `voice.services.v1` only to an interactive
owner with read and write scopes. An empty registry still advertises discovery.
The legacy descriptor and `voice.duplex.v1` require a valid `voice.json`. A
dedicated one-use ticket binds the credential, Opening, initiating Origin
and the selected service generation. An omitted selection uses that Opening's
original legacy offer. The bridge rechecks the generation on takeover and
redemption, then reserves the voice socket and model slot before spending the
ticket. Replacing or removing the registered destination retires the session.
The stream follows a freshly verified rotation of the same identity with both
scopes. Revocation, Stop, and Opening retirement end the stream. When the
owner moves voice to another device, the bridge closes the old socket with
code 4001, `taken_over`, so that device can say why voice ended.
Voice tool negotiation uses `voice.tools.v1`. The client can include a
bounded tool schema in the ticket request. The provider confirms that exact
schema before the bridge accepts audio. Tool calls carry complete arguments,
a call ID, and a 12-second browser work budget. The budget pauses while the
user reads or types in a confirmation. EdgeIn tool sessions request and verify
a 300-second provider timeout. The bridge retires its call ID after 295 seconds
or on cancellation, and forwards at most one final result for each live call.
The SPA checks saved permissions before dispatch.

A voice program can offer to do some things itself, in `build` of its
`session.created` (`voice/abilities.rs`). The bridge repeats the ones it knows in
`build` of its first `session.update`. A program that hears nothing back, or says
nothing, gets the older behaviour described in this section. EdgeIn says nothing.

- `owns_calls`: the program decides when its calls are no longer wanted. Cutting
  its words short, by talking over them or because the program itself stops them,
  leaves the calls open, so a noise can't take an approval off the screen. The
  program withdraws a call with `edgeinstant.function_calls.cancelled`. Hold, the
  time limit, `build.end_turn` and the end of the session still cancel open
  calls, whatever the program said.
- `input_gate`: the program gets `{"type": "edgeinstant.input.gate", "open": …}`
  when the user opens or closes the microphone, before the silence that follows.
- `approvals`: the program gets `{"type": "edgeinstant.approvals", "waiting": […]}`
  with the IDs of all its calls that wait for the user on the screen, each time
  that changes. It hears nothing about calls from an app that doesn't tell.

The SPA answers a withdrawn call that asked for a change once, with how it ended:
the real result if it was already on its way, `unknown` if nobody can tell, or an
error if nothing was sent (`toolDispatch.js`). A call that has already answered
sends nothing more. The bridge passes that answer on to a program that owns its
calls and ignores it otherwise.

The bridge tells the model what Build is before anyone speaks:
`voice/edgeinstant/instructions.rs` says what a device, environment, project,
workspace, task and agent are and how they nest, to act on IDs from results and
to ask when it cannot tell what is meant. These replace the model's own
instructions, so they also say how to speak.

`voice.context.v1` lets the browser add the names that belong to this user. It
sends one `build.context` frame straight after `session.created`:
`{devices: [{name, environments: [{name, projects}], projects?}], complete}`, at
most 2,048 bytes as the model gets it, with each `<` counted as the six bytes it
is escaped to, and each name at most 64 bytes with no control characters. The
bridge refuses anything else in it, a second one, and one sent after audio or a
spoken update. It adds the map to the instructions as JSON, headed as names only.
`voiceAgent/startingMap.js` builds it from the cache, from devices voice may
use, and only when Look things up is Always. `complete` is false when a device's
projects were not loaded or some did not fit; projects are dropped first. The map
stays as it was at Start, and the tools give current details. A bridge without
the capability gets no map, and an app that sends none still gets the explanation.

`voice.notices.v1` lets the bridge send frames that an earlier page doesn't know:
`build.speech_ignored`, `build.speech_resumed` and `build.results_too_long`. Such
a page would end voice when it got one. So the page sends one `build.notices`
frame straight after `session.created`, and only if the bridge offers this. Until
that frame comes, the bridge leaves the notices out. An earlier page keeps voice,
and speech the model ignored gets silence, as before. That is also so for hold to
talk: the page sends the same frames for it as for an open microphone that is
muted and unmuted, so the bridge could not answer one without answering the
other. The capability also covers `build.answer` and `build.end_turn`, which an
earlier bridge would end voice on, so the page never sends it either.

`voice.approvals.v1` lets the page say which calls wait for the user on the
screen, so that voice can tell "you have to approve it" from "it is still being
done" (#2129). The page sends `{kind: "build.approvals", waiting}` with an empty
list straight after `session.created`, which says that this page tells, and then
the whole list each time a permission question opens or closes. A call leaves the
list before its result is sent. It holds call IDs only, at most eight, and not
how the user answered. Nothing depends on it: the bridge passes it to a voice
program that claimed `approvals` and changes nothing itself, and only the page
can answer a permission question. A bridge without the capability gets no such
frame, and a Build voice service is neither sent nor told it.

The model's vocabulary has markers such as `<|im_end|>`, and its server reads them
wherever they appear in text. Every one starts with `<`, so the bridge escapes `<`
in the map and in tool results, which are both JSON.

A tool result is at most 4,096 bytes. The bridge asks the provider for 4,096
result tokens in a turn (its default is 1,024) and checks that it agreed. A list
holds as many rows as fit, always with `total`, and says when some are left out
(`listAnswers.js`). An empty list says what was searched, so that words looked for
in titles are not taken for a status with nothing in it. `list_environments`,
`list_projects`, `list_workspaces`, `list_agents`, `find_tasks`, `list_requests`
and `navigate` can be narrowed by the device, environment or project they are in
(`placeFilters.js`), and every row names the ones it lives in (`voiceRows.js`). A
place that matches nothing is refused, never ignored. Arguments a tool cannot
take are refused with the name of each one and what is wrong with it, without
the value (`toolDefinitions.js`).

Those 4,096 tokens are for all the results of one reply together, and a model can
make eight calls in one. The answers of a reply therefore share 4,096 bytes, with
32 for whatever marks one off from the next (`replyRoom.js`). A token is never
less than a byte, so that fits in any script without counting tokens. What a
change came to, refusals and other short answers (480 bytes, an eighth) are given
whole and at once. Longer lookups wait until 150 ms after the reply's last call,
and until its other calls are answered or ask the user something on screen. They
then share what is left, and each says what it left out. A lookup on its own has
all the room. Waiting loses no time: the provider uses no result before it has
them all.

If the provider still finds the results too long, for the reply or for the whole
conversation, it drops the turn (`tool_result_too_large`) and keeps the session.
So does the bridge. It sends an app that takes notices
`{"kind": "build.results_too_long"}` without the provider's words, and the app shows and speaks the reason and that voice is
still on. Any other provider error still ends the session.

Rows and choices carry an `id` such as `agent-k7p2`, and every tool that takes a
target accepts it. `targetIds.js` draws them at random, never reuses one and
keeps them for the whole voice session, so names and messages cannot contain a
working one except by copying it from a result. Using one still checks that
the target exists, is in scope and is permitted, and an ID whose target is gone
says so. A full name works when exactly one thing has it. If nothing has the whole
name, a full name also works with its own project or device around it, such as
"Garden Tool finder" or "Tool finder on Goblin". Every other word has to be the
target's kind or a joining word, each place counts once, and any doubt means no
match. Part of a place's name is enough unless it is a number, a single letter or
the whole name of another project, device, environment or workspace. Another
project's or device's whole name in what was said means no match, archived ones
included, and several matches are ambiguous. For a name that nothing has,
`nearNames` in `resolve.js` picks at most five of the closest, which a refusal
gives as `choices` and an empty search as `closest`, apart from its `rows`. They are only offered: voice never acts on one or opens it. That takes
the user's press, or another call with its ID or exact name. `get_context` counts
the tasks waiting on the user and names as many of them as fit, as
`waiting_tasks`. Where every device keeps alerts it also counts the requests
(`requests_waiting_on_user`), and names the agents asking in their own chats, as
`waiting_agents`.

`get_context` also says what stands on the screen, from what the app holds, with
no request to a device. `screen.js` gives `chat_panel` (an agent's chat, a task's
chat or the project thread), `workspace_area` (the page by the name the user sees,
what it belongs to, and the open file, commit or revision) and `in_front`: a
phone shows one of the two, and the other is `open_behind`. A new route needs a
row in its `PAGES` table. When the user goes elsewhere before the answer is given,
`screenLookup.js` looks again, at most three times in all, where any other call is
refused. `screenQuestions.js` lists the open asks drawn there as
`questions_on_screen`: at most five, newest first. Only what the user can see
counts: the card the alert panel shows while it is unfolded, a message or comment
in view, or a row under Needs you. A bubble alone never counts.
The panel's other cards and a folded panel are only part of
`requests_waiting_on_user`. Whatever draws an alert's words marks the element
that holds only them, not the row or card around it, with the alert's ID.
`alertsDrawn.js` finds every mark in sight in one look at a pane, so a new way
to show alerts needs only the mark. Voice's
answer is made from what is asked and drawn when it is given, after any approval
and any wait for room, and only the questions in it count as told. The questions
come before the tasks waiting elsewhere, up to 2 KiB together. One over that, or
too long to be given whole anywhere else, is cut and marked `request_cut`, while
its options always come whole. A place on a device that `shareAcrossDevices`
keeps back is only `{ hidden: true }`, and its questions are left out. Where a
bridge keeps no alerts the field is missing, because knowing would take a
request. Being told of a question neither answers it nor marks it as read, and
one the user has not had time to hear is still refused as `request_not_heard`.
File contents, terminal output and diffs are never part of the answer. The page
shows no “Looked up” notice for it (`reportDone: false`), because voice reads it
before each request. Its permission is that of any other lookup.

`send_instruction`
needs `agent`; the value `this agent` means the chat that was open while the user
was speaking. If the open chat changed between then and the call, nothing is sent
and the model is told to ask which of the two is meant (`open_chat_changed`). The
preview names the agent, project and device, and a sent message reports where it
went. The open project follows the same rule: a call that names no project, or
says `this project`, does nothing once the project on screen has changed since the
user began speaking (`open_project_changed`). `create_task` reports the project
and device a task was filed in as `filed_in`, and says when a task was filed
without a description. A saved draft or an unknown result
names them as `project` and `device`, because nothing is known to be filed.

`change_task_status` moves one `task`, or every task of a project that fits a
`status` and an `agent`. The model gives only that description.
`statusChange.js` works out the tasks, so the model can't add one. A number or
title without a project means the project on screen, or the user's only one.
Otherwise the user is asked which project, and also when another project has a
task of that title. The names in `resolve.js` are matched more loosely than a
change allows, so `taskWords.js` works out what the words for one task can mean:
a number, a project's whole name and a number, a task's whole title, or words
such as "this task" that only point. The whole value has to read one of these
ways. No word is ever taken out of it to make it fit, because what is left could
be another task's name. `oneTask.js` collects the tasks that all these readings
lead to. One is changed, several are a question, and near names are only
offered. The task on screen is collected in the same way, so "open task" is a
question while another task is called "Open". A number alone is only ever a
task's number, never a title. A number after a "#" binds, wherever it stands:
no task of another number is taken, whichever way it was found. Every project
that the words can mean has its list read, and nothing is changed while one of
them can't be. Only a separate `project` rules the others out. Whatever was said
of the task must still be true when it is sent. Voice looks through the
tasks of 120 projects at once, among them the one on screen and the one that was
named. With more projects than that, a title needs its project. The app then
reads that project's whole list from its device (`wholeTaskList.js`), because
the cached list may be old or hold only some of the tasks. When that read fails,
nothing is changed.

All parts of a description are needed (`project` may be left out with a single
agent), because one left out would fit more tasks than the user meant. A model
whose user really named none says `unfinished` or `anyone`. Under Ask one dialog
lists every task with its status now. `taskMoves.js` decides for each task, just
before it is sent, whether it may still be sent.

The set of tasks is fixed once the list was read. When that is over two seconds
old, and always after an approval, each task is read again on its own
(`tasks.lookup`, or `tasks.get` on an older bridge) and sent straight after. A
task is left alone when it can't be read within two seconds, when it no longer
fits what the user said, when it was found by a title it no longer has, or when
it was approved and its title or status is no longer the one shown. Tasks go
through the board's own move (`taskStatusMove.js`), four at a time. The request
remembers every task it has sent to a status, so a repeated or overlapping call
sends only the others. That call counts a task it waits for as sent, so running
out of time never reads as nothing done. Neither does a call with the same
arguments that runs out of time before it found its task. One with an unknown
outcome is tried again only when the user asks again.

The answer counts tasks as `changed`, `already_there`, `failed` and `unknown`,
and names the last two first when there isn't room for all. Tasks are named only
where voice may look things up without asking, and while their device is shared.
Otherwise the answer has counts and general reasons, and never the bridge's own
words, which may hold a title. An answer can wait for its room or for other
calls, so which of the two the model gets is settled when it is delivered
(`delivery.js`). A refusal's reason goes the same way: once a device it is about
isn't shared any more, the model hears the same error with a general reason,
which names no agent, project or device. `changed` needs the bridge's answer to show the new status. An
older bridge reopens a closed task first: the move goes on only when its answer
has the task's status and shows it open, and the answer still says it was
reopened when the move then fails. "This task" follows the rule for the open
project (`open_task_changed`), and "it" never means the task on screen.

`assign_task` gives one `task` to one `agent` through the board's own
`tasks.assign`, which also starts the agent. `taskAssign.js` finds the task as
`change_task_status` does and the agent as `send_instruction` does, but only
among the agents of the task's project. An agent of another project is refused by
name (`agent_in_other_project`). The dialog says that the agent starts work
right away, or once the tasks this one waits for are finished, and who has the
task now. The task is read again just before it is sent. It is left alone when
its title, status, assignee or that wait is no longer what was shown. A task
that the agent already has is `already_assigned` and isn't sent, because sending
it would start the agent again. `starts` in the answer is `now`, or says when.
Voice can't take a task away from an agent without giving it to another one.

`speechClock.js` says when the user began speaking. After an answer or a lookup,
the start moves only once 500 ms of new speech has been heard, counting pauses
shorter than 500 ms as part of it. Until then the older start stands, so a single
noise after a page change cannot make the new page look like the one that was
meant. A push-to-talk press moves nothing by itself either: once real speech
follows it, the start is the press. `openHistory.js` remembers which chat,
project, task and workspace were open when, and `whileSpeaking.js` tells
`get_context` of every kind that changed since that start:
`agents_open_while_user_spoke`, and the same for `projects`, `tasks` and
`workspaces`. Each list is in the order they were open, oldest first, and one the
user went back to is in it twice. It holds the first and the latest three, or
fewer where there is little room. `nothing_open_when_user_began` and
`nothing_open_now` name the changed kinds of which nothing was open. One that
voice may not see is only left out. These lists refuse nothing: only "this
agent", "this project" and a change of "this task" are asked about.

A model can repeat a call without end, so `requestLimits.js` bounds what one
request may do (`REQUEST_LIMITS`). A request lasts from the user speaking (500 ms
of new speech, as `speechClock.js` counts it), pressing to talk or pressing **Answer** until they next
do. Once a request was stopped, 200 ms starts the next one (a reply of about 300 ms),
because the user was just told to ask again and may only say "yes". A click is too short.
A cough may start one, which then has the same limits. Such a short sound does
not move the start of speech above, so a page opened since is still noticed. A
spoken update, Mute, Hold or an approval on screen does not start a request. It
allows:

- Three refused tries in a row: the first and two corrections. Calls the model
  makes together are one try, and one that works starts the count again.
  Declining, Hold and an interruption don't count, nor does the first time the
  user has to settle something, such as which of two names was meant.
- Each change once. `create_task`, `change_task_status`, `assign_task`,
  `send_instruction`, `answer_request` and `submit_verdict` with the same target and content, ignoring case, blanks and
  invisible characters, get `already_done` and the first result, or `unknown` if
  the first outcome is unknown. A repeat counts as a refusal. A change that
  failed can be tried again.
- Ten changes, which leaves room to dictate a list of tasks.
- Thirty calls, which is ten changes with two lookups each.

A model carries on from any answer, so the call over a limit gets none. The
request's other calls finish first, and the browser then sends
`{"kind": "build.end_turn", "call_id": …}`. The bridge retires that turn's calls,
drops what it still says and asks the provider to cut it short with
`conversation.item.truncate`, which names the turn, so a newer one is never
stopped. A bridge without `voice.notices.v1` isn't sent the frame, and the call
stays unanswered until it expires. Speech the browser already has plays to its end. The session, the
microphone and Mute stay as they were. A notice says that voice stopped and what
it had done (`stopSummary.js`), and the model is asked to read that line aloud.
Until the user speaks or presses, nothing more is run.

`voice.announcements.v1` lets the browser send one line of typed text, at most
512 bytes, for the model to say aloud. The bridge drops the line while Hold is
on, the user is speaking or a reply is in progress. A spoken line can look like
a request to the model, so nothing it triggers may change anything. The bridge
marks every tool call as `unprompted` from the first turn after the line until
the provider reports that the user has started speaking. Whatever the saved
permissions say, `buildDispatch.js` refuses a marked call with `user_must_ask`
before parsing it, unless its tool is in the Look things up row.

A noise can look like speech to the provider and lift that mark. So the SPA
keeps its own flag: `controller.js` sets it when a line is sent and clears it
when `audio.js` hears a voice above this device's own playback and its fading
echo, or on a push to talk press. A call that changes something while the flag
is set is confirmed on screen, even when its permission is Always. Approving
such a question also clears the flag until the next line is sent; declining,
dismissing or ignoring it does not. Calls marked `unprompted` are still
refused. Loud speech in the background still counts as the user.

On a device that keeps alerts, a **request** is an open ask the user holds.
`alertRequests.js` takes them from the alert cache (`alertStore.js`), as the
alerts panel does, so the two always agree: asks in an agent's own chat and on
finished tasks are there, and those that went to an owner because their source
is muted are not. An ask the user holds on a muted agent or task, or from a
snoozed source, is listed, as in the panel. Updates are only counted, in a note that they need no answer. `requestAnswers.js` answers
through the panel's own `alertActions.js` `answerAlertAloud`, with the spoken words
or the options chosen, and that ends the one ask it names. If somebody settled
it first, voice gets `request_already_ended` and how it ended. A refusal gives
the bridge's reason. A lost reply is `unknown`, and trying again sends the same
operation id. An older bridge keeps requests as comments: `pendingRequests.js`
reads them from its tasks, the answer is a `tasks.comment`, and that comment
clears every request waiting on the task, which the confirmation says.
`open_request` opens the task or chat the request is in, on that alert.

Voice may answer a request only if the user can have heard it, on Always and Ask
alike. `requestMemory.js` records each request a tool result gave the model in
this session, and `controller.js` records when the user last spoke or pressed
push to talk. The request must have been given before that moment, and on an
older bridge so must every other one on its task. Otherwise
`requestDirectory.js` sends nothing and returns what the user missed, as
`request_not_heard` (`request_changed` on an older bridge). Only a whole request
counts (`requestText.js`). A list gives the first 160 bytes and marks a longer
one `request_cut`; `read_task`, by task or by the request's ID, and the refusal
give it in full. An alert has only one line of the message it was raised with,
or a line about it, so the line alone never counts as whole. Voice adds the
original comment or message from the saved task or chat, or `read_task` reads it
from the device. Until then the request is marked `request_cut`, and answering it
is refused (`request_cut_short`). A request over 3,000 bytes is never given in
full (`request_too_long`). The user answers in Build when the original can't be
read or is too long. Opening a request on screen, a spoken update or approving a
question does not count as hearing it. The model being given a request does not
prove it was read aloud correctly.

`voiceAgent/spokenUpdates.js` decides when to speak. It runs only while voice is
connected and reads the same cached tasks, agents and alerts as the Inbox
(`updateSources.js`). `updateModel.js` holds what counts as an update. The first
read of each source is silent, and after that a watched, unread, unsnoozed
task or agent is news once per version, if it last changed after voice started.
A list that catches up late is therefore silent. `bridgeClock.js` holds the
offset of each device's clock, so both times are read on the clock of the
device that reported the change.

On a device that keeps alerts, each open ask the user holds is news once, by its
alert ID, if it was raised or passed up after voice started. The asks come from the same
cached alerts the bubbles count (`bubbleAlertsOn`), so one from a
snoozed source isn't spoken, only listed. Nor is one placed on a muted agent or
task, unless agents passed it up to the user. `update` alerts never are. One that is cleared or answered before
voice gets to it is dropped. An ask speaks for the message or review it came
with, which isn't announced as well. More than three new asks, or several from
one task or agent, are given as a count. A device without alerts reports a
task's decision from its cached task instead.

Updates gather for 3 s, then wait for 1.5 s of quiet and at least 15 s since the
last summary. Nothing is spoken or shown during Hold or push to talk. What is
waiting is checked again just before speaking, so releasing Hold gives one
summary of what is still true. The spoken line holds only counts and task
numbers. Titles and agent names are other people's text, so they appear only in
the notice, below the exact words. The notice appears even if the bridge can't
speak the line. App settings → Voice agent has a Spoken or Off choice for each
kind (`updateRows.js`). A kind with no saved choice is spoken, and an invalid
saved choice counts as Off.

The model judges what it hears and may ignore speech that was meant for it. The
bridge then sends a page that takes notices `build.speech_ignored` with an `id`, and `spoken: false` if the
provider's server reported no speech, only something the model ignored. The page
decides (`ignoredSpeech.js`). After hold to talk it always sends `build.answer`
with that `id`, once the button is released. With an open microphone the speech
may have been for someone else in the room, so if it was `spoken` the voice
controls ask "Was that for voice?" with an Answer button for 12 s. The question
also goes when the user speaks again (`build.speech_resumed`), and on Mute, Hold
or a mode change. Pressing Answer or the talk button counts as the user asking,
and permissions and confirmations stay the same.

Nothing said before Mute, Hold or a mode change may be answered after it, even if
the provider reports it later. Its server names the frame in which speech began,
so the bridge compares that with where the microphone's audio last ended before it
opened again (`heard.rs`), and gives earlier speech `spoken: false`. Speech over a
running function or a reply can be over before the server reports it. It then
gives no start, and the frame that the model last judged is used instead. Speech
that went on across the mute counts as earlier. An open microphone never offers
a report without speech, and hold to talk leaves one out for 5 s, so a short word
in that time may go unanswered. The provider keeps all it heard, so an answer may
still take earlier words into account.

The bridge answers only the latest ignored speech, once, and waits until nothing
is playing, running or being said. A request sent during Hold is ignored, and
later speech, a new reply or Hold ends one. The provider reports speech over a
function or a reply a second time, and never that it ended, so for the bridge it
ends when the model judges it.

The text of a spoken update takes in what was heard before it, so it ends an
earlier offer. Speech passed over before the update's reply begins is answered
after that reply. The reply stays `unprompted`, and so does the answer, because
the user spoke before they had heard the update. If the provider was too busy for
the update, it adds it to the next answer, which is then `unprompted` too.

The provider's server drops one `response.create` for each reply that called
functions, so `passed_over.rs` counts those and sends that many more.
The model's report is the same for speech and for noise, and the server's own
speech report misses sounds shorter than about 0.3 s. A noise without one is
passed on only while no reply has taken in what was heard since the microphone
opened, because then it may be all the user said.

The adapter connects to the configured IPv4 loopback port and keeps media
in small queues off the app mutex, RPC, sync, and terminals. It does not log
or save speech. Hosted TLS terminates at Cloudflare, which can read the audio.
Processes under the bridge’s OS account can reach the raw provider port, so
the proof is limited to the verified lab runtime.

The capture worklet has 25 transfer buffers of 40 ms. It drops samples when the
pool is exhausted, and the browser discards capture older than 400 ms. The
bridge allows 26 arriving blocks/s with a 200-block burst, for what a stalled
connection delivers at once, but forwards at most 25.25 blocks/s with a 12-block
burst. Dropped input advances validated wire positions without adding a provider
queue. The forwarding rate accommodates a capture clock 0.1% fast. Browser WSS
buffering allows 12 KiB, of which media may use 10 KiB, about three blocks.

**A stalled computer (#2092).** Voice goes on when the browser's playback, or the
connection, stands still for up to eight seconds. While the socket has no room,
control frames wait in `wss.js` in the order they were made, up to 64 KiB, and
are numbered only when they are sent. A mute, a cut and Hold act in the page at
once, and the bridge hears of them when the connection goes on. No sound passes a
waiting frame. When voice ends, the page's connection diagnostics get a
`voice-ended` event with the reason and which limit was reached: `playback`,
`playback_queue`, `microphone_send`, `held_time`, `held_size`, `send`, `silence`,
`bridge` or the socket's close code.

**Late speech (#2002).** Voice goes on after the connection stalls, and speech
that was held up is dropped, not heard late. `voice.clock.v1` offers this, and a
page that takes it sends `build.clock` with ID 0 right after `session.created`.
From then on it gives each block and each `build.input_gate` an `at`: when the
sound was recorded, in milliseconds on a clock of its own that never jumps. The
page may also leave out sound that it couldn't send, by moving `start` on.

The two clocks can't be compared, so `page_clock.rs` works out how old sound can
be at most. The bridge sends `build.clock` with a new ID after each ping and each
time the microphone opens, and the page answers with that ID and its time. It
read its clock after the bridge had asked, so a block is no older than the time
since that question less the time between the two `at`s. The answer from the last
minute that proves the most counts, so late answers do no harm. A block is late
when this age is 400 ms or more above the shortest round trip of that minute, of
which at most 700 ms count. Nothing older than 1.1 s is ever passed on. The
bridge reads a clock that goes on while the computer sleeps
(`CLOCK_BOOTTIME` on Linux). When all sound of an open microphone has been late
or missing for eight seconds, voice ends with `slow_connection`.

With this clock a blocked send may last eight seconds before voice ends, in the
page, in the desktop app and in the bridge, and the lease is ten seconds instead
of six. That is much longer than a stall that voice should survive, because a
connection tries again less and less often: after 3 s without a network, sound
stayed away for 6 s from real Chromium over WebRTC and for 5.2 s over TCP, and
the bridge's own SCTP can wait for 7 s. A known limit: over WebRTC with a slow
upload (2 Mbit/s), a 1 s cut usually loses about 1.5 s of speech, and sometimes
about 5 s. Without the clock, the bridge allows 12 arriving blocks at once,
forwards three, takes no gap in `start` and ends voice after a write has been
blocked for one second.

**Half-heard requests (#2002).** With "don't" lost, "don't send that" becomes an
instruction. So a request that misses sound may look things up but changes
nothing, whatever the permissions say. `missed.rs` counts all sound that a page
with a clock recorded, or should have, and that the model didn't get: sound the
page left out, late sound, sound that came too fast to forward and sound from
just before the microphone closed. It keeps the place of the last loss in the
sound the model did get. Every call is marked `incomplete` until the model
replies to speech that began at least a second after that place, by the start its
server reports. If the model may have heard half a request before that, the user
must also have been told, because the model could still act on that half at the
next word. So the first request after such a loss can be refused once although
it is complete. With no start reported, calls stay marked. Results, a spoken
line, speech or noise that the model passes over, and `build.answer` don't end
this. While the microphone is open, a call waits for the next frame from the
microphone, which shows whether sound was lost before it.
`buildDispatch.js` refuses a marked call with `part_not_heard`, unless its tool is
in the Look things up row. The refusal tells the model to ask for all of it again
and not to offer to carry it out. A complete "yes" after that counts as a new
request.

The bridge sends `build.speech_missed` once for each loss, when it comes to half
a second or when the model replies to a request that may lack some of it. The app
then shows "Build may have missed something you said". It is not spoken, because
the line would talk over the user. Pages without a clock get neither the mark nor
the frame.

`voiceAgent/chime.js` plays two short falling notes when the microphone goes off
and two rising ones when it is on again. They go to the speakers beside the
playback worklet, so they are never part of a reply, its credits or its captions,
and they don't interrupt one. `controller.js` asks for a sound only when an open
microphone of a live session really changed: by Mute, or by a fault, which plays
the falling notes as voice ends. Connecting, Stop, changing the mode and push to
talk are silent. The rising notes wait until the first block of the microphone's
sound has been sent. A new sound replaces the one before it. While one sounds,
the page takes nothing quieter than its echo for the user's voice.

Stop releases the microphone and disconnects both worklets at once, tells them
to end, and closes the audio context 100 ms later, or when a last sound has
ended. Chromium never frees a
context that closes while a worklet is still running.

The bridge paces provider output and holds at most 24 blocks. When more waits,
it leaves out the oldest and keeps 12, so a stalled reply has a gap instead of a
delay. Wire positions count only the blocks sent; the bridge maps them back to
the model's own positions when a reply is cut short. The model may send 128
events/s on average, and eight seconds' worth at once after a stall. The browser
can retain eleven 40 ms playback blocks (440 ms) to play a delayed delivery burst
in order. It starts to play once three blocks (120 ms) are waiting, and again once
three are waiting after it ran dry, so blocks that arrive up to about 80 ms late are not
heard as gaps. Nothing marks the end of a sound, so one with fewer blocks plays
160 ms after its first block arrived. Nothing is reported as played while it
waits. Excess output is dropped and interruption clears pending playback. The rendered prefix
stops at the first gap. Eight seconds without playback progress while audio is
queued end voice.

**A busy page (#2027).** A page that redraws a lot can't take the microphone's
sound for a while. The recorder worklet has 25 blocks, one second, because opening
a project can keep the page busy for longer than the three it had before (#2086).
When the page holds all of them the worklet drops sound at the source, for as long
as it takes, and starts again with the first block that comes back.

The page sends blocks up to 400 ms old, which is as late as the bridge takes them.
What a busy page gets at once is more than the connection may buffer, so the rest
waits in the page and goes out in order as new blocks come. Closing the microphone
drops all that waits. The next block's `start` leaves out what is missing, so the
bridge treats it like sound lost on the way: a request with a hole in it may
change nothing (#2002).

A bridge without the page's clock takes only three blocks at once and can't be told
that sound is missing. There the page drops blocks older than 120 ms and keeps none
waiting, and voice ends with `audio_stalled` after 1.5 seconds of missing sound.

Voice ends with `mic_silent` when an open microphone has sent no block at all for
7.5 seconds, or with `mic_lost` as soon as its track ends. The bridge gives up after
eight and would blame the connection, so the page ends first. A late block also
shows that the microphone works. When the page comes back, its timers can run
before the messages that came meanwhile, so the limits for the microphone and for
playback (`pageTimer.js`) count a stretch in which the page was busy as a fifth
of the limit at most. When the page is busy for eight seconds, the bridge ends
voice with `slow_connection`. A reply that arrives while the page is busy has a
gap: the player runs dry, then goes on with up to eleven blocks.

In the desktop app, main owns the voice connection. `bridge-http-voice.mjs`
requests the ticket and dials the WSS with the same Origin, certificate and
redirect checks as terminals (`bridge-http-websocket.mjs`). The page picks a
random request ID and `spa/src/core/httpDesktopVoice.js` presents it to
`wss.js` as a socket. The page receives audio and control frames, an opaque
takeover ID and one public error code, never the ticket, the token or an
address. Main holds at most 128 unread frames or 512 KiB for the page and 16 KiB
unsent to the bridge, and eight seconds without progress in either direction end
voice. A frame is at most 16 KiB. Page navigation, exit or loss, a changed
voice offer and Opening retirement end voice. A device token rotation keeps
it, and ending voice leaves the Opening, events and terminals alone. A routine
refresh of the account token keeps the native handles and voice too. Signing
out, a new sign-in, or a token the server rejected ends them all. The
page offers voice only when the preload has the voice methods, so an older app
shows no controls. In a newer app, as in a browser, the controls stay away
until the user turns voice on in App settings.

#### What encrypts WebRTC traffic (#2186)

DTLS alone. Messages used to be sealed a second time under the session key and
carried as base64. A new app and a new bridge no longer do that, so if DTLS
itself were broken, whoever carries the traffic could read it. Setup messages
(`session_init`, `rtc.*`), push notifications and secret uploads keep their own
encryption.

The seal on each message also proved who sent it. Each channel now proves that
once, before anything on it is accepted:

| Channel | Agreed in | Proof |
| --- | --- | --- |
| `app` (0), `term` (1) | `payload_protocols` and `payload_protocol` in the sealed offer and answer, `dtls-json-v1` | A sealed answer to the bridge's one-use challenge, over the peer, the channel and the hashes and DTLS fingerprints of the sealed offer and answer. The terminal proves its own session (`rtc/clear.rs`, `rtc/binding.rs`) |
| `voice` (2) | `payload_protocols` in the greeting's `voice_datachannel`, `payload_protocol` in the sealed proof, `dtls-json-v1` | The voice exchange below, for every voice session |
| `assets` (3) | `payload_protocols` in the greeting's `asset_datachannel`, `payload_protocol` in the sealed bind, `dtls-binary-v1` | The [sealed bind](docs/bridge-rtc-asset-stream.md#encryption) |

Plain frames still carry their channel's binding and a sequence that counts up
by one. A missing, late, repeated or failed proof, or a frame in the wrong form,
closes the channel. Nothing falls back to another form, and an ICE restart
keeps the one its peer began with. An end that does not offer or choose the
plain form gets sealed messages as before.

#### Voice over WebRTC (#1909)

A verified peer advertises `voice.services.list`, `voice.services.v1`, the
scoped voice tool and control capabilities, and
`voice_datachannel: {version: 1, protocol: "build.voice.v1", payload_protocols:
["dtls-json-v1"]}` on its own app channel's `session.hello` reply. A valid legacy registration also adds the
`voice` descriptor and `voice.duplex.v1`. The shared registry fixture gives
both greeting variants. Only the greeted app channel can request the list.

The channel is `voice`, id 2, negotiated beside `app` (0) and `term` (1). The
bridge creates its end with the peer; the SPA creates its end when voice first
starts. It is not a carrier: neither end waits for it to open, judges the
connection by it, keeps a session alive with it or reports it in signaling
diagnostics. If it fails, voice is unavailable until the next peer, Start says
so, and the app and terminal channels carry on.

`bridge/src/rtc/voice.rs` serves it. Each message is one JSON object, split by
`rtc/chunk.rs` and limited to 64 KiB reassembled. The exchange that admits a
voice session is sealed under the app session's key (`carrier/voice_codec.rs`,
which hands out no key). A client that asks for it in its sealed proof sends
plain frames from then on, and so does the bridge once it has accepted, so
audio and captions are under DTLS alone. Each side seals again after its own
`voice_end_v1`, so the next session proves itself from the start
(`rtc/voice/wire.rs`). Being on the peer grants nothing. Each voice session starts with a fresh exchange
(`rtc/voice/admission.rs`): `voice_begin_v1`, a one-use `voice_challenge_v1`
that expires after 5 seconds, then `voice_proof_v1`, which names the voice role,
device, session, bridge epoch, attempt, challenge and peer. It also names the
service ID and binding for explicit selection. Any proof spends the challenge.
Omitting both fields uses the unchanged legacy offer pinned at the challenge.
The bridge rechecks the selected generation, reserves the same single model slot HTTPS uses and
runs the same voice service. `voice_frame_v1` carries each `build.voice.v1`
message unchanged, so a message added to that protocol works on both paths.
Spoken updates are one: the greeting offers them, and a call made after one
is marked and refused here as it is over HTTPS.
`voice_ping_v1` and `voice_pong_v1` replace the WebSocket ping, and
`voice_end_v1` ends a session and leaves the channel ready for another. A
network stall ends the session, not the channel: a session's audio waits for
room and gives up after a second, while its end queues behind what is already
unsent and arrives when the network returns. A taken slot answers `busy`; there
is no takeover on this path, because the bridge cannot prove who owns the slot
across paths.

In the SPA, `core/voiceAgent/sessionVoice.js` gives a peer session the same
`voiceSupport` and `openVoice` an HTTPS session has, over
`core/peerVoiceLine.js` (order and bounds), `core/peerVoiceCodec.js` (the form
of each message) and
`core/voiceAgent/peerVoice.js` (the exchange above). A direct or TURN pair may
change under a running session. An ICE restart after a failure, a new greeting,
a replaced peer or the end of the session ends voice, and only a user gesture
starts it again.

The desktop app's page owns its peer connection, so voice there is this same
channel and main has no part in it beyond the microphone permission. The page
still offers it only when the preload has the voice methods, so an older desktop
app shows no controls on either path.

The relay carries signaling only and never audio. With no direct or TURN
connection there is no greeted session, so voice is unavailable and Start says
what it needs. DTLS encrypts audio on this path between the browser and the
bridge; a TURN server forwards it without being able to read it.

### Wire versioning and capabilities

Secret attachment wire 3.36.0 (#1003) registers sealed uploads, metadata
queries, revocation and audit queries, plus optional secret references on
`thread.post`. The bridge advertises the three secrets feature capabilities,
the four method names and `secrets.changed`. Clients without
`secrets.metadataEvents` keep Secret hidden and do not subscribe to metadata
invalidations.
Upload values are sealed
before the generic adapter, opened through an injected narrow startup handle,
and stored only in the device vault. Sends commit final bindings, frozen
metadata, messages and receipts in one FULL transaction. Provisional bindings
are separate from immutable ciphertext AAD; project metadata routes independently
of the originating conversation. See [secret wire](docs/secret-wire.md).


- `API_VERSION` in `bridge/src/api/mod.rs` is the wire version, currently
  `3.97.0`. `fixtures/api/versions.json` (`"current"`) must match it.
  3.97.0 extends sealed `connections.setup` with published HTTPS addresses,
  owner-approved Tailscale setup and opt-in diagnostics (#956).
  3.96.0 adds optional `spaces.v1` with `space.key_get`, `space.key_install`,
  `project.set_space` and `project.space_changed` for [Inbox spaces](#inbox-spaces-1049).
  3.95.0 adds optional `icons.v1` with `icon.list`, `icon.read`, `icon.set`
  and `icons.changed` for project and agent icons (#950).
  3.94.0 adds `agent.rename` for user-chosen agent names (#949). Its HTTPS
  operation is optional for clients opening sessions on earlier bridges.
  3.93.0 adds `workspace.set_auto_suspend` (#2213). The route is optional for
  older HTTP openings. The workspace row and bridge settings expose their
  respective suspension preferences as optional fields.
  3.92.0 adds `inbox.pin`, `conversation.set_inbox_pin` and `tasks.set_inbox_pin`
  (#948). Older HTTP Openings can omit both pin operations.
  3.91.0 adds workspace suspension and resume (#2196).
  3.90.0 adds `connections.setup` for owner-authorized HTTPS edits.
  3.89.0 adds optional `cpu_temperature` and `cpu_clock` to `device.metrics`
  and optional `processor_series` to `device.metrics_history` (#2190).
  The operation list is unchanged.
  3.88.0 adds `voice.approvals.v1` to authorized Voice Openings and a verified
  peer's greeting, wherever `voice.clock.v1` is offered (#2129).
  3.87.0 adds `agents.projectWorkerSurfaces` for opt-in project roster detail (#2131).
  3.86.0 adds `voice.debug.v1` to verified voice transports on Linux x86-64
  when the bridge can offer local log storage (#2087). The registry supplies
  the bridge log directory.
  `local_debug: true` is a Start option for a bound registration, carried by
  the authorized HTTPS ticket or sealed peer proof for that session alone.
  3.85.0 adds `fs.largeUploads`, signed resume and versioned attachment reads (#746).
  3.84.0 adds optional `snooze` on alerts and the paired `alerts.snooze`
  and `alerts.unsnooze` operations (#748). The HTTPS opening can omit both.
  3.82.0 defines the opt-in [dynamic model catalog](#dynamic-model-catalog-2059).
  Linux and macOS bridges advertise `models.dynamicCatalog` during startup discovery
  and when Pi RPC or OpenCode has a catalog or an installation error.
  3.81.0 adds `voice.services.list` and `voice.services.v1` to authorized
  HTTPS Openings and greeted peers (#2042). The optional
  `voice_services_list` HTTP operation reads the local registry. Clients
  use the service ID and opaque binding together to select a service.
  The legacy greeting and omission of both fields still select `voice.json`.
  3.80.0 adds optional publishing folder information to `project.library`
  and `project.page`, plus source files on `project.page` (#721). Pages
  use the existing file operations. The operation list is unchanged.
  3.79.0 adds `tasks.commentReads` (#713) for optional comment readers
  and the `comment_reads` subscription kind. See [Comment read receipts](#comment-read-receipts).
  3.78.0 adds `voice.clock.v1` to authorized Voice Openings and a verified peer's
  greeting (#2002): the app's and the bridge's `build.clock` frames, `at` on sound
  and on `build.input_gate`, `incomplete` on a call that may come from a half-heard
  request, `build.speech_missed`, and the end reason `slow_connection`. All of it
  is only used with an app that sends `build.clock`.
  3.77.0 adds the optional `project.delete_preview` read and a `confirmation`
  on `project.delete` behind `projects.deletePreview` (#697). The opening lists 219 operations.
  3.76.0 adds `project_only_creation` (#695). It permits omitting `workspace`
  and requesting a silent coordinator with `project_agent` on both durable
  environment creation methods. The operation list is unchanged.
  3.75.0 adds `thread.replies` (#693). A `thread.post` can name the original
  message ID in `reply_to`. The bridge resolves it within the conversation's
  retained history. The stored message, conversation pages and agent delivery
  carry `reply_to` with `message_id`, `sequence`, `author` and a one-line
  `excerpt` of up to 160 characters. The delivery template identifies the
  object as quoted history and the body as the reviewer's new words.
  3.74.0 adds `transcription.live_start`, `.live_append`, `.live_status` and
  `.live_cancel` behind `transcription.live` (#689). All four are optional.
  That opening listed 218 operations.
  3.73.0 adds `transcription.engine_status`, `.engine_install`,
  `.engine_cancel` and `.engine_remove` behind the `transcription.engine`
  capability (#557), each an optional operation. Its opening listed 214.
  3.72.0 adds `transcription.start`, `.status`, `.cancel`, `.settings` and
  `.configure` behind the `transcription` capability (#556), each an optional
  operation; its opening listed 210. See
  [Transcription](#transcription).
  3.71.0 adds `voice.context.v1` to authorized Voice Openings and a verified
  peer's greeting, so voice can start with the names of the user's devices,
  environments and projects (#1941). It also adds `voice.notices.v1`, for the
  app's `build.end_turn` frame, which ends a turn that has reached a request
  limit (#1968), `build.speech_ignored`, `build.speech_resumed` and
  `build.answer`, for speech the model ignored (#1969), and
  `build.results_too_long` (#1976).
  3.70.0 adds `thread.user_messages` (#462), its own capability and an optional
  operation; its opening listed 205. See
  [Where the user's messages are](#where-the-users-messages-are).
  3.69.0 adds alerts and attention levels (#423, #424): `alerts.list`, `alerts.answer`, `alerts.clear`,
  `conversation.set_level` and `tasks.set_level`, the `alerts.changed` push, and
  optional `level` and `alert` fields on the records that will carry them. All of
  it sits behind `alerts.v1`, which `ALERTS_ENABLED` in
  `bridge/src/api/v1/alerts.rs` turned on with #426. Off, the verbs refuse as
  unsupported and nothing is pushed. What the bridge does behind them is in
  [Alerts and levels](#alerts-and-levels). The 3.69.0 opening
  listed 204 operations. The rules are in
  [Alerts and Levels Contract](<planning/v2/Alerts and Levels Contract.md>).
  3.68.0 adds `project.library`, `project.page` and `project.asset_read`, and
  the event `project.library_changed` (#410). Each method name is its
  capability and each operation is optional, because older bridges have none.
  The 3.68.0 opening listed 199 operations. See
  [Project pages and assets](#project-pages-and-assets).
  3.67.0 adds the Voice channel to a verified peer's greeting (#1909). See
  [Voice over WebRTC](#voice-over-webrtc-1909).
  3.66.0 adds `voice.announcements.v1` to authorized Voice WSS Openings for
  spoken updates (#1893).
  3.65.0 adds `voice.tools.v1` to authorized Voice WSS Openings for optional
  tool calls (#1890).
  3.64.0 advertises `tasks.file` and its optional HTTP resource for
  retry-safe voice filing (#1892). See [Voice filing receipts](#voice-filing-receipts-1892).
  3.63.0 adds [experimental Voice WSS](#experimental-voice-websocket) to opted-in HTTPS Openings. Until
  #1962 voice was limited to the dev channel.
  3.62.0 adds `inbox.snooze`: `tasks.snooze`, `tasks.unsnooze`,
  `conversation.snooze` and `conversation.unsnooze`, and an optional `snooze`
  on task records, task summaries, Inbox rows and agent digests. It also adds
  `inbox.completeChat`: `conversation.complete` sets a chat's `ended_at` for
  the user (#344), and `tasks.counts` gains `snoozed_unread`. Clients keep the five operations optional, because older
  bridges have none. The 3.62.0 opening listed 195 operations. See [Snoozes](#snoozes-344).
  3.61.0 adds `device.metrics_history` (#276), and `project.activity`,
  `project.activity_commits`, `project.disk` and `project.measure_disk`
  (#277). Each method name is its capability and each operation is optional,
  because older bridges have none. The 3.61.0 opening listed 190 operations. See
  [Machine history](#machine-history) and
  [Project activity and disk usage](#project-activity-and-disk-usage).
  3.60.0 adds the `models.audioInput` capability: `models.list` puts
  `audio_input: true` on a model that a recording reaches as sound (#261). It is
  the rule delivery itself applies, and is absent on every other model.
  It also adds an optional `ambiguous: true` to a `git.diff` file, batch or
  paged, whose readable path more than one file displays as (#184). No
  capability announces it: see [Names that are not UTF-8](#names-that-are-not-utf-8).
  3.59.0 adds `device.metrics`: this machine's CPU, memory and drive readings
  (#241). The method name is the capability; clients gate on it and keep the
  operation optional, because older bridges have none. See [Machine readings](#machine-readings).
  3.58.0 adds the `compaction.harnessDefault` capability: device, project and
  workspace compaction maps and `conversation.settings` /
  `conversation.reset` `max_context_tokens` accept `"harness_default"`
  (Build sets no threshold; the harness's own configuration decides), and
  `compact_at_tokens` may be null. Clients refuse that word locally on an
  older bridge (#205).
  3.57.0 adds `bridge.rift_install_status`, `bridge.install_rift` and the
  `rift.install` capability (#179); the opening lists all 184 operations.
  Clients gate on `rift.install` and keep both operations optional, because
  older bridges have neither.
  3.56.0 adds `inbox.messageFacts` for optional chat-turn timestamps,
  chat completion and task comment timestamps (#1611).
  3.55.0 advertises `webhooks.v1` and the four settings verbs, now that
  verified calls reach agents (#1520); the opening lists all 182 operations.
  Clients still gate on `webhooks.v1` and keep the four operations optional,
  because a 3.54.0 bridge withholds them.
  3.54.0 serves `webhooks.list`, `webhooks.calls`, `webhooks.delete` and
  `webhooks.rotate` as explicit HTTP resources but advertises nothing new:
  the verbs and `webhooks.v1` are registered and withheld, and its opening
  lists 178 operations.
  3.53.0 advertises `tasks.waitingOnReviewApproval`. Task creation and
  dependency addition accept `{task_id, condition: "review_approved"}` alongside
  string IDs, which keep the Done condition. Prerequisite detail includes
  `condition`, `approval_state` and `responsible_actor`. Existing task
  invalidations refresh dependent detail on review and assignment changes.
  3.52.0 advertises `threads.dismissFailed`. `thread.dismiss_failed` clears a
  failed reviewer message's content and publishes a versioned marker at its
  original sequence. Thread pages omit dismissed rows from `items` and retain
  the selection's paging cursor when clients request markers. When a legacy
  page would contain only dismissed rows, the bridge seeks earlier visible
  history so the client can continue paging. `thread.page` requests with
  `include_dismissals` receive markers for their page or, on forward reads,
  for mutations after the cursor. The page reports when a cursor exceeds its
  dismissal delta bounds.
  Change notifications send a tip without an item body when a dismissal is
  inside a subscriber's update window. Clients can then page from their cache.
  3.51.0 advertises `tasks.asks` and registers the immediate user write
  `tasks.dismiss_ask {task_id, comment_id}`, mounted at
  `PUT /v1/tasks/{task_id}/comments/{comment_id}/dismissal`. The reply
  carries the current task and confirmed comment ID. Older bridges retain
  read-scoped mentions and the client leaves Dismiss out of their comment
  controls.
  3.50.0 advertises `tasks.stalled` and `project.set_task_stall_thresholds`.
  Task details, summary pages and watched rows carry an optional UTC
  `stalled` timestamp. The task timeline carries Build-authored `stalled`
  and `stall_cleared` entries. The existing task invalidations and durable
  sync scopes publish both transitions.
  3.49.0 enables `secrets.management` on HTTP and WebRTC (#1339).
  3.48.0 registered `secrets.inventory`, `secrets.edit` and the tagged
  management selectors on `secrets.audit` and `secrets.revoke` behind the
  closed rollout guard (#1338). Inventory uses the SQL read lane. Edit apply
  and receipt recovery use the writer with a typed operation ID. HTTP offers
  `secrets_inventory` and `secrets_edit` as optional opening resources
  and returns the greeting at open. WebRTC management mutations wait for
  `session.hello` on the current opening. Legacy secret operations keep
  their existing selectors. See [secret wire](docs/secret-wire.md#settings-management).
  3.47.0 advertises `agents.turnOpen`. The digest's optional `turn_open` tells
  whether the agent's parent turn is open, independently of background work
  and interrupt support. Terminal carriers retain their existing work estimate.
  The SPA reads only the cached digest. A missing field keeps the legacy green
  working indicator, while explicit false on an active agent uses `--amber`.
  3.46.0 advertises `tasks.secretAttachments` for Project grants on task
  bodies and comments. HTTP and WebRTC accept the task-specific upload,
  mutation and metadata variants from live device-user openings. Coding and
  Project launches receive separate private staging authority, and compatible
  MCP adapters discover secret-bearing create/comment and append by ID.
  Tracking comments with an explicit user mention also carry optional
  `task_notice.mentions_user` on thread messages (#1417). The SPA reads the
  field when present, so the addition shares this wire minor and needs no
  separate capability.
  3.45.0 advertises `tasks.secretDetail`, the bounded attachment-aware task
  detail query. It accepts the existing timeline anchors and before cursors
  and counts frozen descriptors against the page budget. The SQL lane reads
  the task, timeline and project-scoped descriptors in one snapshot. HTTP
  mounts it at `POST /v1/tasks/{task_id}/secret-detail-queries` and treats it
  as optional when admitting an older opening. The path-only GET keeps its
  existing detail shape. That read was available in 3.45 before the writes.
  3.44.0 advertises `tasks.relationshipProgress`. Task summaries, task
  details and synced task rows carry optional `progress` with exact done/total
  counts and up to 50 states each for required direct sub-tasks, dependents and
  prerequisites. Sub-task states put unfinished tasks first, then go by number;
  the other rows go by number. A task In review is sent as `in_progress`, as it is under way.
  The bridge refreshes related rows on graph and status writes
  in the same transaction and omits progress when no row has members. The SPA
  paints from the cached row and draws one dash per state (see Task progress
  rows below).
  3.43.0 adds `tasks.subtasks` (in `FEATURE_CAPABILITIES`, advertised since
  the SPA board consumed it, #1224): `tasks.create` and `tasks.update` take
  `parent_task_id` (an id, or `null` to detach) and `later`, and a task
  carries `later` when set (see Placement below).
  It also advertises `tasks.listSubtasks`: summary rows carry
  `later` and a `subtasks` count, `tasks.get` adds `parent`, and summary
  lists and sync scopes take `top_level`, `parent_task_id` and `later`
  selectors (see Placement below).
  3.42.0 announces `term.websocket` as implementation support. The default
  HTTP Opening advertises the matching v1 descriptor for WSS selection.
  3.37.0 advertises `environments` for the M1 list, journaled project/first
  workspace creation, recovery and read-only environment settings. Creating
  environments or selecting extra folders in the creation wizard, archive,
  rename and environment secrets are not enabled by this capability. Legacy
  Project settings still offers Add folder through `project.add_source`.
  3.38.0 releases journaled environment creation and discard-unused with
  `environments.create` / `projects.addedSources` and the M2.2 consumer.
  3.39.0 releases archive/restore, project rename and environment settings
  with `projects.archive`, `projects.rename` and `environments.rename`,
  respectively, and the M3.3 consumer. 3.40.0 advertises
  `secrets.environmentScope` with the S2.4 settings/composer consumer for S2.1’s
  environment-secret grants. Creation retains its sealed StageContext and atomic
  send lifetime, with an environment `grant`; list/revoke/audit additionally accept
  `{environment_id}` scope. Project/stage lists include inherited Environment
  grants only with `include_environment: true`; old-shaped lists keep their
  Agent/Project contract. Membership reconciliation captures plain committed routes and joiner/leaver
  scopes after clearing the dedicated config-membership read fence. The existing off-lock ChangeBus
  flusher probes committed SQL and captures this data after acquiring/releasing
  the app guard, then enqueues legacy project refreshes. List/audit reads refused
  by that membership fence retain bounded project/All retry scopes at the SQL boundary;
  every clear drains them, including unchanged membership and late old-snapshot
  refusals. A retry refused by another dirty interval registers again. Environment events
  with no members still give All subscribers a legacy device refresh. Encryption
  and delivery remain in the off-app-lock flusher. Environment subscriptions receive environment hints;
  project and All subscribers receive compatible project invalidations for each
  member project. No standalone settings-create lifetime exists.
  3.41.0 releases settings deletion with `environments.delete` and
  `projects.deleteTasks`, and advertises the existing `environment.delete`
  method. Project confirmation names cached task/workspace counts and recommends
  archive; archived projects remain deletable. Missing counts are stated as
  unavailable. Refusals retain the bridge's exact text.
  Delete verbs use their existing synchronous result, not ack/confirm:
  frame `write.operation_id` is rejected. `settingsDeletion.js` persists a
  SPA-local operation ID and the original params in the UI store before sending;
  retry and reopen reuse both, including the original `tasks` mode. The local ID
  travels in caller options only. Project recovery uses the bridge's saved
  project identity/mode; completed retries return `{project_id, deleted:true}`.
  An absent environment returns `{}`. Both are successful cache-removal boundaries.
  Project settings, project lists and the environment's membership projection
  update together immediately; environment removal invalidates older list pulls.
  3.31.0 retires snapshot-mode creation and actions, removes legacy agent
  mutation tools and adds the compact `legacy_review` summary marker,
  independently announced by `tasks.review.snapshotRetired` (#974).
  3.30.0 adds the author and deciding-reviewer verdict loop, rejection and durable
  delivery, independently announced by `tasks.review.author`,
  `tasks.review.reject` and `tasks.review.verdictDelivery` (#972).
  3.29.0 adds optional work-task links to workspace review opening, independently
  announced by `tasks.review.forTask` (#971).
  3.28.0 adds independently negotiated revision commit lists, single-commit
  diffs, diffs since a previous revision, path filters on `git.show` and commit
  anchors on review comments (#968).
  3.27.0 adds independently negotiated task counts, number lookup, exact
  watched/attention/workspace/tracker/review predicates and indexed ordering.
  Summary pages carry a transactional projection basis; changed-basis cursors
  require an explicit restart. Static readiness streams preserve client-owned
  runtime agent grouping. Search remains on its existing legacy contract.
  See [Task consumer queries](docs/task-query-contract.md).
  3.26.0 adds `tasks.listSummaries`: bounded lightweight task pages selected
  with `tasks.list {summary:true}`, plural task filters, and the independently
  advertised `tasks.filterChoices` verb. Legacy task list responses stay intact.
  See [Bounded task reads](docs/bounded-task-reads.md) for paging and selection
  semantics. 3.25.0 adds generation-scoped conversation history retention floors
  (#836).
  3.24.0 adds the durable write foundation: `bridge.epoch`, bounded
  `writes.status`/`writes.subscribe`, and typed ack/confirmation envelopes.
  Every authenticated outgoing application frame is stamped with the same
  per-process UUID at `SessionSender::seal`, including replies, receipts,
  terminal/service pushes and authenticated signaling. `session.hello` returns
  that `bridge_epoch` and the persistent `journal_incarnation`. Planned update
  handoff emits a best-effort `bridge.restarting`; reconnect greeting remains
  authoritative when that event is lost.
  Hello advertises `ack_confirm_methods`, mirroring
  `api::writes::ACK_CONFIRM_METHODS`; it is empty in #739. Clients use
  ack/confirm only for methods in that list. There is no `write.mode` or
  separate ack-confirm capability negotiation.
  Bridge and SPA ship together; #740 raises the SPA requirement to this version
  under Zech’s 2026-10-21 decision. Shared envelopes are in
  `fixtures/api/v1/writes/`; their Rust contracts live in `api/writes.rs`.
  3.23.0 populates the existing `attachments` descriptors on agent replies,
  outgoing agent messages and the corresponding incoming messages (#696).
  The thread page fixture shows all three. No new capability is needed:
  the SPA paints the descriptors present in its cached thread records.
  `thread.attachment` now caps an unranged response at 5,242,880 bytes too.
  Its `size` remains the total file length and `offset` names the chunk start.
  If `offset + decoded byte count < size`, the client must request the next
  range at that sum before using the file. The SPA's shared attachment reader follows that metadata even before
  it knows the paging capability, and checks offsets, size and progress.
  Single-message uploads remain capped at 5,242,880 bytes by `ATTACHMENT_MAX_BYTES`
  and the size check in `app/conversations/attachments.rs::thread_attach`.
  1.24.0 carried `workspaces.lifecycle`, `params.strict`,
  `branches.finishDelete` and `changes.refusedKinds`; 1.25.0
  `workspaces.reclaimBranches`, `settings.workspaceLifecycle` and
  `tasks.listPaged` (`limit`/`cursor` on `tasks.list`,
  `bridge/src/app/tracker/pages.rs`); 1.26.0 adds `bodies.pages` (`range`
  on `fs.read`, `git.diff`, `git.show` and `git.changeset_diff`,
  `bridge/src/body_page.rs`); 1.27.0 adds `tasks.createdUserMentions`:
  an agent's `create_task` can mark its `created` timeline event with optional
  `mentions_user`, making the watched task need the user until it is read.
  1.28.0 adds `board.conversationSessions`: a conversation's feed row carries
  its own `session_started_ms` and `last_activity_ms` (the Project Builder's
  inbox row is ordered by them, #103). 1.29.0 adds `tasks.unreadCounts`:
  a watched task on `tasks.list` and `tasks.get` carries `unread_count`,
  the count its inbox row says, which the Tasks tab badges and the rail read
  (#104). 1.30.0 adds `thread.attachmentChunks` (`offset`/`length` on
  `thread.attachment`) and `fs.mediaRawPages` (`range.raw` on `fs.read` for
  exact image, audio and video byte pages through 64 MiB). 2.0.0 is the task
  rename (#190), the first break: every tracker and plan verb and feature
  name moved to `tasks.*` or `task.*`, so a 1.x bridge and a 2.x SPA gate
  each other as out of date. The modules and fixtures keep their `v1` names.
  2.1.0 adds `push.registerKey` and `push.revokeKey` (sealed push content,
  #200). 2.2.0 adds `models.installedCli`: `models.list` (and `list_harnesses`)
  offer only what each harness's installed CLI runs, each provider carrying
  `cli_name`, `cli_version` and `unavailable` (the models that CLI is too old
  for, with `requires_cli`), and a `models.changed` push says to ask again
  (#203; see Harnesses and the agents' slice). 3.0.0 is the pre-release
  cut (#207), the second break: it removes the verbs no client called (every
  `plan.*` alias, the retired planning mutations on `task.*` and `run.*`,
  and unused reads and writes such as `branch.get`, `git.branches`,
  `tasks.link` and `worktree.create`), the legacy `board.changed` and
  `entity.changed` pushes, and the old task scheduler. The historical plan
  reads (`task.get`, `task.stages`, `task.doc`, `task.stage_doc`,
  `task.stage_diff`) stay for stored plans, and so do the `run.*` verbs an
  adopted worktree's review uses. A removed verb answers `unknown_method`.
  3.1.0 adds `agents.createdBy` (#216): an agent made by another agent's
  Build MCP call (`add_workspace_agent`, or `assign_task` to a new agent or
  workspace) carries `created_by` on its digest. Only the bridge's own
  callers set it; `agent.add` refuses the param. The SPA reads it off the
  cached rows (`spa/src/core/agentLineage.js`), on a machine whose greeting
  named the capability (see Capability gating): the creator's Agents panel
  lists those Build agents apart from its harness sub-agents, and an agent
  counts as running while any agent in its panel runs, transitively
  (`spa/src/core/agentLineageModel.js`).
  3.2.0 adds `project.update_source` (#228), which edits one source's label,
  base branch, remote and (past the first) folder. See Projects and sources.
  The SPA's settings sheet offers those edits only on a machine whose
  greeting names the verb.
  3.3.0 adds `sources.syncBase` (#267): each source row carries `sync_base`
  and `sync` (what the last sync of its base concluded),
  `project.update_source` takes `sync_base`, and `project.sync_source` asks
  for a sync now. See Projects and sources.
  3.4.0 adds `workspace.measure_sizes` (#273), which queues a size walk
  for the workspaces named (or all of them, or a project's) and answers at
  once; each size lands on the row as `lifecycle.size_bytes` with
  `lifecycle.size_measured_at_ms`. See Workspaces and worktrees.
  3.5.0 adds `updates.replaceDevelopmentBuild` (#322): the update status
  carries `can_replace_development_build` and `running_from_cargo_target`,
  and `bridge.install_update` takes `replace_development_build`. See Update
  and install. The SPA reads the status field off the cached status, so an older bridge (no field) gets the
  install script command instead of an Install it would refuse.
  It also adds `to` to a `moved` `task_action` on an agent's conversation
  message (#323), naming the destination column. Older messages omit it.
  3.6.0 adds `tasks.review.snapshot`, `tasks.review.get`, `tasks.review.diff`
  and `tasks.review.complete` (#328). Each verb is its own capability; review
  comments and Git actions arrive separately. Stale review mutations answer
  `stale_version`.
  3.7.0 adds `tasks.reviewComments` (#329): `tasks.comment` and MCP
  `comment_task` accept optional `anchor` (snapshot, directory, path, side,
  line), `reply_to` and `opinion` (snapshot and approve/request_changes verdict).
  These are ordinary task comments, with their metadata in the existing JSON
  comment record; old anchors keep their original snapshot identity.
  3.8.0 adds `tasks.review.act` (#330): per-source Merge and Push steps against
  saved commits. `tasks.review.get` also returns available destinations and
  persisted action results. Reading the destinations starts a fixed number of
  Git children however many remotes the source has, because every review adds
  one. The action capability is independent of review
  reads, comments and explicit completion.
  3.9.0 adds `fs.projectSources` (#359): `fs.tree`, `fs.read` and
  `fs.write` accept `project_id` plus `source_id`, resolving one configured
  source of that project. The pair is exclusive with workspace, run and
  worktree selectors. Existing project-only and workspace scopes keep their
  behavior; all source reads and writes use the same path containment checks.
  3.10.0 adds `tasks.bodyPrecondition` (#347): `tasks.update` accepts optional
  `expected_body_hash` alongside `body`, the lowercase hexadecimal SHA-256 of
  the exact UTF-8 bytes of the saved body. The bridge compares it under the
  app lock before applying any field changes. A mismatch refuses the whole
  update with nonretryable `stale_body`; the client rolls back its optimistic
  tick and refreshes the task. Existing callers may still omit the hash. The
  SPA sends it only to a machine whose cached greeting names the capability.
  3.11.0 also adds `rtc.candidateDiagnostics` and the `rtc.diagnostics` push
  (#369), reporting remote host/mDNS/srflx/relay counts and resolution reasons
  without addresses. These are additive changes in the same unreleased minor.
  3.12.0 adds `rtc.clientLanCache`, the optional paired `client_id` discovery
  hint on `rtc.offer`, and actual per-host connectivity-check diagnostics (#372).
  3.13.0 adds `fs.createDirectory`, `fs.uploadBegin`, `fs.uploadChunk`,
  `fs.uploadFinish` and `fs.uploadAbort` (#391), each announced by its verb
  name, plus the nonretryable `already_exists` error code. The new mutations
  create directories and stage binary uploads inside a resolved file scope.
  3.14.0 adds `workspace.set_locked` (#398), announced by its verb name,
  the Boolean `locked` field on workspace rows, and the nonretryable `locked`
  error code for removals held by the user's workspace lock.
  3.15.0 publishes `tasks.review.open`, `push`, `update`, `merge`, `close`,
  `reopen` and `refresh`, under the `tasks.review.` namespace (#405). Each is
  announced by its verb name; `tasks.review.pullRequests` separately announces PR
  mode, lifecycle, summaries and sync observations. Shared legacy reads remain;
  3.31.0 adds explicit retirement refusals for snapshot mutations. See Task reviews.
  3.16.0 adds `fs.createFile` (#433), announced by its verb name: one empty
  regular file in a resolved file scope, with `fs.createDirectory`'s fence and
  `already_exists` refusal. `fs.write` still only replaces a file it has read.
  3.17.0 adds `fs.projectSourcePath` (#360): `fs.tree`, `fs.read`,
  `fs.write`, `fs.createDirectory`, `fs.createFile` and `fs.uploadBegin`
  accept `source_path` beside `project_id` plus `source_id`, the path the
  source row carried when the client opened it. If the source has since moved,
  the bridge refuses the call with `conflict` instead of reaching the new
  folder. Beside any other scope it is `invalid_params`.
  3.20.0 adds `threads.leanActivity` (#496): optional `activity: "newest"`
  on `thread.page` ships one newest item per activity run, including the live
  tail, beside an exact full-run digest. Omitting `activity` keeps the bounded
  default. The mode applies to backward pages, forward deltas and newest
  deltas; `thread.activity` still reads the digest's span on demand.
  3.21.0 adds `git.projectSources` and `changes.projectSources` (#529):
  the `git.*` verbs take `project_id` + `source_id` + a required
  `source_path` for one original project source, and `changes.subscribe`
  takes scope `{kind: "project_source", project_id, source_id, source_path}`,
  whose items carry `project_source`. See Projects and sources.
  3.21.0 adds `sources.syncBasePath` (#530): optional captured `source_path`
  on `project.sync_source`, checked on admission and after queue/lock waits.
  3.21.0 adds `agents.projectWorkers` (#532): `agent.list {entity_id,
  include_project_workers}` (a verb again, after 3.0 retired the old one),
  `project_role` (`coordinator` or `worker`) on a project owner's agent
  digests, `pinned_agent_id` on its `agent.list` answer, and `project_role`
  on `agent.add`, which accepts only `"worker"` and only on a project's
  conversation owner. Every roster read that predates workers (board rows,
  the project list's conversations, `agent.remove`, and `agent.list` without
  the flag) carries a project owner's pinned coordinator alone. Task agent
  identities and inline task-notice identities also carry optional
  `project_role` (#536), retained independently of an optional name or live
  membership. This additive field shares the unreleased 3.21.0 minor; clients
  read it when present and need no separate dispatch capability. Without the
  field or exact cached pin membership, a captured project identity stays a
  generic agent with its saved ordinal/harness rather than claiming to be the
  coordinator. The `project_identities` contract entries on `tasks.get`,
  `tasks.list` and `thread.page` record the field and its `since: 3.21.0`.
  See MCP tools. 3.21.0 also adds `tasks.assignProjectAgent` (#533): the
  `new_project_agent` assignee kind on `tasks.assign` and `tasks.create`,
  and `operation_id` on `tasks.assign`, which a retry answers with the
  dispatch already made. A reused id asked of a different assignment is
  `conflict`.
  3.21.0 also adds `tasks.activitySessions` (#628): watched task records and
  board rows carry `session_started_ms` and `last_activity_ms` for the current
  eight-hour-gap activity streak, including silent content edits. Conversation
  sessions use that same gap; the user's device-wide session retains six hours.
  3.19.0 adds `unread.watchScoped` (#474): conversation and task unread
  counts exclude unwatched conversations and news from before the current
  watch began. Watch baselines persist separately from read cursors.
  3.18.0 adds the harness inventory (#434): `harnesses.list` and
  `harnesses.refresh`, each announced by its verb name, and the
  `harnesses.changed` push. See Harnesses and the agents' slice.
  3.11.0 adds `conversation.reset` (#358) and thread generations on conversation
  digests and responses. Generation-aware requests refuse a cleared thread;
  the reset capability gates the menu, its generation-aware cache handling,
  and the added request parameters on existing conversation verbs.
  The SPA's adapter claims `>=2.0.0 <4.0.0`: it calls nothing a 2.x bridge
  lacks (what 2.x added after 2.0.0 is capability-gated), so the app can
  roll before the bridge.
  3.21.0 also adds `tasks.waitingOn` (#558/#562), sharing the still-unreleased
  0.2.13 release: create-time dependencies, `tasks.waiting_on.add/remove/blocks`,
  and `retry_deferred_id` on assignment. Task answers carry graph-owned
  `dependencies` (forward resolution reasons, authoritative blocking, reverse
  count and a bounded detail preview) and saved `deferred_assignment` state.
  A closed prerequisite resolves with `resolved_by: "close"`; Done resolves
  with `"done"`. Closure briefs ask the recipient to assess and escalate on
  the task when unclear. The retired `tasks.link` public RPC stays retired.
  The SPA persists whether each device has ever advertised waiting-on support.
  A later greeting without it marks a downgraded bridge: ordinary new-workspace
  assignment is refused until current support returns. Never-upgraded devices
  retain legacy assignment; capable devices enforce prerequisites themselves.
- `session.hello` is answered on the session-control lane
  (`bridge/src/app/session_control.rs`), and by `session_hello` in
  `bridge/src/app/runtime/terminals.rs` for in-process calls. The reply carries `api_version`,
  `capabilities`, `push_events`, `events` and the `changes` subscription settings.
  It also records what the client said it was (`bridge/src/api/clients.rs`).
  Wire 3.22.0 adds `compaction.harnessThresholds`, the provider-map patch on
  `settings.set`, and typed `project.set_compaction` / `workspace.set_compaction`.
  Settings, project and workspace records carry raw `compaction_thresholds`
  and per-provider `compaction.inherited` / `compaction.effective` observations.
  Agent digests carry configured, inherited and active policy separately;
  `conversation.settings` also returns inheritance while overridden. The new
  `compaction.changed` device event carries only `scope` and `owner_id`.
  A client opts in through `changes.subscribe`'s `compaction.changed` kind
  only when the current greeting advertises the feature. Refreshing after
  subscription acceptance closes the missed-invalidation gap.
- `capabilities` comes from `capabilities()` in `bridge/src/api/mod.rs`: every
  registered v1 verb by its exact name, the legacy verbs (`LEGACY_METHODS`) and
  the named cross-verb features (`FEATURE_CAPABILITIES`, e.g. `agents.names`,
  `changes.subscriptions`, `errors.codes`), sorted. The SPA reads features off
  this list. It never probes.
- Rule, from the header of `bridge/src/api/v1/mod.rs`: additive changes in one
  release share one minor bump. Only a breaking removal or shape change needs a
  new major.
- A top-level param a v1 verb's params type does not declare is refused, never
  dropped: `invalid_params`, `unknown param: <name>`, with `details.params`
  listing every one (`parse_params` in `bridge/src/api/v1/mod.rs`; announced
  as `params.strict` since 1.24.0). So a new param is announced like any
  other addition, and a client sends it only to a bridge whose greeting names
  it.
- An unknown push kind refuses the whole `changes.subscribe` the same way:
  `invalid_params`, "Build cannot subscribe to <kind>: this bridge does not
  know it.", with `details.kinds` listing every unknown one (`known_kinds` in
  `bridge/src/api/v1/changes.rs`; announced as `changes.refusedKinds` since
  1.24.0). The SPA drops those kinds and re-subscribes once without them
  (`addDesired` in `spa/src/core/changeEvents.js`).
  Nested objects keep their own rules: a message context item's unknown
  field is still ignored, and its unknown kind refused.
- `PROTOCOL_VERSION` in `bridge/src/transport.rs` is a different number: the
  version of the sealed envelope that carries WebRTC setup messages, and all
  traffic with an app or bridge from before #2186.
- Hosted HTTPS uses a signed bridge claim capability independent of the
  application wire version (`bridge/src/http/hosted/claim.rs`). The issuer
  uses it to determine whether the device can claim a hosted address before
  an application session opens.

Webhook settings (#1519) are four optional methods behind the `webhooks.v1`
capability: `webhooks.list` (optional `project_id`, cursor pages),
`webhooks.calls` (one hook's redacted call metadata, cursor pages),
`webhooks.delete` and `webhooks.rotate` (each under a client `operation_id`
whose retry replays). Only the verified paired device's user may call them;
the hosted reads are authoritative, with local progress overlaid by delivery
id. A rotation's secret crosses only in that one reply, never in a cache,
log or ACK-confirmed method. `webhooks.changed` (`{project_id, hook_ids,
revision, truncated}`) is metadata only: it invalidates a scope and clients
re-read. Request and
response fixtures live in `fixtures/api/v1/`.

The registry keeps hook state honest; refusing a call is delivery's job. A
removed agent, task or plan marks its hooks `target_missing` at once, with no
network call. The retirement worker, off the app lock, then deletes each of
this device's `target_missing` hooks on the hosted side; a reservation whose
reply was lost is first recovered by replaying its registration key. A hook
stays `target_missing` until a delete commits, so one that fails, including
after a late registration reply, is retried at the next boot or registration
with its first delete request. A re-pair marks the old pairing's hooks
`pairing_replaced`, readable but immutable; this bridge never calls the hosted
side for them, since they belong to another device's identity. A delete whose
hosted reply says conflict or not found settles locally only after a hosted
list shows the hook revoked or absent.
Delivery refuses a call for a revoked or missing target at claim time and
again just before admission (see [Webhook delivery](#webhook-delivery)).

### Webhook delivery

A paired device with a task store runs one background service that takes
sealed webhook calls from the hosted service to its agents
(`bridge/src/webhook_runner.rs`, `bridge/src/webhook_socket.rs`). It works
with no browser connected. The daemon builds it in
`bridge/src/app/webhooks/device.rs`. That builder shares the hook controls'
keyring and script root, and the service is spawned only after update
probation and the startup secret-profile cleanup.

- **Startup.** Calls the last process left running return to pending (the
  last attempt instead settles `script_interrupted`). Only then does the
  socket dial. The runner claims nothing until a fresh welcome gives the
  socket gate this connection's hook list.
- **Receipt.** The socket commits each sealed call to `webhook_inbox`
  before it answers `stored`. `stored` means the device has the call, not
  that the call was delivered.
- **Claim.** The oldest call passes the gate's hook list, the local hook
  registry, which resolves the run behind the hook, and the agent roster.
  The call is then opened with the device keyring. The registry and the
  hook list are checked again before the pinned script runs off the app
  lock. The script gets the trusted receipt time, so it can check a
  provider signature's freshness.
- **Admission.** Each tick first reads, off the app lock, whether any
  message is due. An idle tick stops there: it takes neither the lock nor
  its exclusive Device scope, and never waits on the store's writer while
  holding them. Otherwise, under the app lock the drain reconciles the
  message's operation id first, then checks the hook list, the registry,
  the hook list again and the roster. Only then does it post the script's
  answer to the agent, as the webhook rather than as the user.
- **Delivered.** A call counts as delivered only once that message is
  durable. A lost reply or a crash after the post is reconciled by the
  operation id, so each delivery posts at most one message and the script
  never reruns for a post retry.
- **Outcomes.** They reach hosted history by status and code only: no body,
  output or headers. The pairs are `delivered`, `script_failed` (with
  `script_exit_nonzero`, `script_timeout`, `script_output_invalid`,
  `script_setup_failed` or `script_interrupted`) and `refused` (with
  `decrypt_failed`, `hook_revoked`, `target_missing`, `target_closed`,
  `target_mismatch` or `delivery_failed`, which follows ten failed posts).
- **Interruptions.** A disconnect, a shutdown or a store outage leaves a
  call or message where it is, uncharged. A hook that is gone from the
  latest welcome, or whose local row is missing or unreadable, is refused
  `hook_revoked`.

`bridge/src/app/tests/webhook_end_to_end.rs` runs this whole path, from a
fake hosted socket through a real pinned script to a real agent, for
delivery and for each failure code.

**Crashes.** A bridge that dies mid-script reruns the script after restart
(at most three attempts per call), and an attempt fence discards any late
settlement from the dead attempt, so one call still posts at most one
message. Scripts should therefore be safe to run twice. The script dies
with the bridge (parent-death `SIGKILL`), but its own background children
do not inherit that. They are ended only by the installed unit: the
generated unit sets no `KillMode=`, so systemd's default `control-group`
kills every process left in the unit's cgroup before the restart
(`bridge/tests/webhook_unit_kill.rs`, run with `--ignored`). A bridge run
by hand or under another supervisor has no such guarantee: a script's
background child can outlive it. That is the unmanaged-run residual.

**Platforms.** Scripts run only where confinement is built in: Linux on
x86_64, which CI tests, and Linux on aarch64, whose seccomp filter is
compiled in but has never run in a test. On every other platform,
including macOS, hook registration is refused before any endpoint or
secret exists. Existing
hooks stay listable and deletable, and a delivered call settles
`script_failed`/`script_setup_failed` with no process started.

#### The hosted queue

The hosted side (`skriftapp/buildapp/webhook_queue.py`, contracts in
`skriftapp/WEBHOOK_DEVICE_CONTRACT.md` and
[`planning/v2/Webhook Socket Protocol.md`](<planning/v2/Webhook Socket Protocol.md>))
seals each call to the device's recipient key before it commits, so the
database only ever holds ciphertext. A call's lifecycle:

- **Accepted (202).** The queue committed the sealed envelope as `pending`.
  A sender retry with the same sender key within 30 days answers
  `duplicate: true` with the first call's id (the same key with another body
  is a conflict); a call without a sender key is never deduplicated.
- **Stored.** The bridge's `stored` frame moves the call to `stored` and the
  envelope is purged in the same transaction. The answer (`applied`,
  `already_applied`, `refused`) is sent only after that commit; a storage
  error sends nothing, so the bridge resends. Several sockets or replicas
  for one device store a call once.
- **Settled.** The device's outcome (`delivered`, `script_failed`,
  `refused`) is kept by status and code only.
- **Closed by the server.** The sweep, which runs on every replica every
  60 s with or without a device connected (one at a time on PostgreSQL),
  expires `pending` calls seven days after receipt, cancels open calls
  whose pairing was replaced, and purges finished rows after 30 days. A
  `stored` call is never expired: the seven days cover only the wait for
  the device's receipt. Delete cancels every open call (pending and stored).

Recovery: replicas share nothing but the database. A bridge that fails over
reconnects to any replica, which resends every `pending` call oldest first;
wakeups are hints, and a 15 s recovery pass makes a missed one cost latency
only. Hosted and bridge crashes at each step land in
[`planning/v2/Webhook Security Checklist.md`](<planning/v2/Webhook Security Checklist.md>),
which lists the tests that cover them.

**Fingerprint key.** A 32-byte key keys the sender-key and content MACs
that recognise retries, and signs history cursors, so every replica and
every restart must use the same key for the whole 30-day retention. It is
independent of hook credentials, which rotate without touching it. The app
makes and keeps it (`webhook_fingerprint_key.py`); there is no deployment
step.

- *First use.* When webhook work first needs the key and none exists, the
  app generates it and commits it with an "initialised" marker
  (`hosted_webhook_key_marker`) in one transaction. Unique constraints settle
  replicas that start together: one commit wins, the others read its row.
  Empty tables alone are not first use: a key is generated only by a process
  that has opened no key, over a queue that holds no call, with no key file
  mounted. The marker, the wraps and whether the queue holds a call are read
  in one statement.
- *Wrapped.* The key is stored only wrapped (`hosted_webhook_key_wraps`):
  AES-256-GCM under HKDF-SHA-256 of the app secret (`SECRET_KEY`) with a
  versioned label, a random nonce per wrap, and the build channel, queue,
  key id and wrap version as authenticated data. Each wrap also records an
  HKDF-derived id of the app secret that made it, which reveals nothing
  about the secret and tells a wrong secret apart from damage. Installations
  that share a channel and an app secret are not separated by the wrap.
- *Never a second key while the first is in use.* A marker without a wrap,
  a wrap without its marker, a wrap a configured secret made that fails
  authentication, an app secret that matches no wrap, key rows gone from
  under a queue that holds calls or a process that has opened a key, and a
  stored key other than the one the running process opened each raise
  `KeyUnavailable`. Intake answers 503 `intake_unavailable`, the device's
  HTTP routes that need the queue (listing hooks, registering a hook and
  call history) 503 `webhooks_unavailable`, and a new delivery socket closes
  with 1013, while the rest of the app works, credential rotation and hook
  deletion included; the error log says which case it is, and names any
  other failure by its type alone (`webhook_queue_provider.said_of`). A socket that is already connected
  keeps its queue until it reconnects. The sweep uses only the database and
  continues. The stored rows and the mount are read on every call and
  unwrapped only when they change, so a running replica closes and recovers
  with its rows without a restart. The app secrets are read once, when the
  store is built (`key_store_for_app`), so a corrected secret needs a
  restart. A running process remembers the stored key from the moment it
  opens it, and that key never changes under it. A process that has just
  started remembers nothing: it accepts any complete, consistent rows its
  app secret opens, and cannot tell whether they belong to the calls the
  queue holds.
- *The mounted file.* Earlier deployments mounted the key at
  `WEBHOOK_FINGERPRINT_KEY_FILE`. A valid mounted key is imported unchanged
  when no key is stored, at startup or on first use, and the mount is
  optional afterwards. A file that is present but invalid, oversized, or
  that differs from the stored key closes webhook work on the replica that
  sees it; only a setting that names no file counts as no mount. The
  refusal for a differing file says what the rows record (how the stored key
  came to be, and whether the oldest held call's time is before, the same
  millisecond as, or not before the key's) and never which key to keep. A
  process that has seen the two differ never imports the mounted key.
- *Rotating the app secret.* The app takes `SECRET_KEY` and, during a
  rotation, `WEBHOOK_ROTATION_SECRET_KEY` (the secret being replaced). It
  opens the key with whichever has a wrap and writes a wrap of the same key
  for `SECRET_KEY` only, keeping the wrap it began from and removing older
  ones. A key first made or imported while both are set is committed with a
  wrap under each, `SECRET_KEY`'s the newer, so both sides of the rollout
  and a rollback open it. A wrap newer than that one is never displaced: the rotation is
  refused before anything is written. While the rotation secret is set, each
  replica checks the stored key at startup and every minute after, with no
  webhook call: it writes `SECRET_KEY`'s wrap if a key is stored, logs that
  none is stored otherwise, and never generates a key. With one app secret the
  key is read at startup and on webhook calls only. A rotation without the
  other secret
  matches no wrap and closes webhook work; it never makes a key. Rotation
  does not revoke access: the key is unchanged, and an old secret with a
  backup from its time still recovers it. The procedure is in
  `deploy/k8s/dev/README.md`.
- *Restore and loss.* A restored database brings its key back and needs the
  app secret it was written with; records written after the backup are lost,
  so retries of calls accepted after it can be stored a second time. The
  marker lives in the same database, so a freshly started process over a
  database with no key rows and no calls (a fresh one, or a snapshot from
  before first use) gets a new key. Retries of calls received under the old
  key within 30 days are then stored a second time, and outstanding history
  cursors stop working. Downgrading the key's migration is refused while
  the queue holds calls under a stored key.
- *Who holds it.* Anything with both the app secret and database access can
  unwrap the key: the app, the migration Job, and whoever can read the
  `build-app` Secret and reach the database. A key holder could tell a
  hook's retries apart from new calls and confirm a guessed body against the
  `content_mac` of a stored row. Payloads stay sealed to the device.

The log names what happened and which wrap versions exist, never the key,
an app secret or a stored value.

**What hosted storage, logs and history see.** Envelopes (until the device
stores them), the hook's label, project and target agent ids, body size,
times, status and code, plus the two MACs. Never a body, header, script
path, script output or agent message. Logs carry fixed messages, refusal
codes and error types only.

### Sealed push content

A browser push (#191) says what happened (#200): a task's `#N title` and the
first line of its news, or an agent's name and the first line of what it
said, with a deep link to the task or the conversation. The api, the push
service and every log see only ciphertext. The exact scheme, its failure modes
and its controls are
[`planning/v2/Push Content Security Checklist.md`](<planning/v2/Push Content Security Checklist.md>).

- The browser makes one non-extractable ECDH P-256 key per push subscription
  (`spa/src/pushKeys.js`), keeps it in IndexedDB for the service worker, and
  registers the public half with each bridge that announces
  `push.registerKey`, after every greeting (`spa/src/core/pushKeySync.js`).
  A subscription is named by `sid = b64u(SHA-256(endpoint))`, so the bridge
  never sees the endpoint and the api needs no new column.
- The bridge keeps the keys in `push_keys` (store schema 11,
  `bridge/src/store/push_keys.rs`, at most 32). `spawn_notify` builds the
  content (`bridge/src/notify/content.rs`, `bridge/src/app/board/agent_push.rs`,
  `bridge/src/app/tracker/push.rs`) and hands it to a spawned task. An
  agent's content leaves resolving its workspace's path on disk to that task.
  The task seals the content per key off the app lock within a 1 s budget,
  padded to a fixed 1024 bytes so no blob's length says which event happened
  (`bridge/src/notify/delivery.rs`, `bridge/src/notify/seal.rs`), signs a
  challenge that binds the sealed digest, and forgets the keys the api reports
  unknown. Any failure sends the #191 generic notify.
- The api (`skriftapp/buildapp/web_push.py`) checks only the shape of each
  blob, forwards it byte-identical to its subscription, and never decodes or
  logs it.
- The service worker (`spa/public/sw.js`) opens the blob (AAD-bound to sid,
  kind and entity id; freshness window; nonce replay store) or shows the
  generic copy. A click reaches an open window as a `build.push.open` message,
  which `spa/src/push.js` accepts only from this origin's service worker and
  only for an `/app/#/` link. A cold start opens the link with a `from=push`
  mark that the router takes off the URL (`takePushOpenMark`). Either way that
  open lands the linked conversation on its unread line, just like every
  other chat opening (including switches, reloads and background resumes).
- The browser registers the notification public key over an authenticated
  bridge connection. A TLS terminator can see the registered public key,
  including Cloudflare on hosted HTTPS. The non-extractable private
  key stays local. The seal alone does not authenticate the sender.

### Inbox spaces (#1049)

A project belongs to one space. The bridge keeps its opaque `space_id` in
the project configuration, both project list paths and the device registry.
An old project with no field belongs to `default`. An unknown ID stays
separate, including while the app cannot read the account document. A
space is a display filter. It grants no new project access.

- API 3.96 supports `space_id` in `project.create`,
  `environment.create_project` and the first project of `environment.create`.
  The creating mutation publishes the assignment with the project.
  `project.set_space` commits the configuration before invalidating project
  lists and pushing `project.space_changed`. Refresh the whole list on that
  signal because consecutive invalidations can coalesce. Older bridges omit
  `spaces.v1`. An HTTPS opening must also offer all three optional routes.
- The signed-in app gets the account key over a verified bridge connection
  with `space.key_get`. The first `space.key_install` wins on that device.
  The vault slot belongs to the configured issuer, approved user and device.
  The bridge obtains the owner from the pairing service. Both methods require
  write authority and stay out of the durable operation journal.
- `GET /api/spaces` returns revision zero and null ciphertext until first
  save. The app creates a 32-byte random candidate only after this answer,
  keeps it on one bridge before saving, and copies the winning key to empty
  bridges. Existing keys survive conflicts. AES-GCM authenticates the account
  and resulting revision. `PUT /api/spaces` takes the expected revision and
  base64 ciphertext. One conditional insert or update wins, others get 409.
  The server never needs the key, names, icons or project membership.
- `spa/src/core/spaces.js` paints synchronously from account-scoped local
  storage. Each window keeps its own selection in session storage, using
  the browser's last selection only at first open. `spacesSync.js` refreshes
  on boot, greeting, return and visible periodic checks. Idle checks send
  `X-Build-Spaces-Revision`. An unchanged reply omits ciphertext and costs
  no bridge key read. Greetings and edits fetch the full record. Only a
  failed repair on a still-connected bridge triggers a periodic repair retry.
  Offline bridges wait for their next greeting. Bridges without `spaces.v1`
  need no repair. A storage event adopts newer settings without following
  another window's selection.
  The encrypted document carries deleted IDs. After a successful save and on
  reconnect, conditional moves to Default compare `if_space_id` to avoid
  overwriting a subsequent choice.
- Sealed push plaintext v2 includes account and space IDs. Earlier workers
  reject the unfamiliar version. The new worker asks every app window and
  requires agreement. Silent visible windows suppress wording. A frozen
  hidden window or no open windows use the last choice from the
  push database. Unknown scope gets generic wording except for legacy pushes
  when the last known account has only Default and no unresolved moves.

See [Inbox spaces security checklist](<planning/v2/Inbox Spaces Security Checklist.md>)
for key conflicts, local data, hosted tunnel trust and replay limits.

### Inbox pins (#948)

The two pin methods take a required boolean `pinned`. A conversation write
uses the same entity, agent and optional thread guard as snoozing. A task write
names the task. Only a transition to pinned records the bridge clock. Both
kinds of record expose `inbox_pinned_at` as a UTC RFC 3339 timestamp with
nine fractional digits, omitted when unpinned. The conversation reply returns
the agent ID and optional timestamp. The task reply includes the full task.
A pin leaves activity times, notifications, read marks and the task
timeline unchanged. Normal roster and task synchronization carries the change to peers.
The Project Builder's `pinned_agent_id` is independent of Inbox placement.

### Snoozes (#344)

A snooze quiets a task, a chat or one alert (#748). Messages, unread records,
read marks, levels and the agent's work continue. A single-alert snooze applies
only to that alert ID, even when another question arrives in the same chat.

- **The fact.** `snooze: {"until": <RFC3339 UTC> | null}` is stored on the task
  or agent record or on the alert itself, so it survives restarts and reaches every paired client
  through the usual rows and pushes. `null` lasts until the user ends it.
  Absent means not snoozed. It is present whether or not the item is watched,
  so a client can list every snoozed item. An agent's snooze sits on the same
  owner and agent record as its Watch. Done, Close, unwatching and a
  conversation reset all keep it.
- **The verbs.** `until` must be named: leaving it out is refused, so a client's
  slip cannot silence an item for good. A malformed time, or one that isn't in
  the future on the bridge's clock, is `invalid_params`. Snoozing again
  replaces the end, and ending a snooze that isn't there succeeds.
- **The end.** A snooze is over at `until` itself. No timer runs: the bridge
  compares clocks when there is news, nothing is pushed at the deadline, and
  the expired value can stay on the record. Clients compare `until` with their
  own clock and refresh at the deadline and on resume.
- **Suppression.** The bridge sends the web pushes, so it withholds them there
  and a closed browser stays quiet too. `bridge/src/app/board/attention.rs`
  (agents) and `bridge/src/app/tracker/push.rs` (tasks, mentions included) ask
  before a push starts. `bridge/src/notify/delivery.rs` asks `SnoozeGate`
  (`bridge/src/snooze.rs`) again just before the POST, so a push already being
  prepared stops when the user snoozes its item. A withheld push is dropped and
  never queued, so nothing is replayed when the snooze ends. Alerts a client
  raises itself are the client's to withhold.
- **One alert.** Only the user holding an open alert can set or end its snooze.
  `Store::set_alert_snooze` changes the saved alert and drops a pending push.
  `AlertService` publishes its revision with `alerts.changed`. No notice goes to
  an agent. The phone checks both the source and individual alert IDs at
  departure. A snoozed alert stays open and may be answered or cleared. Ending
  it in any way clears its snooze. Losing the conversation removes an indefinite
  snooze if the alert becomes detached, since Needs you is then its only home.
- **Counts.** `watched_unread_total` in `tasks.counts` stays raw.
  `snoozed_unread` beside it (project level only, always present) says how much
  of that total is snoozed: `[{"until", "unread"}]`, one entry per distinct end.
  Clients subtract the entries still ahead on their own clock. Past 256 finite
  ends, the latest share one entry under the earliest of them, so a badge can
  show news early but never hide it too long. Snoozing advances the task query
  basis like any task write.

`conversation.complete` records the user's own ending of a chat beside the
agent's Complete (`user_completion` in `bridge/src/thread/conversation.rs`). It
returns the chat's `ended_at`, and an already ended chat keeps the one it has.
It answers `conflict` while the agent is working. The next sent message or a
reset clears it; Build's own notices do not.

### Alerts and levels

An alert is something an agent, or Build, needs the user to see: an **ask**
wants an answer, an **update** only wants to be seen. A **level** on each agent
and task says what reaches the user from it. The rules are in the
[Alerts and Levels Contract](<planning/v2/Alerts and Levels Contract.md>), and
`fixtures/api/alerts/rules.json` holds the cases `bridge/src/alert.rs` and the
store tests both run.

- **Levels.** `messages`, `alerts` or `muted`, stored beside who set it
  (`RecordedLevel`; the setter never goes on the wire). The older `watched` is
  kept in step: true above `muted` for an agent, at `messages` only for a task.
  A record without a level reads it from `watched`, so no migration pass has to
  finish before it is right. No comment or mention follows a task any more.
  Only the user changes a level after creation, with one exception: a task or
  review assigned to the user moves to `messages`, set by Build, unless they
  picked its level (`bridge/src/tracker/given_to_user.rs`). It then comes up
  unread and the phone hears of the assignment. Handing it on leaves the level
  alone. `Store::follow_work_for_the_user` does the same once, silently, for
  unfinished work assigned before #533. Bridges before levels recorded an
  unwatch only on the timeline, so that pass first writes `muted`, set by the
  user, on every task whose latest watch entry is the user's own `unwatched`
  (#559). A level picked for a conversation nobody is on yet waits on its
  roster (`first_agent_level`) for the first agent.
- **The table is the truth.** `bridge/src/store/alerts.rs` and its modules own
  the alert rows. A thread message or comment never stores its alert; reads add
  it. The alert is raised in the transaction that stores the message or comment,
  under an id derived from it, so a retry raises nothing twice.
- **Snoozing.** The user's optional snooze travels with the app's copy of
  the alert. Agent tools omit it. It has no role in routing, pending asks or
  resolution. See [Snoozes](#snoozes-344).
- **Settling.** `StoreWriter` runs `alerts::settle` before every commit. It
  works out from the rows the write touched who holds each alert, what its place
  is now, and whether a removed thread withdraws it or leaves it detached. A
  write that ends an alert stores the resolution and the notice owed in one
  commit, so the first resolution wins and a restart loses no answer. An alert
  watches every row its place and holder came from, with a digest of the facts
  that decide them (`venue::facts`: level, creator, pin, title, thread, run
  state). Only a write that changes the digest works the alert out again, so an
  ordinary message costs the same however many alerts are open.
- **Archive and deletion checks.** `store/alerts/admission.rs` loads the
  stable project key from each alert's context at store open. Resolved alerts
  keep their keys so retries see the same checks. The writer tracks changed
  IDs in a connection-local temporary table and publishes their final keys or
  removals only after commit. Rollback preserves the previous keys. The guards
  read this map without waiting for SQLite. An unreadable binding or a busy
  map during publication refuses the action. An absent alert still reaches
  the handler's unknown-alert check.
- **Opening the store.** `alerts/migrate.rs` backfills once in batches. Every
  open then catches up with what an older bridge wrote in between, silently: it
  raises pending asks and newest offers that have no alert, closes alerts whose
  ask or condition ended, and routes the rest again. An open with nothing to
  catch up on writes nothing.
- **Who removed an agent.** The user removing an agent, workspace or project
  withdraws the alerts in those threads. An agent or a cleanup doing it leaves
  them open. The callers pass the `Actor`. For one agent the write that takes it
  off the roster also records who asked (`RunNotice::UserRemoved`). Deleting a
  workspace or project passes the `Actor` to the delete, which records it in the
  same transaction.
- **Build's own alerts.** `alerts/conditions.rs` keeps one row per condition and
  episode: a crash, a failed start, exhausted usage and an undelivered review.
  Being assigned to the user raises nothing; every open takes back the asks an
  older bridge raised for that, telling no agent. A start that failed before there was
  an agent is raised on the task. A failed start or delivery stays open while
  the same hand-off is retried, and ends when it arrives or the task goes to
  somebody else. A crash is an agent's process going away mid-turn on its own. A
  Build restart, Build stopping (`SessionLoss::BuildStopped`), Build closing the
  session itself (`SessionLoss::Closed`) and a Git action of the user's that
  failed are news and raise nothing. A turn the harness reports as failed, such
  as a sign-in or API error, raises the same alert before its message is posted,
  so the phone hears of it once.
- **Sending.** `AlertService` (`bridge/src/app/alerts/service.rs`) works from
  what the store saved: `alerts.changed` to the apps, one phone notification per
  alert, and the ending to the agent that raised it. An answer to an ask in a
  thread is posted there as the user's reply; anything else is one notice from
  Build (`bridge/templates/messages/alerts/`). When the user answers a task ask,
  the raising agent's notice also stores `task_ask_answer` for chat display
  (#806). It keeps the alert ID, task and comment, question, chosen labels,
  custom text and resolution time. The delivery copy omits this field so the
  agent receives the same notice. The message and the queue row it settles
  are stored together.
- **Unread.** At `messages` an item counts as before. At `alerts` it counts the
  open alerts the user holds. At `muted` it counts nothing. Needs you and the
  panel still show an ask on a muted task when the user holds it.
- **Passed up.** `surface_alert` hands an alert from the agent holding it towards
  the user (`store/alerts/surfacing.rs`). It stays the same alert, placed
  where it was asked; the optional `surfaced` list says who passed it up, with their notes.
  From then on `AlertSurfacing::next` chooses the holder instead of
  `AlertRouting::route`: the user when the last agent to pass it up is above
  `muted`, else the nearest owner that has not had it. Once the user holds it no
  level change takes it back. When it ends, the agent that asked gets the answer
  and each agent that passed it up gets one notice.
- **Older apps.** `ask_pending`, `mentions_user` and `has_pending_asks` come from
  the open asks the user holds. `tasks.dismiss_ask` clears the alert, and the
  watch verbs set `messages` or `muted`.
- **Owners.** What a level keeps from the user goes to the owner: the agent that
  created an agent or filed a task, else the Project Builder (`venue.rs`, which
  asks `venue::available` whether that agent can still be told).
  `AlertRouting::route` decides who holds an alert. There is one owner, its own
  level does not matter, and mutual creators do not loop: everything an owner
  hears is a notice from Build, and no notice is ever rerouted. Build passes no
  alert up by itself.
- **What an owner is told.** `alert_notices` queues a `handed` or `taken` row
  when an alert changes hands, and one notice lists every alert that moved
  together. `alert_posts` (`alerts/posts.rs`) queues a plain message the level
  keeps from the user, and every Blocked report whatever the level. Both are
  written with the change that caused them, so a restart loses none, and the
  owner is chosen again if it goes before it was told. A Blocked report with no
  owner raises an ask for the user. A plain comment on a muted task goes to the
  owner as an ordinary tracker notice. `courier.rs` delivers the queues and
  wakes the owner. A notice overtaken by an answer is followed by a correction.
- **What the agent that asked is told.** Its ask was answered, dismissed or
  withdrawn. It stopped to wait for that, so `write_awaited_notice` starts its
  turn at once and any notice still settling goes with it. Everything the
  courier tells an owner waits out the 30-second settle window.
- **Agent tools.** `post_thread_message` and `comment_task` take an `alert`.
  `list_alerts`, `answer_alert`, `surface_alert` and `clear_alert`
  (`mcp/alert_tools.rs`, `app/alerts/agent_tools.rs`) work on alerts the caller
  raised or holds. Only the agent holding an alert can surface it. The
  first resolution wins and records who gave it. `Waiting` is refused without an
  ask attached or already open. An agent or task made by an agent starts
  `muted` unless its creator passes `level`; a Project Builder starts at
  `messages`. What agents are told about posting lives in
  `bridge/src/alert/words.rs`, and tests hold the templates to it.
- **The switch.** `ALERTS_ENABLED` is on. Turned off, the writer keeps every alert
  with the user, sends no phone notification for a suppressed one, and reroutes
  nothing. The agent tools work either way.

### Task custody

The daemon starts the custody service alongside its other background services.
A saved restart roster holds custody until the resume path has admitted its turns.
A committed task publication wakes the service. A periodic pass also observes agent
lifecycle changes and retries after a restart. The service reads indexed
pages of active task facts, plus parked prerequisites, on a read-only connection, checks the current
project roster and runtime, and revalidates the facts in the transaction
that saves each conversation notice and its private receipt. The holder's
quoted comment is read with the app mutex released. The service rechecks the
addressed recipient when it reacquires the mutex. The receipt check reads
the maintained required-child counts and seeks eligible linked
reviews through a partial index on task summaries.

Unassigned or unavailable work can notify a project agent immediately,
including when it waits on a prerequisite or user decision. Active assignment
provisioning suppresses nudges. Assigned work gives the holder five quiet
minutes and respects observed work, dependencies, required children, user
asks and current reviews. A linked review with requested changes carries the
author's reminder. For approval, the merge owner is the current assignment
actor of the review's current parent task, or of the review if it is standalone.
A workspace agent can own the merge. Other notices go to a project-level
agent. The filing project agent and Project Builder are fallbacks. User-held
work is exempt. Receipts persist the current assignment or approval and repeat
after 15, 30 and then 60 minutes while the same situation continues. Notices
carry Build authorship and live in the recipient's conversation. Each reason
has its own headline with the task number for the collapsed thread row. The
stall clock recognises new notices by their stable footer and stored notices
by their original opening line.

A prerequisite parked in Backlog (Later included) or Ready with no assignee
gets the same notice as soon as held work (assigned, In progress or In review,
or with a deferred held assignment such as `new_workspace` still pending)
waits on it through an unresolved edge, so a filed blocker cannot park
silently; the action asks for an assignee or for the wait to be removed. A
pending held assignment on the prerequisite counts as assigned. The edge test
is the same unresolved predicate dependency reads use, so a `review_approved`
wait stops counting once its review is approved. Parked candidates are paged
on their own cursor, after the active pass, from a partial index on the
project's task summaries (open Backlog or Ready with a nonzero
`blocks_count`), so Backlog tasks nothing waits on and other projects' edges
cost nothing. The card records the first qualifying wait (dependent and edge
row) only so the locked recheck can read that one edge by key; a review's
parent card reads no waits at all. The episode is the run of qualifying waits:
waiters joining or leaving while others wait keep its backoff. The run ends
the moment it empties, between sweeps too. Store triggers mark the
prerequisites a write may have released: an unlinked edge, a held waiter that
stopped qualifying (closed, Done, moved back, unassigned, or a lapsed held
handoff; a write to a waiter that still qualifies, or never did, marks
nothing), and a recorded change to the prerequisite that can move its
resolution (a `tracker_dependency_reconcile` row for Done or closed changing,
or for a review or assignment change that can resolve or re-open an approval
wait; a rename or other edit marks nothing). Only prerequisites with a parked receipt are marked, and a waiter's
mark names that waiter. Just before every writer transaction commits, the
writer settles each mark from the final state: a mark whose waiter still
qualifies is settled by that one edge, read by key, without reading the
prerequisite's other dependents; otherwise the receipt is deleted if the task
has no qualifying wait. So a value that drops and returns inside one
transaction (a replaced handoff) keeps the backoff, while an approval that clears the wait
ends the episode even if changes are requested before the next sweep. A wait
that starts afterwards gets a fresh first notice even if SQLite reuses the
edge's row id. Each sweep also first
deletes (`end_parked_custody`) any parked receipt left with no qualifying
wait: found on a reader, and the writer rechecks only those tasks' own edges. The idle notice quotes the
latest comment on the task by the assignee it names (the pinned coordinator
for a project-agent assignee), capped at 600 characters, read on a reader
through an author-keyed comment index only once backoff makes a notice due, as
its stated reason: the task is where the blocker rule puts that reason, and a
`Blocked` thread report is private to the holder's conversation and need not
be its last word on the task. Agent templates, and the cold prompt of a direct delivery
such as a task assignment, tell an agent to record each blocker on its
task first: a `waiting_on` link for other work (after moving its own task to
Ready; the store refuses the link on an active task and its refusal names that
move, and creating an active task with an unfinished wait is refused with a
retry as Ready; both keep the `conflict:` prefix), a comment with an ask alert for the user's decision, or a comment before
`Blocked` for a problem only the coordinator can fix (a coordinator that
cannot fix it asks the user on the task).

### Stores and persistence

- **SQLite**: `bridge/src/store.rs` opens `build.db` in WAL mode in the tasks dir
  (`BRIDGE_TASKS_DIR`, default `~/.build/tasks`). Tables are defined in
  `bridge/src/store/schema.rs`, and each area has its own module under
  `bridge/src/store/`. The upgrade sequence runs when the store opens, in
  `bridge/src/store.rs`: it adds hoisted columns, applies the schema,
  reclassifies stored items, and stamps `schema_version`.
  `bridge/src/store/migrations.rs` holds the column helper
  (`add_hoisted_column`) and the tests' old-version fixtures. The substantive steps live beside
  their tables: `migrate_agents_to_v6` in `bridge/src/store/entities.rs` and
  `ensure_operation_receipt_columns` in `bridge/src/store/operations.rs`. The
  store refuses to open a newer schema before applying pragmas or DDL. The
  normal startup schema is 31 (vault allocation accounting and successor audit).
  The first vault edit publishes schema 32 to fence earlier readers.
  Schema 30 added secret edit metadata, receipts and audit. Schema 29
  added task-secret stage and owner storage. Schema 28 added secret-bearing
  task write receipts. Schema 27 added environment secret grants
  and config-owned membership projections. Schema 26’s
  creation write-ahead effect-evidence migration marks
  older pending creation records without proof as unknown. Binaries supporting
  an older schema refuse the newer store before startup writes.
  Task-summary initialization and its
  completion marker run during Store startup before the writer and read pool are
  published. Before opening state, `serve` takes a nonblocking, exclusive
  process-owned advisory lock on `bridge-instance.lock` at the channel state
  root, the configured task-state root, and the resolved task store's parent
  when it differs. The daemon opens the resolved store path. The files stay
  in place and the kernel releases the locks when the process exits,
  including after runtime shutdown. Deploy and rollback stop the old unit
  before starting its replacement. Older binaries need the same
  stop-before-start discipline.
  `buildctl migrate` apply and rollback still require both units stopped, and
  treat a leftover lock file as operational metadata. Live migration preview
  and the online backup subcommand read through SQLite without taking the
  daemon's lock or running startup maintenance.
- **JSON files**: projects and settings in `~/.build/config.json`
  (`bridge/src/app/config/`), the device identity in `~/.build/identity.json`
  (`bridge/src/identity.rs`), workspace manifests `.build-workspace.json`
  (`MANIFEST_FILE` in `bridge/src/workspace.rs`), and update status and job files
  (`bridge/src/update/`).

Environment records are private bridge config state (`app/environments/`).
Config load migrates each legacy project, parked entries included, into its own
environment before serving. A stable `project_key` initially equals its old
canonical home path. Identity consumers resolve opaque keys through
`AppState::project_by_key`; filesystem consumers use the resolved home/source
directory. Tracker rows, persisted runs/plans, summary pools, review delivery,
archives and SQL project mappings retain that key. Recovery never registers a
project from a record: an unresolved key keeps the repo-missing behavior. Stage
reads fall back only to a resolved project home; a surviving recorded checkout
remains readable. Project workers require a live binding and available home.
Project scratch hashes opaque keys; path-derived legacy keys preserve the original
native path bytes and basename, including non-UTF-8 paths. Siblings keep distinct scratch.
The per-usage inventory is `planning/v2/Environments Identity Audit.md`. The
registry keeps environment-owned source references and their monotonic counter,
plus project-owned added sources, and projects retain an effective-source read
projection for existing call sites. Source configuration transactions stage
environments and project projections together while keeping orchestrators live.
`set_isolation` writes only the project override; `initialize_legacy_isolation`
handles legacy config load. Effective isolation resolves the project override,
then the environment setting, then the device default.
Unavailable legacy homes retain their absolute spelling on any resolution error
and stay parked. When a home returns, a key equal to its stored path follows the
canonical home; an opaque sibling key stays unchanged. Legacy path lookup prefers
the project whose key equals that home over siblings registered there first.

S2.2 privately registers `environment.delete` and the optional
`project.delete {tasks:"delete"}` mode without a wire-version bump. Environment
deletion counts live and parked projects, archived entries included, and refuses
with `Delete its N projects first` until empty. It removes only the registration,
preserving source folders. `revoke_environment_secrets_before_delete` is the
S2.1 retirement seam: it calls `StoreWriter::secrets_retire_environment` in
its own FULL writer transaction before config persistence. A retirement failure
leaves config, registration and grants intact; retry is safe. The joined store
uses S2.1's schema 27 without a deletion-owned migration.
S2.5 owns capability release and the SPA consumer.

With `projects.deletePreview`, Project settings reads `project.delete_preview`
from the device each time the user opens the dialog. The response names the
workspaces, running agents and original or external paths to keep, and counts
tasks and distinct conversations. Managed checkouts report changed and
untracked files and open reviews. The dialog warns once when ignored files
will also be removed, without enumerating them in the file count. A failed
check or a plain copy without a baseline is marked unchecked. A blocker
withholds the confirmation. Archive remains available to preserve history.

Pruning a linked worktree leaves its branch and shared stashes in the source.
The preview reports commits staying on the named branch separately. Only a
detached HEAD can lose commits unreachable from the remaining refs. In a Rift
checkout the private Git directory goes too. Count the union of commits
reachable from its local branches and HEAD, excluding remote-tracking history
and commits reachable in the source repository. A source branch may have
advanced beyond the checkout's last fetch, so check the source graph directly.
Count lost stash entries separately, including older entries. Commits only
reachable through a stash contribute nothing to the commit count.

The user's single `project.delete` request includes `confirm:true`,
`tasks:"delete"` and the returned `confirmation`. The bridge compares a fresh
digest under the project removal claim before recording any deletion. The
digest binds the exact plan and inventory, workspace manifests and Build locks,
Git status, HEAD, index, private refs and stash history, live sessions,
conversation identities, history
and interrupted creation revisions. A change requires another preview and
explicit confirmation. Each named Build lock may be removed only as part of
this deletion. Independent Git locks, unverified ownership, active writers
and pending review recovery still prevent admission. Source folders, external
checkouts and sibling projects remain outside the cleanup plan.

A live workspace creation holds a filesystem claim. The dialog checks again
automatically while it runs. A stale provisioning label alone cannot hold the
project indefinitely. After restart the workspace registry marks interrupted
provisioning failed. Confirmed deletion can cancel an abandoned reservation
when its effects are accounted for or its published workspace is independently
covered by the plan. The writer checks the exact pending set and scoped history
and settles cancellations atomically with the journal entry. Unverified private
folders or unresolved Git effects require recovery before deletion.

During deletion the same read reports the live phase, then the last recorded
phase on interruption. Retry resumes the immutable plan. No agent permission
changes. Without a preview confirmation task deletion still requires finished,
unlocked workspaces. An older bridge gets a fresh `workspace.list` check in
settings before the app offers deletion.

With a task store configured, both project deletion modes write an internal per-project
plan into the existing `mutation_commands` JSON storage before removing config
or touching files. Plain legacy deletion also retains its file-only lifecycle
with persisted config and no task store; `tasks:"delete"` requires the store.
The plan fixes exact ID/key, mode, owned paths and entity IDs, scoped history
fingerprint and file evidence; retries cannot broaden that authority. Config
removal precedes deferred filesystem cleanup. Every attempt first reconstructs
and retires live sessions by recorded project/workspace/run IDs and owned paths,
then waits for retirement before config removal or cleanup. Shared source paths
do not authorize retiring sibling agents; failed retirement leaves deletion pending.
The review history service runs off the app lock; its FULL writer transaction
deletes task/review/intent rows, checkpoints the phase and persists exact pin
release receipts together. No irreversible effect occurs inside that transaction.
Ref/marker release is its own idempotent post-commit phase, repeated from the
receipt after failure/crash; an already absent ref/marker is success. Legacy mode retains
history and cancels delivery authority. Unfinished review recovery still refuses
the history phase. Every intermediate failure remains explicitly retryable.

Deletion admission only validates/captures memory and installs a per-project
provisional fence under the app mutex. A separate claim map owns that provisional
plan until its checked owner publishes a durable journal or releases the claim.
Terminal/abandoned records and sibling publications cannot remove it.
Chained deferred stages perform inventory,
hashing, retry evidence, SQLite, config IO, cleanup, and final device-registry
reconciliation off the lock. They check
claim ownership before applying memory results. Private workspace marker paths are part of new immutable plans and are unlinked
only in the off-lock file phase; index publication is memory-only. Older records
default to no additional marker authority. The cached journal view and
published task/MCP overlays carry fences without querying SQLite under the lock;
an immutable task-ownership admission index is seeded during owned-store startup
and updated with committed task publications. Neither deletion nor archive admission
queries SQLite. With no deletion in flight, the deletion guard returns
immediately from memory.
Independent reads and unrelated project requests continue during inventory and cleanup.
Failures drop provisional fences unless a durable pending record exists. Config
persistence is reserved only for a separate synchronous config-write stage after
evidence and retirement, with the latest config captured at that point. The
short stage includes S2.1's durable membership veto and projection around the
atomic file replacement, all off the app lock. A file failure restores the old
projection; a projection failure after replacement keeps the veto and publishes
the landed registration removal for deletion-owned final reconciliation. The reservation is released
and config removal published before checkpoint/cleanup runs. Scoped deletion jobs do not claim the device-wide filesystem exclusion;
sibling renames, config writes and workspace creation/deletion remain available. New source references overlapping the captured cleanup paths are
refused without blocking sources elsewhere. Startup evidence is checked by the consuming task-store builder, before sharing AppState.

Final deletion reconciliation refreshes secret membership as well as device
registry rows, including after a post-file projection error and on completed
journal retries. When a workspace removal settles under its own narrow
grant, this refresh runs as a Device settle queued right after that settlement
releases its grant: at the end of the routed verb, the MCP frame or the
delivery sweep step that ran it, once its drain holds nothing. It captures config and a memory revision under app, waits for
in-flight config commits off-lock, and checks the revision inside the writer
transaction before applying membership. Superseded snapshots are recaptured;
clear/publication happens only after the result still matches current app state.
Persistent projection failure keeps both dirty flags and refuses RPC success;
the same delete retries its own reconciliation without replaying file/history
cleanup. The immediate generic under-lock reconciliation hook is suppressed on
such a failure; a new lifecycle mutation or the explicit retry can recover it.

Startup leaves unchanged pending records fenced and reports the ID and original
`project.delete` retry parameters in the daemon log. Before config removal the
project remains listed but refuses ordinary use; afterward it is absent from
ordinary project lists. Captured project/entity/workspace addresses return a
`deletion-pending` refusal on RPC/MCP; task SQL reads also check the durable
record. The same ID or opaque key cannot be registered while pending. Success
leaves a tombstone; collection at startup and completion bounds these internal
drained tombstones to 256 and thirty days, never collecting pending authority
or a record with undrained pin receipts. Recovery drains committed receipts
regardless of plan fate, including abandoned/completed tombstones. Failed drains
log the pending pin release and retain the exact receipt for the next startup;
new project work remains usable after safe abandonment. Ref absence is accepted
only in an actually opened repository. Unavailable repositories never erase
receipts and do not block project/task deletion: deletion completes with pin
debt retained on its tombstone. Preflight captures known refs plus exact deferred
task/snapshot/directory metadata for unreadable target ownership markers; later
startup resolves only those captured snapshot namespaces, never current config.
There is no missing-and-unregistered discard shortcut. Even permanently removed
repositories retain their small receipt until they can be opened.
Environment deletion is harmless on repeated absent-ID requests across restart.

Schema-compatible older journal readers ignore the internal deletion states.
The original schema-26 proof now uses the schema-27 joined reader; a schema-26
binary still refuses a newer database through the ordinary schema guard. Config
removal before effects and atomic history deletion preserve rollback safety.
An older binary cannot honor the new fence: between config removal and the
tombstone it can list remaining manifests or reattach pending history when a
legacy path is reopened. Those rollback-only residuals are accepted. On return
to the new binary, a re-added registration or changed scoped history/remaining
files abandons and tombstones stale file/history cleanup authority; owed committed
pin releases are drained independently. When necessary it restores the captured registration so preserved work is usable.
Preserved manifests keep their directory identity. A fresh explicit delete can
capture their IDs through the abandoned record's exact project-key link, provided
the old ID has not been taken by another project. It captures the changed state. Startup never removes workspace files or history;
only committed pin refs and their captured ownership markers may be released.
Restoring parked projects binds retained entities by exact key; returning a
shared home cannot bind them to a sibling.

The first migration saves the exact original bytes once beside the config in
`config.json.pre-environments`. Atomic config replacement also retains one
generation in `config.json.previous`. A failed migration leaves the current
config untouched. Legacy project fields remain written for older bridges;
the frozen loader test and `docs/using.md` record that an old loader collapses
siblings sharing one home into the first project and ignores their opaque keys.
The migration itself is private; M1 now exposes environments through wire
3.37.0 and the `environments` capability. The frozen config-loader result does
not imply a supported binary downgrade across store schema 26.

Delivered operation receipts retain their request hash, owner/agent identity and
message sequence span, but discard their delivery prompt in the status update.
Ordinary receipts clear `delivery` to NULL; historical Task-to-implementation
forwarding retains a small target intent with no payload when its execution
owner differs from the original receipt address.
Queued, claimed and unresolved uncertain receipts retain their payload for
recovery. A delivered receipt later marked uncertain remains payload-free and
cannot replay. Sent, seen, failure and completion projection readers use receipt metadata and stored
messages after delivery; boot recovery uses the receipt span even without a
payload. The remaining receipt is an idempotency tombstone; retaining its numeric
span does not require retaining the referenced transcript rows.

Before publishing its read pool, Store startup converts older databases to
`auto_vacuum=INCREMENTAL` with SQLite's transactional `VACUUM`; a failed conversion
fails startup before serving requests. This one-time rewrite needs temporary
space for the database. A startup-only WAL checkpoint/truncate returns the
rewrite log space before reader admission; a pending marker makes an interrupted
checkpoint retry on the next open. The daemon disables SQLite's per-commit
auto-checkpoint on the shared writer. A separate connection polls the WAL off
the app mutex and writer mutex. It backfills at 4 MiB of pending frames with
PASSIVE and attempts a zero-busy-wait TRUNCATE after backfilling a WAL that
occupies at least 64 MiB. A pinned snapshot can postpone reclamation while
writes continue. The checkpoint worker backs off up to 30 seconds and logs
persistent checkpoint pressure at most once per minute. A blocked reset or
advancing backfill retries every 50 ms while the WAL occupies at least 64 MiB
and every 500 ms below that size. The faster retry can catch short gaps between
readers for reuse or truncation. WAL reclamation while serving depends on the
checkpoint worker making progress. The NORMAL writer and FULL durable
transactions keep their existing synchronous settings.

The housekeeping worker uses the existing writer outside the app lock. It
clears old delivered payloads with resumable rowid-keyset batches of at most
1,000 receipts and reclaims at most 32 free pages
per step. Cleanup progress is committed with each batch; later steps retain only
small incremental-vacuum work. Readers continue on their independent WAL pool.
Shutdown records the restart roster and tears down children before cancelling
both maintenance workers. Their join shares a one-second budget; the main
Tokio runtime also has a one-second shutdown timeout so a blocking batch
cannot keep the process alive indefinitely. A detached batch may finish during
that grace period. The checkpoint connection closes before its retained
writer handle, so SQLite can checkpoint on last close. Committed WAL frames
remain recoverable if the process exits before cleanup completes.

#### Device secret vault foundation (#1001)

`bridge/src/secrets/` owns device-local encrypted values separately from the
history database. Wire 3.36 exposes only sealed upload and metadata operations;
the installed runtime CLI is the deliberate raw-value retrieval boundary. Private session release authority is
implemented separately from the MCP control plane. `SecretService` is constructed from
`BridgeConfig.state_root`, the authenticated device ID and the existing store
writer before the app is shared. Its startup/periodic sweeper captures no app
mutex and performs disk/SQL work on the blocking pool.

Schema 24 adds dedicated metadata and clock tables. Agent grants bind agent,
canonical conversation and generation; reset/removal tombstones them in the
existing domain transaction. Project grants bind the canonical project ID and
survive their originating conversation; project deletion retires them. Schema 27
adds environment grants, binding/audit environment IDs and a lossless metadata
table rebuild. The rebuild, all secret DDL/indexes, schema-version publication
and startup config projection commit in one transaction; failure restores the
schema-26 database bytes through the full Store open. An existing pre-27 store
requires successfully loaded authoritative config; missing/unreadable config
refuses startup before database writes. A fresh store may start without config.
The backup command opens only a read-only source and copies its existing schema
without migration. `secrets_retire_environment` revokes those grants with audit facts
before an environment registration can be removed; the environment-delete verb
integration belongs to S2.2. No
value or sealed upload is a database field or journal payload. Secret-bearing
sends use `store::secrets::attach_in` inside the **same** FULL transaction as
message admission, frozen descriptors and the operation receipt. The standalone
service attach helper remains test-only convenience, not a wire send.
Retirement also appends its lifecycle audit fact in that transaction and emits
the scoped `secrets.changed` hint only after commit. Lifecycle facts share the
secret record's retention: permanent tombstones retain them, and deleting a
tombstone deletes its lifecycle rows atomically.

The private `secrets/` directory contains a dedicated key and AES-256-GCM blobs.
The secret edit writer syncs a format floor in that directory before committing
the edit and a matching database generation in a FULL SQLite transaction. Vault
startup checks the pair before key recovery, value access or sweeping.
The floor also records the minimum binary format. Selecting immutable physical
versions requires format 2 and a reader and sweeper that support that format.
Build backups contain metadata only and exclude all ciphertext versions and
the floor file. Migration excludes source vaults and
refuses a target with a vault, including forced rollback backups. Configuration,
restored project/workspace layouts and dynamic source admission are checked
against the vault. New overlapping sources are refused; a persisted overlap
keeps the bridge running with secret access disabled and the admission fence
retained. Persisted updater jobs are checked before any store backup or rollback.
Only confirmed missing-key (`NotFound`) recovery retires grants as `key_lost`
and creates a fresh key after FULL retirement. Corrupt/present keys, unsafe
permissions or owners, hard links and I/O errors preserve keys, blobs and grants
and close only secret access. A startup-sweep failure also disables only secrets.
An active key identifier detects same-length substitution. Recovery uses a
FULL-committed pending key identifier before publishing a fresh key, then
commits that identifier as active. Startup resumes only a matching pending key
after retrying file and directory fsync; an unregistered foreign key remains
unavailable. Pending initialization without a key can retry after the retirement
barrier. Recovery uses a tested count-only diagnostic; metadata Debug redacts
names, and expiry records reason `expired` independently from explicit `revoked`.
See [device vault storage and lifetime](docs/device-secret-vault.md) for the file format, limits and clock
policy. Sealed upload validation and atomic message admission sit above this
storage layer and precede the now-enabled greeting capabilities.

#### Physical vault versions (#1320, #1323)

A legacy grant selects its public-ID file and uses the original vault header
and AAD. An edited grant selects its committed `active_blob_id`. The versioned
header and AAD authenticate the key ID, device, logical and physical IDs,
material version, creator, immutable origin and activation, effective recipient
and absolute expiry. Private get releases a decrypted value only when the
final audited writer transaction still sees that exact selection and revision.
A durable revocation or expiry reason takes precedence over a decryption or
candidate lookup failure.
Settings-move successors authorize against their committed recipient. The
same-name Project override excludes task-stage grants.

The allocation table charges both pending and committed files. Private agent
stages count against the 800-agent cap until their physical file is durably
absent. Device-user edits use the device-wide 1,000-file cap and preserve the
grant's original creator. A FULL reservation precedes the exclusive write to
the pinned vault directory. File and directory fsync precede SQLite
publication. The candidate holds a shared vault-job permit and a local sweep
pin. `prepare_secret_version(source_id, expected_revision, …)` captures the
live source and checks its expiry before reserving the candidate. Publication
checks that the source snapshot still matches and rechecks expiry inside the
FULL transaction. If the source expired, that transaction retires it and
skips the edit. When an edit selects the prepared context, the same FULL
transaction checks update admission and advances the durable vault format
floor before committing the selection. A failed commit can restore the
previous floor while the same writer can verify the rollback. Startup and
restore require the committed database and vault generations to match.
An aborted publication loses its pin and startup or periodic sweep can
collect the candidate.

A same-scope settings edit preserves the public ID, grant and attaching actor.
It commits the selected version, edit receipt, audit and audience revision
together. Receipt recovery uses the FULL writer even on archived projects.
When it wins the race at the expected revision, it records abandonment and
advances only the metadata revision. That revision fences the original
request after the receipt expires or is evicted. Exact receipt replays
return the saved outcome. Missing-UUID recovery can create up to 32 receipts
per one-minute window per device user. Revoke receipts have a separate budget.
Both outcomes emit a scoped metadata hint only when their transaction has
committed a revision change. The HTTP and WebRTC edit facades are available
through test registration.

A scope move uses the same FULL writer to retire the original grant and
activate one fresh ID with encrypted material bound to its new recipient.
The receipt and two scoped audit facts commit with the cutover. Receipt
replay rechecks destination authority before returning the successor. Task
bindings keep the original terminal ID. An explicit chip removal uses the
existing body hash and ordered reference preconditions and leaves the
successor active. The writer captures the old and new audiences before
commit and enqueues both invalidations after commit.

Keeping the absolute expiry carries its process monotonic deadline through a
same-ID edit or to a successor's new ID. Changing it uses the earlier of the
observed and calibrated deadlines. Clock rollback refuses expiry changes.

Sweep expires grants using their effective deadline and checks the current
revision before recording retirement. Release and sweep can retire expired
metadata even if the selected file fails authentication. Decryption and
authentication remain mandatory for releasing a value. Sweep preserves live
committed selections and prepared candidates. It retries failed unlinks and
releases an allocation only after syncing confirmed absence. Cleanup clears
`blob_present` only when the removed file is still selected by a retired row.
The shared four-job limit and the three private-stage permits still govern
vault work.

#### Task secret receipts (#1276)

Schema 28 adds a receipt for secret-bearing tracker mutations. A live
device-user opening or authenticated MCP action supplies the receipt principal. Create, update, and comment
reuse the observed tracker writers, which check the registered project and
look up the operation UUID before running write preparation. An exact replay
returns the accepted task or comment identity and frozen project descriptors.
A changed method, project, target, draft, or normalized request conflicts.
The receipt and tracker activity commit in one FULL transaction. An explicit
clear uses the same receipt with an empty descriptor list. Project or row
deletion retains the operation identity and removes the descriptors.
Only a fresh result carries the observation used for post-commit publication
and assignment. Ordinary task calls with no secret intent remain receipt-free.

#### Voice filing receipts (#1892)

`tasks.file` uses the tracker creation validator and the observed receipt
writer. A verified device-user Opening scopes the UUID to its device.
The project, normalized title and normalized body determine replay equality.
One FULL transaction writes the backlog task, its `created` event with
`source: "voice"`, and the immutable task ID and number receipt. Only the
fresh commit publishes task changes. A receipt-only request reads that
identity without writing. Its `receipt_incarnation` uses the database sync
incarnation, which persists through normal restarts and rotates with store
replacement, an explicit restore or an incompatible sync definition.

#### Task secret stage storage (#1278)

Schema 29 stores immutable task stages for new bodies, existing bodies, and
comments. The task binding relation records the canonical project, final task
and optional comment, ordinal, operation ID, and frozen descriptor. The
binding is unique by secret ID. Each owner has ten distinct ordinal slots
across all claims. Foreign keys enforce comment ownership and indexes support
owner reads and retirement. A task with bindings cannot
change projects. Trusted callers write the stage, claim, or revocation using
the existing FULL writer. Task claims namespace the original operation UUID
by device and creator kind/key. Thread claims retain their original operation
strings in a separate kind.

Browser stages require the sealed-envelope digest. Private stages leave that
column null and retain the canonical agent ID, generation and incarnation.
A versioned creator key binds the agent and generation into the existing
vault AAD field. Task lifecycle audit rows retain the actual stage, attachment,
or revocation actor and leave thread-specific columns null. User revocation
appends a separate fact with its own actor and uses the durable clock
high-water during rollback. The schema transaction copies
legacy rows by name, preserves the audit sequence high-water and leaves the
vault files untouched.

#### Device-user task stages (#1280)

HTTP and WebRTC share typed task upload and write params. HTTP normalization
preserves the task scope and reference fields, including an explicit empty set.
A capable client checks the current greeting before dispatch and preserves its
draft across a downgrade. Sealed staging requires a live device-user opening. It checks the
canonical project, exact Project grant, draft UUID and any existing task
through the registered project key. The service opens the complete sealed
context off the app lock and rechecks the caller, membership and destination
inside the FULL writer. The encrypted blob precedes the metadata and audit
commit. Exact browser request replay returns the same metadata. Only a fresh
commit publishes a project hint with the secret ID and revision.

#### Task secret metadata selectors (#1281)

The task selector on `secrets.list`, `secrets.audit` and `secrets.revoke`
requires a live device-user opening on either carrier. List and audit enter
the bounded SQL lane. The device user can
read and revoke task-origin grants by canonical project across creators, including after
agent departure or project archive. Browser upload recovery also checks the
original creator and exact task stage. Task audit cursors bind the scope and
secret. A FULL revocation transaction appends the user audit fact and freezes
the metadata receipt before unlink and the existing project hint. See
[task metadata selectors](docs/secret-wire.md#task-metadata-selectors).

#### Project and environment secret inventory (#1324)

The internal inventory reader accepts a live device-user request, takes the
existing update read lease, and checks the request again after the SQL snapshot
or writer fallback. A Project inventory uses the canonical project ID. Agent
rows use committed final bindings, settings-move destinations, matching legacy
lifecycle evidence, or the registered owner key for an unbound draft. Final
and provable retired grants retain their recipient IDs when the roster changes.
An Environment inventory requires its explicit selector and the membership
fence. It includes shared grants even where a member project overrides the name.

Including task attachments adds the #1281 project selection to the page.
Attached rows can come from either creator. Unattached rows belong to the
device user's browser stages. Body and comment links come from committed task
bindings. Thread links are limited to the selected project. A scope-move
descriptor carries its destination and the move origin kind, with no
predecessor or original attachment link.

The derived inventory index is installed and backfilled atomically after the
registry schema is available. Migrations discard the projection inside the
transaction that replaces a vault table, including audit-only upgrades.
Startup rebuilds it from the migrated metadata. SQL triggers track committed
row, binding, owner and membership changes in the same transactions as their
inputs. Reads seek the relevant scope indexes and materialize at most one
lookahead per lane. Exact-ID reads probe at most 100 supplied IDs and carry partial
coverage. The cursor binds the device, mode, scope, task coverage, ID filter,
restore incarnation, scoped change versions and the next status transition.
A changed basis requires a new first page. Pages contain only management
metadata.

#### Management audit and safety revoke (#1325)

The opt-in forms of `secrets.audit` and `secrets.revoke` take the inventory
row's tagged `source` as `scope` and the exact `secret_id`. Authority comes
from the committed inventory ownership index and the authenticated device-user
opening. Historical Agent grants keep their recorded project after chat
removal. Task grants use the shared task-origin selection across creators.
Environment grants require the explicit Environment selector and the current
membership fence. Archived projects remain eligible for audit and safety revoke.

Management audit pages use a cursor bound to the store incarnation, device,
principal, selector and ID. Revoke rechecks scope before recovering a receipt
or changing the grant. Its FULL transaction stores the tombstone, attributable
audit and frozen management row together. Existing task facts carry the
authenticated actor directly. A link to the lifecycle sequence preserves user
attribution on thread and scope-move facts through the existing audit
retention policy. Cleanup and change hints follow a fresh commit. The staged
rollout keeps management admission closed on both carriers until the
management capability is advertised.

#### Effective agent secret inventory (#1326)

The agent mode resolves the selected agent and its canonical conversation from
the saved roster and owner registry in the inventory transaction. Both must
belong to the requested project and the conversation's immutable thread ID
must match the requested generation. Resumable agents can be selected by their
own agent ID, including when another agent shares their conversation.

Private get and effective inventory share committed grant scope. Inherited
`secrets.list` and both post admission checks use the same live Project
override selection and vault clock. A committed task body or comment binding is a
Project grant independent of assignment and closure. A usable same-name
Project grant shadows inherited Environment grants even when the request omits
task rows. Environment management rows keep their IDs and carry an
`overridden` flag when any active member project has a live override.

The read samples the vault key and clock once. The clock uses the durable wall
high-water and the service's monotonic deadline calibration. A partial index
keeps the candidate scan within the device's live vault quota and excludes
retired rows. A scan that encounters a candidate beyond the quota refuses
the read. A separate bounded statement loads the page's management descriptors. The eligible IDs and revisions participate in the cursor basis,
so wall or monotonic expiry can invalidate a page. Enumeration performs no
per-grant vault reads, decryption, capability issuance or release audit.

#### Secret inventory invalidation (#1327)

Secret lifecycle writers capture each affected ID and its audience inside the
transaction. After commit they enqueue those facts for the off-lock ChangeBus
flusher. Agent changes reach the captured generation and enqueue a truncated
canonical Project refresh even after reset or removal. An Environment hint
carries the ID only on its explicit Environment route. Member projects and
legacy All receive the existing project-shaped refresh. A Project override can
refresh the Environment view without carrying the Project ID or secret ID.
Facts carry no origin history or old-to-new link. Environment membership
overflow queues a single truncated refresh per matching Environment, member
project or source, and legacy All subscription. Each refresh retains its
subscription scope through delivery. The membership fence retains only a
bounded set of refused read scopes for retry after the projection settles.

Updating a project registry key or membership advances both affected scope
versions transactionally. The derived inventory installs the new triggers and
repairs stale entries on first open. Record updates that leave the inventory
fields intact preserve the page basis. Effective pagination also binds the
canonical Project authority revision alongside the generation and eligible IDs.

#### Private session secret release (#1002)

Agent launches mint dedicated `BRIDGE_SECRET_*` environment capabilities bound
to device/channel, canonical project/owner/conversation/generation and process
incarnation. They never enter argv or messages. The separate mode-0600
`<control socket>.secrets` listener accepts one bounded request per connection;
it is not MCP, HTTP or browser RPC. Current issued authority and committed SQL
membership/project/generation are revalidated on each release. Agent grants
require the exact recipient generation; Project grants permit current members,
including the coordinator. Environment grants permit current agents of every
unarchived project in that environment. Environment membership and archive state
are projected from config into `secret_environments` / `secret_project_membership`
on every config write and at startup/reconciliation. Synchronous config persistence
and config migration mark a dedicated `secrets/membership` dirty fence before
writing the file; projection rewrite and marker clear commit together afterwards.
A refused file write cancels the marker without changing the old projection.
Environment-dependent operations consult that fence, including the whole
`include_environment:true` list. Internal task staging also checks it when
authorizing a new project stage. The writer transaction rechecks membership,
grant and project-name override before environment release.
Legacy Project, Agent and thread-stage operations retain their independent
authority checks. Archive refuses create/release with `project_archived`, while project list,
audit and safety revoke remain available. Environment revoke/audit require the
explicit environment selector; project/stage selectors never reach those grants.
A live project grant outside the task stage kind hides the inherited
environment grant with the same name.
Unknown IDs and wrong scope share one error.

Schema 25 adds metadata-only release/denial audit and persistent summaries.
Vault decryption runs off the app lock and SQLite writer. A short FULL writer
transaction rechecks scope, metadata revision, membership and expiry, then
commits the audit before returning the value. All metadata locks are released
before socket I/O. A failed audit refuses release. Four active connections/jobs,
bounded frames, per-capability/global rate limits and I/O deadlines bound load;
unauthenticated failure counters are coalesced. The off-lock sweeper removes
90-day detail in bounded batches while preserving summaries. See
[the private release protocol](docs/device-secret-release.md) for framing,
errors, launch authority, ordering and the intentional raw-output boundary.

#### Private agent task staging (#1291)

The mode-0600 sibling `<control socket>.stage` accepts one private stage
operation per connection. A current Coding or Project launch can receive `BRIDGE_SECRET_STAGE_SOCKET` and a random
`BRIDGE_SECRET_STAGE_TOKEN`. The release socket and `BRIDGE_SECRET_TOKEN`
still authorize get. An agent's shell children inherit its staging authority.
MCP binding uses its own session credential.

The request is a JSON line of at most 2,048 bytes, including its LF. Both
operations carry `op`, `agent_id`, `capability` and a canonical UUID
`request_id`. A `stage_task` request also carries `name`, optional
`ttl_seconds`, byte `length` and `destination`. The destination contains
`target` and a canonical UUID `draft_id`. Target `body` or `comment`
also requires `task_id`. The bridge derives the current agent, generation,
incarnation, channel, device and project from the issued session and confirms
membership and destination in SQLite.

A new request gets `{"ok":true,"status":"ready"}`. The client then writes the
declared 1–16,384 UTF-8 bytes without NUL and half-closes its write side.
The one-second absolute deadline covers the ready reply, value and EOF.
The header has a separate 250 ms budget. Stage and status share their own
rate budget and can occupy at most three of four private connections and
three of four vault jobs. Blocking jobs retain those permits after cancellation.

Final success replies carry `ok: true`, `status` and a `secret` object with
`secret_id`, `request_id`, `name`, `scope`, `stage`, `ttl_seconds`,
`created_at`, `staged_until` and `expires_at`. The authenticated `stage`
includes the canonical project. A fresh commit returns `staged`. A matching
UUID returns `already_staged` with the saved metadata. The declared value
length is framing information. It does not participate in replay identity.
`stage_status` looks up the UUID under the current agent, generation and
project and returns `status: "stage_status"` and the current `state` alongside
the same metadata. Errors return `ok: false` and a fixed `error` code.

The vault writes ciphertext before the FULL metadata and audit transaction.
The transaction rechecks the live incarnation, committed agent and destination.
The metadata carries a typed actor and a generation-scoped key. Private
uploads have a null digest. At most 100 live unbound stages per canonical
agent can span its generations, and 800 retained private blobs across the
device leave 200 of 1,000 vault slots protected for device-user uploads.
The existing 24-hour stage clock retires abandoned stages. The sweeper commits
denial before unlink and also deletes ciphertext left by a failed publication.

#### Durable write foundation (#739)

Schema 18 adds `mutation_commands`, per-owner ordering, dependency edges,
resource reservations and a terminal outbox. `StoreWriter` owns the same
connection used by existing Store methods; no second writer is opened.
New journal admission is a short SQL-only transaction entered outside the app
and domain guards. Existing Store callers are converted incrementally; this
foundation does not claim to have removed their existing lock-held SQL.

A command is keyed by the server-derived principal and a canonical operation
UUID. The normalized semantic intent and saved dependencies fence conflicting
retries. Admission reserves identities and durable owner order before returning.
Canonical SQL and the committed marker share one transaction; publication and
terminal confirmation follow. Reopening the intact store retains its journal
incarnation and outbox. SQL-only claimed work can return to accepted, while
ambiguous external claims retain an unknown outcome and block conflicting
execution until reconciliation. Committed work is returned for the enabled
verb’s publication recovery and is never applied twice. The original foundation
enabled no verb executor. Creation now enables `environment.create`, `environment.create_project`
and requests for `workspace.create` carrying frame `write.operation_id`; legacy
workspace requests retain their existing synchronous reply.
Active owner fences and the
principal/cursor outbox index keep settled lifetime history out of claim and
caught-up subscription queries. Admission limits are 128 nonterminal commands
per principal, 4,096 per store and 64 KiB per admission payload; terminal outcomes
are limited to 256 KiB, checked before committing canonical SQL.

The storage housekeeping worker runs journal compaction on the blocking
pool without an app guard. It samples the terminal outbox high-water mark on
each tick and saves monotonic uptime in `meta.mutation_retention`. A full
answer survives until both the terminal wall timestamp and the observation
of that revision's cursor are more than 30 days old. Six-hour observation
groups use their newest sample. Restart resumes from the last persisted
uptime, excluding downtime. Existing stores start with no age proof, so even
an apparently old full answer gets a complete observed window. Clock jumps
can delay cleanup. They cannot shorten that window. Reconciliation creates a
new revision and cursor, even when an earlier outbox entry points to the
same command.

A pass starts on first maintenance and every six hours of observed uptime
after the previous pass finishes. It freezes the high-water mark and seeks
by cursor, visiting at most 64 entries per transaction and stopping after
the record that reaches 1 MiB of decoded input. The worker releases the
writer between pages and schedules another page after 250 ms. The cursor
and payload changes commit together. A crash loses only uncommitted work.

Only successes and proven unapplied failures without cleanup residue can
expire. Active, partial and unknown outcomes keep recovery evidence. Old
already-expired tombstones can be scrubbed on the first pass. Expiry clears
the normalized intent, request body, acceptance, result, publication data,
diagnostics and creation checkpoints. It preserves operation and principal,
method, intent hash, scope, owner order, resource reservations, dependencies,
continuation and checked-discard identities, terminal state and effect,
revision and outbox. Retry and status return `result_expired` and changed
intent still conflicts. This is logical database cleanup. It does not delete
project files, wipe SQLite pages or remove backup copies.

New creation failures classify the complete diagnostic for recovery before
saving up to 1,024 UTF-8 bytes of one diagnostic line. Git and SSH
reasons take precedence over clone progress. URL removal preserves the
words after the URL. Recognized credentials and structured payloads end
the diagnostic, including in cleanup checkpoints. Existing full replies are
preserved for retry. Legacy unresolved evidence may retain older text until
the creation adapter rewrites it.

Before opening transports, the handler classifies active creations and
restores workspace and managed source claims. These adapters normally finish
through `finish_creation`. An unexpected committed creation or a failure to
restore its destination persists a refusal on the record and blocks conflicting
creations across restarts. When a missing or unreadable workspace returns,
startup checks its saved reservation, on-disk manifest, ready registry entry
and current project authority. It can then publish the proven result and
lift the refusal in one transaction without running provisioning. A folder
alone cannot prove completion. Incomplete and committed records remain
blocked. An indeterminate destination closes new creation admission. Other requests remain available. A failed journal read propagates
as a startup error. External reconciliation runs on the worker.

`app/mutations.rs` reads journal status using the existing independent SQL lane
and read-only pool. Status accepts at most 128 operation IDs and returns at most
512 KiB per page with a cursor bound to the operation set and journal incarnation.
Subscribe captures the current outbox cursor and states in one SQL snapshot,
then replays later durable outcomes outside ordinary change coalescing. Readers
never take the app guard or writer connection. Current RPC authorization is the
paired device account, represented by a server-owned database-local principal;
client hints and session IDs do not grant identity. Reads additionally validate
the original owner scope against current published authority. MCP agent
principals and other semantic method enablement belong to Step 6b.

`app/creation.rs` and `app/creation/` own the creation service independently
of client lifetimes.
A single background worker resumes admitted attempts and reconciles startup
records. Unknown records back off individually from 30 seconds to a 30-minute
cap, doubling after each unresolved execution. The schedule is worker-local and
is pruned with pending records; restart recovery runs immediately. Admission
checks retained operations before live scope validation, comparing submitted
method, intent and dependencies through the journal before returning a saved
outcome even if its project was removed.
Admission saves the opaque project key, or a fixed-project workspace
reservation, before acknowledgment. Concurrent same-ID admission compares client
intent with the winning command's server reservations and returns its saved ack.
The project config step checkpoints a provisional numeric ID before the atomic
config write. If its opaque key has not landed, it allocates at the registry's
current numeric floor under the app lock, so intervening legacy registration
cannot steal its identity. Recovery finds a landed project by its opaque key,
even if a crash prevented checkpointing the final numeric ID.
The workspace step checkpoints its immutable reservation and completed sources,
then uses `WorkspaceCreateWork` unpublished with ownership-checked recovery.
Existing Ready manifests are reused, including plain copies and later edits.
Pending creation roots share the existing retry, reclaim, lock and writer fences;
startup restores those reservations before serving requests. Terminal settlement
signals in-flight admissions for the same operation as it releases the claims.
A replay with a stale journal record then leaves the claims released. Cleanup uses
its own reserved identity while ordinary writers remain excluded.
`environment.create` reserves a fresh opaque environment ID and prepares its
sources inside the same journaled attempt before environment config is published.
Environment IDs use `env-<operation_id>`, so concurrent same-ID admission
reserves the same owner before config exists; the saved winning project key and
acknowledgment are still reused. Paired-user write-status reads authorize that
reserved intent even before publication or after an unused environment is removed.
Clones use an attempt-owned root with ownership and per-source completion markers;
source claims are restored before client admission. Interrupted clones without
completion proof take the cleanup path. Known failure intent is saved before
unwind so cleanup cannot restart provisioning. Source failure performs a full checked rollback;
missing ownership or incomplete removal retains Started and the attempt fence.
The environment config lands before project config and is recovered by its
reserved ID. A later project failure retains an empty environment, named in
`error.details.environment`; `environment.create_project` can resume into it with
`continues`. `environment.discard_unused` requires the creating terminal attempt
and refuses live or parked projects and pending creation. Unlinking it keeps source
files. Added sources are validated against the whole effective source set, receive
fresh IDs at config commit, and are returned with `diverged` on project rows.
Project source removal refuses inherited IDs; update and sync retain the legacy
routing only while the project has no added sources. Device-scoped project sync
rows keep the configured non-empty project name; legacy rows without one keep
the home path's basename. Config projection and reload preserve sibling names.
Known partial failures retain the project and name it in `error.details.project`.
`project.discard_unused` requires that attempt's identity and refuses workspaces,
tasks, and live or retained agent sessions. The one exception is an untouched
coordinator created by this attempt. Discard checks its recorded identity,
original settings, empty thread and scratch directory, and absence of pending
work before removing it.

Creation stores completed sub-outcomes, write-ahead effect proof and
residual-resource evidence in the mutation journal introduced in schema 18,
with the effect-evidence migration in schema 26.
`unknown` and `reconciling` remain non-terminal and retain owner
fences; an equivalent new intent cannot execute beside them. A project-scoped
workspace claim also waits behind an environment-owned unknown attempt for that
project. Legacy creation and project removal check pending creation ownership. Cleanup requires
the saved reservation's ownership proof and runs off the app mutex. A failed
cleanup remains recoverable until its residue is cleared. Only a proven terminal
outcome enters the confirmation outbox. `continues` and `continued_by` in status
link attempts without making a failed predecessor a success dependency.

`app/mutations.rs` shares an in-memory progress map with this service. Pending
status may include `progress`; subscribed openings receive `writes.progress` on
step changes. These observations never enter the journal or confirm an outcome.
Wire 3.37.0 advertises the M1 operations with `environments`. Status keeps its
existing `accepted`/`executing` summary states and carries the precise durable
state in `creation.state`. The SPA paints `unknown` and `reconciling` as
**Checking…**, offers no retry while the outcome is unresolved, and treats
progress as display evidence rather than completion.
M2.1 leaves API_VERSION unchanged and withholds `environment.create`,
`environment.discard_unused`, `environments.create` and `projects.addedSources`
until the M2.2 consumer.

#### Conversation retention (#836)

`retention` in the persisted device config defaults to
`{"enabled":true,"min_messages":50,"max_messages":100,"window_days":7}`.
For each conversation, keep the newest N chat turns, where N is the number
from the last seven days clamped to 50–100. Everything at and after the oldest
kept turn's creation sequence survives with it: activity, notices and handoffs.
A conversation holding fewer than N chat turns is not pruned at all, so one an
agent rarely posts to can grow past any message count.
Tasks, task comments and reviews are independent and never pruned.

A chat turn is a message the user wrote, or one an agent posted to its thread
with `post_thread_message`. A notice carrying `task_ask_answer` counts as the
user's reply, like an answer to a chat ask. Other Build notices, task assignments,
messages between agents, task-action lines, plan-stage announcements and failure
reports Build writes on an agent's side count toward neither the window nor N.
`post_thread_message` records `thread_post: true` on the message. Agent messages
from before that marker count only when they carry no outcome, completion source,
link, recipient or task action. An old Complete looks like a failure Build
reported, so it is not counted; while N is below the maximum, one from the last
seven days still holds the floor (`UNCLEAR_AGENT_POST_SQL`). Every other producer
of an agent message leaves its own mark, which a test on the callers enforces.
`CHAT_TURN_SQL` in `store/schema.rs` is the counting rule. Partial indexes repeat
both predicates, so planning never reads the notices between turns, and startup
rebuilds an index when its definition changes. Paging has its own message index
and never uses these rules.

The Inbox uses that same chat-turn rule for `last_message_at` (#768).
`thread/sent_messages.rs` checks resident messages. On load and before
pruning, `latest_chat_turn_sql` seeks the existing `thread_items_chat_turns`
index by agent and creation sequence. The last sent sequence in each batch
bounds the seek, so the summary covers only rows being deleted. Retention
keeps the chat turn's sequence and timestamp in an optional `chat_turn`
inside `conversation_retention.latest_sent_message`. Older summaries lack
authorship evidence. Only surviving rows can supply their missing date.
The original sent sequence, timestamp and completion flag still determine
whether the chat has ended. A handoff after Complete reopens the chat
without changing its inbox date.

Invalid explicit config refuses startup rather than enabling a guessed policy.
Changes to this config take effect after restart.

The daemon runs an immediate startup cycle and repeats hourly. Discovery uses
keyset pages; the store commits at most 1,000 deletions per batch outside the
app lock. The earliest span start of queued, claimed or uncertain operations
caps the prune floor: older items remain prunable, while the unresolved span
and every newer item survive, even when that exceeds the configured maximum.
Origin and canonical forwarded conversations are
protected. Pending legacy messages cap the floor at their creation sequence;
missing operation span information requires conservative protection.
Settled operation rows remain as small payload-free idempotency tombstones,
retaining identity, request hash, original numeric sequence spans, status and
outcome metadata. Retaining these receipts instead of deleting them preserves
retry deduplication and late-status readers without pinning transcript history.
Forwarded receipts may retain a payload-free routing stub. #835 owns payload
compaction and the sole incremental-vacuum scheduler.

Schema 19 stores a generation-scoped `conversation_retention` floor and sequence
high-water mark. A bounded timestamp-only summary of pruned recent messages
preserves the week count when imported timestamps are out of sequence; batches
and later cycles cannot shrink the target by deleting their own counting evidence.
The summary holds at most max_messages Julian-day values, expires logically with
the configured window, and resets with the conversation. Stale resident saves
cannot reinsert rows below the floor. Each committed floor trims the live
thread and the saved roster that a failed owner save restores.
The published shared history prunes the same prefix by creation sequence,
including rows outside the resident tail. The retained floor also rejects late
row updates below it. Unchanged history items remain shared.
`thread.page`, `thread.activity`, `thread.user_messages` and push tips expose optional
`history_start_sequence`, the inclusive retained creation-sequence floor.
Absent means no declared trim. The SPA discards the removed prefix and its
repair targets, preserves the maximum floor only within one generation, and
continues repairing any gaps above the floor. Reset discards the previous floor.
An empty history can report high-water mark + 1 without reissuing counters.
Validated repair floors survive a later failed exact read. Retry exhaustion is
bounded by counter and monotonic floor: a higher floor renews the same-counter
budget, while identical or lower floors do not. Coalesced floor advances retain
the largest queued suffix counter and never certify gaps in retained history.

Attachment sweeping runs independently of the pruning toggle. Exact parsed
path references across durable documents and draft upload reservations protect
both local and checkout copies. Message commits do not consume shared-path
reservations: another client may still hold that file in a draft. Stale
reservations expire after the configured window; newly migrated reservations receive a full grace window. File scans run
without the writer or app lock. A bounded final unlink rechecks the unchanged
DB snapshot and shares an admission gate with file validation, which refreshes
mtime. Files newer than one hour, symlinks and directories are left alone.
Concurrent DB changes defer that sweep batch to a later cycle.

Set `retention.enabled=false` for hourly count-only history reports while leaving
orphan cleanup active. For an offline detailed report, copy the tasks directory
first, then run `cargo run --example retention_report -- <copied-tasks-directory>`.
Opening that copy initializes its schema; it never starts the daemon or prunes.

#### Where the user's messages are

`thread.user_messages` lists the user's own messages in one conversation, oldest
first: id, sequence and time, never the text. It serves the markers beside a
chat, which must cover messages the client has not loaded. Pages hold up to 500.
`through_sequence` is the next call's `after_sequence`; a finished read answers
the conversation's last sequence, so a later call asks only for what is new.
`thread_id` names the generation, and nothing below the history floor is listed.

The user's role alone does not make a message the user's. Another agent's
message, a Build notice, a task action, an assignment nobody added a note to, a
pressed suggestion and a dismissed failed send are all left out, as the app
leaves them out. `fixtures/api/user-messages.json` holds the cases, and both
the bridge and the app run them.

The partial index `thread_items_user_messages` holds everything a page needs, so
the read opens only messages that handed over a task. Its predicate and columns
are guarded with `json_valid`: a malformed row is nobody's message and cannot
fail the index build or a write. `Store::open` builds it when it is missing or
its definition changed (`store/user_messages.rs`); it is no schema version.

#### Machine readings

`bridge/src/device_metrics/` answers `device.metrics` for the whole machine,
outside the app mutex. The inputs are kernel interfaces in `/proc` and `/sys`,
udev's by-uuid and by-label links, and one `statvfs` per drive. Only Linux is
supported. Elsewhere the original groups answer `unavailable: "unsupported"`
and the processor fields are omitted.

- **CPU and memory** are sampled every 15 seconds and again on a request when
  the last sample is at least two seconds old. CPU is the busy share between
  two samples, so it is `warming_up` until there are two, and again after a
  counter reset.
- **Processor temperature and clock speed** are sampled every two seconds, on a
  separate schedule from history writes. Linux hwmon sensor paths are discovered
  once a minute. Each AMD `k10temp` chip contributes `Tdie` as reported by the
  driver, or `Tctl` if the chip has no `Tdie` channel. Intel `coretemp` contributes
  its package reading, or the hottest core if no package channel exists. Build
  takes the hottest of the chosen readings and carries the same channel's critical
  or maximum limit if it has one. If hwmon produces no reading, clearly identified
  CPU thermal zones can supply one. Clock speed is the fastest and the mean of
  the positive `cpu MHz` readings from `/proc/cpuinfo` on a host that can report
  them. A guest's nominal frequency is omitted. A missing initial reading has
  no field, and a later read failure retains the timestamped last value. Replies
  carry no sensor paths, labels or device names.
- **Drives** are read on client request and every five minutes while any agent
  on the device is working on a turn. Work starts a reading as soon as one is
  due. The last agent to stop leaves one final reading due on the same
  cadence, then background reads stop. A bridge that's idle after that leaves
  a sleeping disk alone. Each sample takes its roots from the current bridge
  directories, checkout folders and project sources
  (`app/observation_reads/scopes/storage.rs`). Roots are grouped by filesystem,
  so btrfs subvolumes such as `/` and `/home` are one drive even though their
  device numbers differ.
- **A drive that hangs** holds one reader thread, and path lookup holds at most
  one more, however many requests arrive. On-demand reads wait about half a
  second at most, then list the drive as `slow` with its last sizes. A live
  request during a background refresh uses the drive readings already in
  memory. The separately scheduled drive refresh does not hold up the other
  samplers or the history writer.
- **Sizes belong to the drive named.** A drive is read only at a mount point
  where a lookup reaches it, following mountinfo's parent IDs, because a later
  mount hides earlier ones on or below its directory. The table is read again
  after `statvfs`, and the sizes are dropped if another mount covers it by then.
- **Missing is never zero.** A value that could not be refreshed keeps its last
  reading and `sampled_at` beside the reason. `partial` says that some storage
  could not be matched to a drive. That includes a root whose path has not
  been resolved yet: it is listed by its path as written, which a link could
  make wrong. A root resolved before keeps its known drive and is not partial.
- **Drive IDs** are `drv_` and the first 16 hex digits of a domain-separated
  SHA-256 over the filesystem UUID. The same filesystem therefore keeps its ID
  across restarts, remounts and new mount points, with nothing stored. Without
  a UUID the mount source is hashed, less its subvolume suffix, and the ID
  lasts while that source does. The hash is not a secret: someone who already
  knows a UUID could confirm it. Replies carry no path, mount point, device
  name or UUID. Labels are "System drive", the filesystem's own label with
  path-like text removed, or what the drive holds.

#### Machine history

`bridge/src/device_metrics/history/` keeps past readings in `metrics.db`, a
SQLite file of its own beside the bridge's other state. Losing it costs only
history. `spa/src/core/deviceMetricHistory.js` caches a reply per device and
range, and `views/deviceDashboard/metricHistory.js` draws it.

- **Recording is memory only.** The sampler and `device.metrics` hold each fresh
  reading in a bucket for its second. The sampler writes finished work about once
  a minute on a blocking thread, so a stuck or broken file cannot delay a live
  reading. A restart can lose the last minute. Up to 4096 buckets wait for a
  file that cannot be written; past that the oldest are dropped.
- **Only what was read.** A bucket holds the first and last sample times, the
  average, the maximum and the sample count. Reused, stale or failed readings
  are not recorded, and a span with none has no bucket. Clients show it as a gap.
  For temperature, both the average and maximum use the hottest sensor reading
  at each sample. For clock speed, each sample contributes the mean across
  reported cores to the average and the fastest core to the maximum.
- **Compatibility.** Processor history uses the same bucket format and
  retention. Its fixed series IDs are kept out of the legacy series catalogue,
  so old bridges can still read CPU, memory and drive history in the same file.
  The reply carries the new charts in optional `processor_series` so older apps
  render only the units they understand.
- **Drives** enter history from background samples during agent work, one
  final sample after work, and client reads. Overlapping requests share the
  same drive monitor and a reused sample counts once.
- **Retention:** one-second buckets for 48 hours and 15-minute buckets for 31
  days. A reply widens them to 1 minute (5 for drives), 15 minutes, 2 hours or 8
  hours for `1h`, `24h`, `7d` and `30d`, weighted by sample count.
- **Clock jumps:** wall time is compared with a steady clock. After a jump of
  more than a minute nothing is deleted until the two have agreed for an hour,
  so a wrong clock cannot erase history. A reply leaves out every reading dated
  after now. The 15-minute bucket that holds now can mix those with real ones,
  so it is then worked out again from its seconds.
- **Failures:** an unreadable file is left where it is and opened again later,
  a newer schema is refused, and the reply says `storage_failed`.

#### Project activity and disk usage

`bridge/src/project_details/` answers what one project has been doing and what
it occupies. Callers capture its inputs under the app mutex; every repository
and directory is opened after it is released.

`project.activity` counts non-merge commits reachable from local branches by
author time, in 15-minute UTC buckets the app folds into local days. Each
commit ID counts once across a project's sources. A rebased commit counts
again while a local branch still reaches the old copy. Remote and review refs
are excluded. `project.activity_commits` pages through one range; its cursor
carries the history's revision, so a page after the branches moved is refused
as a `conflict` and the app reads the day again. A source is `ok`, `partial`,
`not_tracked` (not Git) or `unavailable`.

`project.measure_disk` is the only method that starts a walk, and
`project.disk` reports its state and result. One walk runs at a time, on a
low-priority thread, and requests for a project already waiting join it. Sizes
are allocated blocks. A file counts once by device and inode, and a nested root
belongs to its deepest owner. Storage several projects use is listed apart
with the projects using it and never added to a total. A place that cannot be
measured keeps its last size and date, and the total is `partial`. It is also
partial when a workspace location is away, since that drive's workspaces are
missing from the list. Results live in memory; after a restart the app keeps
painting its cached, dated measurement until a new one replaces it. Build
output outside the workspaces is not attributed to any project.

In the app, `views/deviceDashboard/projectActivity.js` is the project page at
`#/device/<id>/projects/<project>`, with an open day in `?day=`; Activity in the
project's settings, inside its device's, leads to it. It holds the
work now (`projectWork.js`), the calendar (`activityCalendar.js` and
`activityDay.js`) and disk usage (`projectDisk.js`). `core/projectDetails/`
asks the bridge and writes every answer to the cache; the page paints only
from there. `days.js` steps local days by the calendar, so days of 23 and 25
hours count right. A day the reading does not cover is drawn and named as
unread, never as zero commits. The history's revision names branch tips and
not how much was read, so a refresh of a partial day at the same revision
still replaces it when it has more commits or is whole. A refresh makes one
read of at most 200 commits, so the end of a longer partial day offers "Check
for more commits", which reads the day again from its start. `diskReading.js`
keeps a place's last dated size when a new measurement has none for it.

#### Project pages and assets

Agents publish two things to a project (#410): **assets**, files kept with
every version, and **pages**, custom HTML the app shows beside Tasks, Changes
and Files. `bridge/src/project_library/` owns both, under
`<state root>/project-library/<project>/`. A `library.json` catalog names what
exists, and nothing is read that it does not name. Every write is a new file
renamed into place, and the catalog is written last. A catalog that is damaged
or from a newer Build is refused, never overwritten. `files.rs` opens each folder
below the library's root from the one above it and follows no link there; the
root itself may be behind one.

An asset version is a copy, so it outlives the file it came from, the message
that mentioned it, its workspace and any page. Publishing the same bytes again
adds nothing. A name in use by another asset is refused with that asset's id,
so an agent adds a version by saying so. No tool or verb deletes an asset;
deleting the project removes its whole library, and is refused while that
library's own folder is a link.

`bridge/src/mcp/library_tools.rs` holds the tools, on the Coding and Project
surfaces: `publish_asset`, `publish_page`, `list_project_library` and
`remove_page`. The project comes from the caller, never an argument. A page is
a folder: `page.json` (`id`, `title`, `icon`, `api: 1`) and `index.html`, whose
local scripts and styles `page_source.rs` puts in one document of at most
512 KiB. The first asset brings Build's own Assets page
(`bridge/runtime/pages/assets/`), which is a page like any other: an agent can
replace it, and once removed it stays removed. A page's version is the library
revision that published it, so an id never repeats a version, even after a
removal; the app knows a cached document by its version alone. `buildctl pages skill|init|preview`
(`bridge/src/page_kit.rs`) gives agents the guide, a starter and a standalone
preview. The `json-editor` template edits a small JSON object and autosaves.
Its preview uses in-memory sample files that reset on reload.

**A page has the same trust as the agent that made it for project files**
(#721). Its code lives alongside the app in `.build-pages/<id>/`, tracked
in Git like any other source. The page tab names the checkout it edits.
One press on **View code** opens the files in Build's syntax-highlighted
source viewer, outside the frame. The reader can compare changed files
with the exact copy published and see that copy even after the folder is
gone. An older publication with only bundled HTML shows that HTML as code.
Editing the source takes effect on republishing.

The app asks through three reads. `project.library` lists pages and assets,
`project.page` answers one page's HTML and `project.asset_read` answers up to
1 MiB of one version. Hosted and personal HTTPS also offer
[`library_asset_stream`](docs/bridge-asset-stream.md) on the shared
`GET /v1/assets` route. The project, asset and exact catalog version are sent
in a header. Library cards read small previews, large videos use bounded
ranges for playback and seeks on the connection that opened them, and a save
uses one full GET. Switching the connection requires reopening a library video.
The legacy
paged read serves clients or Openings without the library stream capability.
`project.library_changed` says to read the catalog again.
New publications keep a copy of the manifest and its local files beside
the versioned HTML. The publisher records the workspace and source it used,
the project source path when available, and the relative page folder.
`project.page` returns the saved files and location with the document so
a cached version keeps its own location while a newer one loads.

`spa/src/core/projectPages/` is the app's side. `records.js` writes answers to
the cache, `faces.js` turns pages into tabs, and `face.js` mounts one. A page
runs in the HTML preview shell: a sandboxed frame with an opaque origin and no
network, storage or navigation. `frame.js` gives it one message port, and
`methods.js` defines what it can ask. The additive `window.build.files` API
reads, lists and writes text and JSON without a permission prompt, file
allowlist or press. `files.js` supplies the scope for `fs.read`, `fs.tree`,
`fs.createFile` and `fs.write`. Paths start at the chosen source root.
When the cached roster confirms the workspace is gone, the app opens a
fresh frame on the project source. Revisions never cross between checkouts.
The runtime remembers the revision a page read or saved, plus the JSON
indentation and line endings. A stale write rejects with `CONFLICT` and
the latest readable contents. An exclusive create is followed by a
revision-checked write against the empty file. Files subscriptions and
successful saves deliver change hints without advancing the page's revision.

The asset methods still list and preview freely. Opening or downloading an
asset, going to its task and starting a request require a recent press. The browser cannot say which frame was pressed, and a page
can take the focus for itself, so `pressReporter.js` runs in the page's window
before the page does and reports real presses on a port the page never holds.
`pagePresses.js` counts a click or tap there for five seconds, and a key only
where the page was given the keyboard: by a press on it, by Tab into it, or by
its own viewer or request as that closed. A page never files a task: it opens the ordinary New task
draft, which the reader edits and sends. Each asset version has its own draft,
apart from the project's. `PAGE_API` is the version of this contract; a page
asking for another gets "Update Build to open this page". The rules are
`planning/v2/Project Pages Security Checklist.md`.

#### Compaction policy configuration

`bridge/src/compaction.rs` defines sparse per-harness threshold maps, and
`bridge/src/app/config/compaction.rs` owns their persistence and resolution.
The independent keys are `claude`, `claude_adk`, `codex`, `codex_app_server`,
and `pi`. A value (`CompactionThreshold`) is a positive safe integer (at most
9007199254740991) or, since 3.58.0, the word `"harness_default"`: Build sets
no threshold and the harness compacts as its own configuration says.
Absence from a map is inheritance, which stays distinct from an explicit
harness default, so a narrower scope can choose the harness default under a
numeric parent.
An omitted patch key is unchanged; a provider's `null` removes its override.
An empty patch does nothing. Unknown providers, invalid numbers and mixed
scopes are refused before persistence. Each mutation has one typed scope and
writes a prospective config atomically before changing memory.

Device `compaction_thresholds` lives at the config root, project
`compaction_thresholds` on the project entry, and
`workspace_compaction_thresholds[workspace_id]` at the root. Those maps hold
numbers only, so an older bridge should still load the file. Harness-default entries
live in sibling provider lists: root and project-entry
`compaction_harness_defaults`, and root
`workspace_compaction_harness_defaults[workspace_id]`. A conversation's
harness default is the agent JSON bool `harness_default_compaction` beside a
null `max_context_tokens`; an older bridge reads that conversation as
inheriting. Workspace maps
never enter checkout manifests or adopted source directories. Stable owner
IDs preserve policy across rename, restart and parked projects. Only confirmed
owner deletion removes its maps; an unavailable project or checkout is not a
deletion. Pruning an absent adopted checkout's row retains its policy, so
re-adoption at the same deterministic checkout ID recovers the saved settings.
Workspace deletion preflights the current config write before removing files.
After confirmed deletion, policy cleanup is best effort: a late persistence
failure logs a warning and returns an internal retained-settings outcome
without changing the successful deletion response. Such orphan maps remain
on disk; re-adopting the same external checkout path can reuse its deterministic
ID and retained policy. Startup adoption and identity rules are unchanged.

The internal `AppState::resolve_compaction_policy` resolves
conversation override → workspace → project → device → harness default,
including the winning source (`default` for the built-in). The addressed agent's launch choice selects the harness key.
The canonical conversation owns `max_context_tokens` and the workspace/project
scopes: alias reads and writes share that override, while aliases launching
different harnesses select different entries from the same scopes. Project
coordinators and workers skip workspace scope. Spawn, routing, model choice,
and session ownership remain addressed-agent behavior. This resolver reports
configured intent; it does not apply or report an active harness policy.

Loading a config without a device map seeds all five entries from the legacy
`compact_above_tokens`: a positive value is broadcast, zero becomes 200000,
and an absent value (a fresh installation) becomes the harness default, so a
new device injects no Build threshold into any harness. Existing configs
always persisted the scalar and the map, so their numbers are kept.
An explicitly empty map is never reseeded: every harness then resolves to the
built-in harness default. Agent JSON loading clears a legacy
`max_context_tokens` zero to inheritance; zero never disables compaction.

The scalar `compact_above_tokens` stays only for clients older than per-harness
thresholds. It is retained, with an absent or zero value read and saved as
200000. It is never an effective threshold: nothing resolves from it after the
load above, so a device on the harness default still reports 200000 there. It
cannot describe harness defaults, divergent harness entries or narrower scopes.
`SettingsPatch::threshold_for_every_harness` decides what a scalar in
`settings.set` means. Sent alone, or with a value other than the reported one,
it is a request: it sets all five device entries to that number, 200000
included, and leaves narrower scopes alone. Sent unchanged beside other
settings it is an old client echoing what it read, and every per-harness entry
stays as it is. An old client that wants the reported number on every harness
again sends the scalar alone. Combining a scalar and map mutation is refused.
Config preserves out-of-range
legacy integers exactly; internal read maps use `{tokens_decimal: "…"}`, and
resolved observations use `tokens: null` with that exact decimal and an
`unsupported_representation` reason. Those representations cannot be submitted
as mutations. Older bridge binaries can discard the new maps when rewriting
config; downgrade preservation is unsupported.

Rolling back past 3.58.0 can bring numeric compaction back: an older bridge
ignores harness defaults and inherits the nearest number or its built-in
200,000. Its next config save drops the harness-default lists, and saving a
conversation's agent record drops that conversation's flag. After upgrading
again the device still resolves to the harness default, but project, workspace
and conversation choices inherit. Back up the config file and conversation store
before rolling back, then set missing choices again individually so later
changes are kept. This is from inspecting the older code; no older bridge was
run against these files.

Under the harness default every count Build would report is null: the
resolved observation is `{tokens: null, harness_default: true, source}`, the
digest's and `conversation.settings`' `compact_at_tokens` is null, and a
sender's context reading carries no `compact_at`. Build never estimates the
harness's own trigger.

Wire 3.22.0 exposes these maps through `settings.get/set`, project records and
workspace records. `project.set_compaction` takes `project_id` and
`compaction_thresholds`; `workspace.set_compaction` takes `workspace_id` and
the same patch. Each returns its authoritative scoped record. Unknown params
and providers are refused, as are zero and unsafe mutation values. Device
settings reject mixing the legacy scalar and map. The legacy scalar read
retains its compatibility limitation; new clients read the resolved maps.
Successful policy changes emit `compaction.changed` as a scope/owner
invalidation to opted-in clients. No settings replica travels in that event.
The event causes authoritative scope and affected held roster reads; ordinary
state invalidations continue to carry session-open policy changes.

#### Compaction session policy

`bridge/src/harness/compaction.rs` owns the wrapper contract. Each admission
captures the resolver's threshold (tokens or the harness default) and source,
the queued launch's frozen model/provider choice, the canonical thread
generation and a unique launch identity. `AgentLaunch`, `SpawnOptions`, `PreparedAgentLaunch`
and `SessionOpenRequest` carry that same value through off-lock preparation.
A settings edit during preparation stays pending for the next opening.

The common harness opener decorates the opened session with `PolicySession`.
Its active `AppliedCompactionPolicy` is unavailable until the carrier confirms
a successful start or resume: ADK's init announcement with no startup refusal
and Codex app-server's accepted thread response are the protocol boundaries,
independent of whether an early send already reports Working. Failed launches
install no active policy. Publication checks the captured thread generation before touching
newer runtime settings, tokens or waiting clients. Capture routers have no
canonical conversation and retain their existing launch behavior without a
policy snapshot.

The snapshot records requested tokens/source, enforcement, launch identity,
version/evidence/reason and optional native settings. A requested value is
configuration intent, not an observed exact compaction trigger. Wire observations
keep configured/inherited policy separate from the active session snapshot;
saving settings does not replace the active policy before reopening.

**Harness default (#205).** A policy whose requested threshold is the harness
default is Native with reason `harness_default` and no native settings,
translated trigger or between-turn scheduling, on every provider. Claude
leaves its spec untouched (no `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, settings
merge or `--autocompact`), even when managed policy disables auto-compaction:
the user's own Claude configuration then decides, and Build adds no fallback.
Codex sets no `model_auto_compact_token_limit` override. Pi receives no
threshold; its policy says `harness_default: true` so the extension keeps
reporting telemetry without one. Compacting by hand (`/compact`, the Compact
action, `compact_self`) keeps the availability it has under a number: refused
where managed Claude policy disables the command and on a Pi version Build has
not qualified.

**Native-first compaction (#884): every wrapper lets the harness compact itself.**
Build's automatic between-turn scheduler is reserved for a harness without an
automatic compaction mechanism. All five current providers have one: Claude
TUI/ADK, Codex TUI/app-server and Pi. Their normal launches never schedule a
Build threshold command. Explicit user/agent `/compact` remains available where
supported. Managed policy can override a child's settings: this is observable,
not permission to claim a native trigger was observed. Claude has one explicit
exception: when inspected managed policy disables native auto-compaction,
Build owns its requested threshold with `between_turn` enforcement and a reason.
A window override alone stays Native.

Both Claude carriers share `harness/claude_compaction.rs`. The requested
100000–1000000 tokens select the native **window** directly. Other positive
values, including unsafe legacy values, use `auto`; they never disable native
compaction. Both child environment and hook `--settings` set
`DISABLE_AUTO_COMPACT=0`, `DISABLE_COMPACT=0`, `autoCompactEnabled=true` and the
chosen window; stale percentage overrides are cleared. `--autocompact` carries
the same window or `auto`. Output limits, model selection and unrelated settings
are preserved, including native precomputation defaults. Policy-free router
launches also request native `auto`.

This intentionally replaces #656's exact-trigger promotion requirement. The
2.1.284 inspected trigger is approximately
`min(native_window, model_window) - min(maxOutput, 20000) - 13000`.
The active observation exposes `native_window`, an explicitly inexact formula
and optional catalog-based estimate; `translated_trigger` stays null for this
production path. Catalog windows do not prove managed remapping, output budgets
or fallback models. CLI version evidence is reported, not an exactness gate.
The old exact mathematical translator remains independently tested for
historical qualification fixtures.

Bounded read-only managed-policy inspection reports conflicting key names or
an unreadable/unverified-policy reason without disclosing values. A managed
disable (`autoCompactEnabled=false`, truthy `DISABLE_AUTO_COMPACT` or
`DISABLE_COMPACT`) selects the requested-threshold between-turn fallback.
Truthy means `1`, `true`, `yes` or `on`, ignoring case and whitespace. Local
base/fragments are merged in filename order; an enabling later value wins.
A raw remote cache cannot establish live eligibility, so its conflicts remain
warnings rather than authority to install a competing scheduler.
When `DISABLE_COMPACT` also blocks the command, input runs normally below the
threshold. At or above it, Build refuses the waking delivery without sending
input or a compact command and records one durable failed outcome/attention
per unresolved blocking episode on the agent conversation, with the original
task/coordinator failure notice. A typed internal marker is stored in the
bounded Thread metadata in the same owner transaction as the failed outcome;
duplicate checks use that captured bit, with no history query or database/read
pool access. The admitted policy is available before ADK init without claiming
it is an active observation. Captured admission can expose BetweenTurn
enforcement/reason before init while `active` remains null; admitted Native
never becomes an active observation. Later due wakes are refused without more attention
rows. Usable policy, successful compaction or normal completion clears the
marker, so a later block gets fresh attention. ADK publishes a distinct
successful-turn counter only at an authoritative successful result; partial
model output, failed/interrupted results and duplicate results do not qualify.
An episode's launch/counter baseline fences older completion observations.
No replay is scheduled. Tests inspect only temporary fixtures and never home configuration. `planning/v2/Claude Compaction Qualification.md` records the
original qualification and #884's revised contract and static reactive audit.

Claude's native reactive compaction also depends on automatic compaction being
enabled. The statically inspected 2.1.284 query loop recognizes a synthetic
`Prompt is too long`, summarizes/replaces context and retries the original query
with bounded retry/deeper-pass guards. It can fail because of hooks, abort,
insufficient groups, fixed prompt size or upstream summary failure. An already
over-window resumed session can therefore attempt native recovery on its first
wake after reopening with these settings. Build sends no replay or extra compact
command. An unrecovered terminal error reaches `TurnFailed`, failed outcome,
RunFailed attention and the ordinary dispatcher/task failure-notice pipeline;
`subtype=success` never overrides `is_error=true`. Usage refusals retain their
separate reset contract, and acknowledged interrupts do not become failures.
A synthetic error recovered before a successful result produces no TurnFailed.
No fresh continuation/handoff is constructed; it would need an explicit context
selection and durable delivery contract.

ADK recognizes both PreCompact hooks and 2.1.284 `status=compacting` as one
compaction start. Only `compact_boundary` establishes completion and changed
context. Status and hook events do not finish the ongoing turn or consume
queued input; failed attempts cannot report successful compaction. The Claude
TUI reports start and completion through its generated PreCompact/PostCompact
commands and the compaction sidecar. Its fake-child integration test runs those
commands through the sidecar follower and activity pump during an open turn:
PreCompact and terminal text cannot establish success, PostCompact completes the
compaction row, and both leave the session working and its queued follow-up
untouched. After an explicit turn end, the real delivery queue sends that
follow-up once without injecting a Build threshold command under Native.

Both Codex carriers share `harness/codex_compaction.rs`. Their native defaults
remain active and Build no longer schedules competing between-turn compaction.
Production delegates to the provider without writing native token-limit or
scope overrides. The historical 0.160.0 exact translator remains tested but
unqualified for custom threshold injection; configured Build tokens are not
claimed to be the provider's actual trigger. User/project configuration,
model windows, selected profiles and routing remain provider-owned.
`planning/v2/Codex Compaction Qualification.md` distinguishes historical isolated
custom-limit evidence from this native-default contract. App-server context
window exhaustion is a permanent failure: it emits one TurnFailed and keeps the
thread usable for an explicit manual compaction; no Build automatic retry is
introduced. Its fake protocol covers both accepted and refused manual compact
responses without claiming live-provider success. A reading above a configured
Build count alone is not evidence of overflowing the provider's actual window.

Codex app-server compaction items and the TUI's persisted `compacted` records
remain activity within an open turn. Fake children exercise both through the
real runtime pumps and delivery queue: failed items, foreign sessions, old
history and terminal banners cannot report success; successful compaction keeps
the session working and queued follow-up intact. After the turn ends the
follow-up is delivered exactly once, without Build threshold compaction under
Native. Fresh/resumed config fixtures independently preserve stale file bytes
and isolate concurrent sessions' captured thresholds.

Pi's adapter (`harness/pi_compaction.rs`) preserves native threshold and
overflow compaction, with no Build automatic threshold scheduler. The extension
never cancels a native threshold hook, even if given a stale enabled-policy
payload. Build's tokens remain requested intent, not an injected native limit.
Pinned 0.86.1 hooks and the private sidecar observe working/context/compaction;
manual compaction still requires a confirmed idle boundary. Unknown versions or
broken telemetry report unsupported observation, while Pi's native machinery
and healthy Build tools remain available. No user/workspace configuration is
rewritten. `planning/v2/Pi Compaction Qualification.md` records the original
carrier evidence and revised native-first behavior.

Startup and one-second telemetry heartbeats remain independent of MCP
initialization. Identity-bound acknowledgement receipts and readiness fencing
are retained for observer health; they never authorize cancellation of native
compaction. MCP transport failure still reaps the owned MCP child and signals
Pi so the normal tab-exit path can respawn working tools. Telemetry failure
alone never kills a healthy Pi/MCP process or authorizes a Build scheduler.
Each extension reload advances a launch-scoped
generation and restarts its sequence at one. The bridge requires a new starting
record, resets context and readiness, and rejects records from retired
generations. Foreign launch identities, replayed sequences and malformed or
missing records cannot establish trusted observations. Terminal EOF drains final complete
records without publishing another idle boundary, then closes activity even
while the ended session remains available in the terminal.

Ordinary Pi work becomes idle only at `agent_settled`, after retries, tool work,
automatic compaction and queued continuations. `agent_end` and `turn_end` only
refresh context. Idle manual compaction does not emit `agent_settled` in
0.86.1: its completion hook schedules a macrotask that verifies idle with no
pending continuation before reporting settlement. A newer work event defeats
that deferred check. Build rejects a `/compact` send without a confirmed idle
boundary; the command itself immediately reserves that boundary as working.
Pi owns the observed start row, so the shared send path does not append a
second synthetic start. Only the observed `session_compact` boundary can
complete an attempted compaction. Failure, abort and cancellation never do. Overflow compaction
remains activity within the ongoing turn and is identified as overflow
recovery, not enforcement of Build's configured threshold.

Null context clears the session reading and advances a cumulative invalidation
counter. The shared status pump clears the persisted reading and its dedup
state even when watch updates coalesce; an identical later, fresh reading is
then observable again. Pi additionally requires the persisted reading to match
its current observation before declaring automatic compaction due. The common
ledger and queue deliver deferred input once after compaction settles.

Automatic delivery asks the live session policy whether its last trustworthy
context reading reached the captured threshold (`>=`). Idle warm sessions are
eligible. A cold Claude managed fallback with an available compact command also
uses its captured admission policy and saved reading before its first input,
even before init. Unknown readings and legacy sessions without a snapshot never
schedule threshold compaction. Native mode never schedules a duplicate
Build threshold command. The existing ledger, manual/agent-requested commands,
queue and consumption receipts retain their behavior. A successful send spends
its reading once. Failed/cancelled/interrupted native compaction items are not
successes and cannot clear context or consume a pending receipt; a successful
native compaction is activity within the ongoing turn.

Actual reopening, including recovery after process loss or bridge restart,
resolves the policy again. Exact resume preserves the conversation's saved
context reading and timestamp, including for an idle reopen or bridge recovery.
That reading remains available for threshold decisions and
compaction before/after reporting. A resume probe that establishes the recorded
session is gone clears its reading when the replacement starts fresh;
conversation reset also clears it. Warm turns, idle demotion (which retains
the live session) and browser attach keep their policy snapshot. Delegated native
policies allow carrier-supported model changes; the provider clamps its window
for the effective model. Only an exact translated native trigger requires
requalification at an opening. A future between-turn fallback would retain its
captured threshold across a supported in-place model change.

### Workspaces and worktrees

`WorktreeManager` (`bridge/src/worktree/manager.rs`) is the entry point for
**git** checkouts. Its two isolation backends (`backends()`) live in
`bridge/src/isolation/`:

- `worktree.rs`: a git worktree created through libgit2 (`git2`), not the
  `git worktree` CLI.
- `rift.rs`: a copy-on-write checkout through the Rift CLI.

Rift availability (`probe.rs`) checks the paths on every call, then asks the
CLI for four help pages. `probe/help_cache.rs` remembers a pass process-wide,
keyed by the resolved absolute executable and its file identity (device,
inode, size, mtime, ctime), so periodic projections stop forking four children
per project. A missing CLI and a failed probe are not remembered, and a search
path a child could resolve per working directory (PATH unset, or with an
empty or relative entry) probes every time. A pass is stored only when the
identity is unchanged across the probe. No lock is held while probing.
The cache trusts the identity of the file it runs, so `rift` on the bridge's
PATH must not be a wrapper whose target depends on the working directory (a
mise or asdf shim, or a script that runs a per-project binary): a remembered
pass for the wrapper would stand for whichever binary it runs. Dynamic
libraries the CLI loads are not part of the key.

The account setting reports the first project's availability. With no project
registered it probes the device instead: the same CLI check, run against the
nearest existing ancestor of the worktrees root, creating nothing.
`settings.set` and an uncached `settings.get` probe at that moment; snapshots
read only the stored answer in `app/snapshot_projection/device_isolation.rs`,
observed at startup and off the app lock in each maintenance pass.

`isolation/executable.rs` decides which Rift runs, for capability checks and
checkout operations alike, and is asked each time. A `rift` on the bridge's
PATH always wins, even an unusable one; the copy Build installed is used only
when there is none. The bridge, agent and terminal PATH are never changed.

**Installing Rift.** `bridge/src/rift_install/` installs one pinned upstream
release for the current user, when a person confirms it in the device's Work
isolation settings. No client value selects the version, source, digest or
destination, and no MCP tool reaches it.

- `platform.rs` compiles in the version and each platform's archive digest.
  `service.rs` decides what the device can be offered: an install, a check of
  the copy already in place, or the reason there is neither. An existing
  `rift`, a platform without a release, and a checkout volume known not to
  support copy-on-write (`storage.rs`) each block it. An unrecognized volume is
  offered, described as unverified, and decided by the first checkout.
- `install.rs` bounds the download, verifies its SHA-256 before unpacking, and
  stages the binary beside `~/.local/share/build-bridge/rift/bin/rift` before
  moving it into place. It never replaces a file that is already there.
- `bridge.install_rift` carries the `device_id`, `version` and `action` the
  person confirmed. The bridge refuses any that no longer match, so a confirmed
  check can never become a download. It is a write, outside
  `ack_confirm_methods`, so it is never queued or replayed.
- `bridge.rift_install_status` reports progress. A copy in place that Build
  could not run is `check_failed`; one that ran while the settings refresh
  failed is `refresh_failed`. Both retry without downloading. `project_reason`
  says why the first project, which answers for the device once there is one,
  keeps Rift locked even when its CLI works, so the client never blames the CLI
  or a settings refresh for a project's layout. There is no push
  event: `spa/src/core/riftInstall.js` polls while an attempt runs, then pulls
  `settings.get` into the cache. The isolation preference is never written.

**Shared Rift sources.** Rift 0.0.13 writes the registry row ID in the
source's `.rift` marker. Build still uses a separate `.rift/registry.sqlite`
under each project's checkouts. On first use of a marked source in another
project, Build matches the ID and canonical path to a root row in a Build
registry and inserts just that root row into the receiving registry. The
write checks the pinned schema and runs under a source lock in a SQLite
transaction. Existing checkouts and markers keep their original format, so
older bridges can open workspaces created after this change. Each project's
Rift list, removal and garbage collection use its private registry. Project
deletion and its journal continue to use the recorded project registry.

A cache of verified source registrations beside the project checkouts
survives deletion. Build can look for proof in the private registries when
it cannot read this cache. Ordinary initialization continues through the
installed Rift even if its registry format differs from the pinned schema.
The creation wizard checks inherited and added sources before publishing
the new project. A marker with no matching Build record
refuses Rift without changing the source or its registry.

Sources with no git repository bypass the manager. The workspace code in
`bridge/src/app/workspaces/mod.rs` calls `copy_directory_with_rift_root` in
`bridge/src/isolation/directory.rs` directly. That function makes a plain copy
under worktree isolation. Under Rift isolation it makes a Rift snapshot, and it
falls back to a plain copy, recorded as a downgrade, when Rift is unavailable
or fails before writing anything.

**Where workspaces are stored.** The primary root is `<worktrees>/workspaces`:
one directory per project, plus the sidecar records (`.locks`, `.legacy`,
`.delivery-reservations`, `.creation-reservations`), which always stay there. A
project can also have locations on another drive, each laid out as
`<location>/<project>/<workspace>`. `bridge/src/workspace/storage.rs` owns that
choice (`StorageRoots`).

- The setting picks the root for new workspaces only. An existing workspace
  never moves, so every location a project has used stays listed and is loaded
  beside the primary root. With no setting everything uses the primary root.
- `buildctl --env dev bridge workspace-location` writes
  `.workspace-locations.json` in the primary root and an id marker in the
  location. `WorkspaceRegistry::recover`, which only a bridge start calls, copies
  the settings to `.workspace-locations.active.json`; every registry opened
  while that bridge runs reads the copy, so they all agree.
- The bridge never creates a location. A path without its marker is a missing
  drive: new workspaces, resumed reservations and deletion of that project are
  refused, with no fallback to the primary root. Other workspaces keep loading.
  Rows already in memory stay; after a start without the drive, its workspaces
  are absent until the bridge starts again with it.
- A checkout on a missing drive is away, not deleted. Boot recovery and the
  vanished-run sweep leave its conversations alone
  (`WorkspaceRegistry::storage_away`). Git worktrees made in a location are
  locked (`git worktree lock`), so no prune drops their registration, and
  receiver maintenance keeps a closed review whose locked checkout is out of
  sight. Build's locks carry their own reason (`isolation/location_lock.rs`).
  Before a removal takes any file or record in a location, it checks every
  checkout's lock: one a user made, or one that cannot be read, refuses and
  leaves everything in place. The roots the bridge loaded decide what is in a
  location (`StorageRoots::placement`), so one that loses its marker while the
  bridge runs refuses too. Where checkouts go one at a time, each is checked
  the same way again just before its files. Unregistering checks the reason
  again. Ordinary workspaces keep the older order, where Git refuses after the
  files are gone.
  A Rift copy needs its source and the location on one filesystem.
- Each root has its own `StorageAnchor`. Callers ask for
  `storage_anchor_for(path)`, so creation, retry, reclaim and deletion are
  contained in the root that owns the workspace. A location serves only the
  projects configured for it.
- Unreadable settings refuse every new workspace; an invalid entry refuses only
  its own project. Existing workspaces in the primary root load either way.

**Environments, projects and sources.** An environment owns source references
and their monotonic source-ID counter. A project is a line of work under one
environment, with its own task board, agents and workspaces. Its effective
sources are the environment's sources followed by its project-added sources.
The M1 wizard creates sibling projects without additions; the M2.1 bridge also
accepts `added_sources` on `environment.create_project`. With `environment_id`,
`project.create` treats its `sources` as project additions; without it, the
legacy call makes an implicit environment from those sources. Projects sharing
a home route stored identity by `project_key`, resolved through
`AppState::project_by_key`, rather than by directory equality. Migrated keys
retain the old home path; newly created sibling keys are `project:<uuid>`.
Filesystem work uses the resolved `home_path` or source path.

Creating a project is one journaled attempt in `app/creation/`. The bridge
saves the project identity before preparing added sources and writing config.
`environment.create` first prepares sources and publishes the environment.
With `project_agent`, the bridge then ensures the project's conversation and
pinned coordinator over its stable scratch directory. The empty object uses
device settings. Explicit provider, model and effort apply to this pin alone.
The bridge validates explicit choices before publishing either resource.
Until the attempt ends, its creation claim holds the initial agent request
by project key. A client opening the project or a task delivery that creates
the first pin during that interval uses the same choice and operation ID.
Recovery rebuilds this claim from the journal.
The step posts no message and launches no harness. A restart before the
checkpoint finds the same owner. On a known failure after project creation,
the SPA can repeat `project.ensure_conversation` for that project, then resume
any requested workspace with `workspace.create`.

Only a supplied `workspace` object (including `{}`) runs workspace preflight,
reservation and materialization. Omitting it creates no checkout or branch.
Replay compares the saved request, including the presence of those objects,
and returns the original outcome.
Creating another workspace in an existing project with frame `write.operation_id`
uses the same executor without the project step (see
[Durable write foundation](#durable-write-foundation-739)).

The SPA wizard (`createWorkspaceWizard.js`, with page rendering in
`createWorkspaceWizardRender.js`) has separate New project and New workspace
drafts. New project opens on the most recently used environment unless a
shortcut or a saved draft selected another. Its menu lists each environment
once with its device. The last action opens the environment editor, which
also opens directly when there are no environments. The optional name,
Project Builder and extra project-only folders or Git repositories share the
form (`createProjectForm.js`). New workspace still makes a first workspace
when an environment is chosen.
On a device with cached `project_only_creation`, both ways of creating a
project offer `projectAgentPicker.js` using that device's cached models and
Project Builder setting. In New project, choosing a harness immediately selects
its default model and clears the old effort. The displayed choice travels in
`project_agent` for an existing environment or `project.project_agent` for a
new one. A withdrawn choice needs reselection before submission. A retained
attempt keeps its submitted choice for recovery.
The write service rechecks the greeting on admission
and replay. Older environment bridges show **Create project and workspace**
before submission. Progress uses the retained attempt's steps across reloads.
On success the SPA caches the conversation with the project, opens the
project with its Project Builder selected or returns it to the Inbox create
window.
In New workspace, search and footer actions stay pinned while targets scroll
in the middle region. Advanced is one native details
element in the footer: its body stays directly below its summary, has a capped
height and scrolls independently. The list shrinks to keep pinned controls
visible when Advanced opens. Selected names and device names
use single-line ellipses with full-text titles; a separate Offline label stays
visible and the outcome uses short task-board copy without repeating the name.
Error and retained-progress regions scroll within three lines so their text
cannot displace the actions.
Page 2 edits a local new-environment
draft, and Use environment selects it back on page 1. The wizard's folder
picker uses the same native dialog shell as project settings and mounts beside
the wizard body so cached listing updates and wizard redraws can run
independently. Choosing a folder updates its draft row. Dismissing the picker
returns focus to that row's Choose folder button. Existing page-3 drafts
migrate to page 1 on restore. For environment targets the SPA supplies a blank
name from the target name with the lowest free cached sibling suffix; the
bridge still requires a nonblank project name. Creation requests, immediate
local draft writes and durable progress keep the existing boundaries.
`createWorkspaceSettlement.js` decides what the wizard opens from. Before a form
mounts it clears every kept creation that succeeded, and a draft whose operation
succeeded or was already cleared, so the form is empty. Closing a Done sheet
clears both too. Attempts still running, being checked, failed or expired are
offered again. A draft whose operation is not in the local cache is kept.


Each source (`ProjectSource`, `bridge/src/app/projects/mod.rs`) is a folder with a
label (`name`), the folder name it mounts under in workspaces (`mount`,
fixed once a source exists), a base branch, and whether it is a Git
repository. A project has no remote of its own. A source's remote is its
checkout's `origin`, read from the checkout for every row
(`ProjectSource::origin`, via git2 in process). `config.json` keeps no copy of
it, and ignores the copy older bridges wrote. The project row's `remote` is its
first source's. Its `path`, `base_branch` and Git classification belong to its
recorded home (the orchestrator's location), initially its first source.
Unlinking that source does not retarget the home, its Git metadata or the
orchestrator to the next source. Stored references can retain unavailable
folders, while live source projections and workspace cuts skip missing or
non-directory paths, as the legacy loader did. When all references are
unavailable, the live home fallback stays temporary until a membership edit
adopts it. Promotion preserves its settings and allocates a fresh ID if its
legacy ID belongs to a stored reference. Allocation reserves source IDs in
both canonical and legacy records, including parked projects and pending
additions, and respects every member's recorded counter even after an ID has
been removed. Addition admission, fresh-project source creation and fallback
promotion share the same mint function. Additions prepared off lock receive
final IDs again inside their membership transaction, against current
reservations, so concurrent preparations cannot publish duplicate identities.
Hidden references are never replaced by the fallback.
Source references use canonical directory paths as their location identity.
Different environments or projects may reference the same directory; one
project's effective sources may include it only once. Admission and settlement
check owning environment and project-added records, including parked
references, rather than only the live projections. Before configuration is
written, settlement rechecks canonical paths, vault and containment fences,
effective membership and clone remotes against the current registry. This
includes repoints, additions and new projects. Linked worktrees remain distinct
directories.
Managed clone and repository-creation destinations are checked against recorded
sources, live and parked project homes, and workspace locations before creation
starts. They have in-memory claims through preparation and settlement.
While a batch is being written, other Build source registrations
cannot enter its destinations. A fully prepared clone may be referenced by
another owner at the same directory; containment and competing clones remain
refused. Failed-registration cleanup keeps any checkout now referenced by a
source, project home or workspace, including pending workspace directories.
Otherwise it takes a deletion claim under the app lock,
then removes the checkout off-lock. Source admission and settlement refuse
overlap with that claim until cleanup releases it. These claims coordinate
Build's registration and cleanup; they do not replace Git's repository lock.
Unlinking a reference never deletes its folder, even for the last reference
to a managed clone. Reference settings update their owning record and its
dependent project projections; other references to the directory keep their
settings. Git mutations invalidate views for every referencing project and
affected checkout, while sync status remains keyed by project and source.
The shared common-Git-directory lock continues to serialize repository work.
Git mutations, source sync and directory cuts capture their source and workspace
identities before acquiring that lock. A worker that waited for Git releases
the lock before rechecking app state and retries within the original deadline.
Captured topology revisions reject repoints and replacement registrations, even
when the final path is unchanged. Git releases its lock before the worker
recaptures observations or settles the result. Source sync holds a filesystem
lease through settlement. It resolves the Git common directory off-lock
before admission, so worktrees with separate paths still share registration
exclusion. A blocked manual request stays queued if its source registration
is still current.

Deferred filesystem work carries its checkout paths from admission to
settlement. Workspace lifecycle checks match overlapping roots, including
aliases across projects. Destructive workspace work verifies physical alias
membership off-lock before changing files. It reads the registry's current
checkout placements and locks, retrying the probe if a relevant placement
changes while it runs. The deletion lease takes over
writer exclusion after the final reclaim check and keeps it through settlement.
Work with unresolved ownership keeps its device-wide lease. Source edit
admission and settlement each reserve every project the source reaches: the
owner of a project's own source, or every member of the environment that
shares an inherited one. Each section resolves the reach again under its guard
and widens the grant until it covers it, and settlement keeps the projects
admission reserved. A remote change, an unknown project, environment or
source, an environment with no members, or a workspace outside the reach that
uses the source path or the resolved folder it moves to keeps exclusive
Device, as does a reach that keeps moving after three attempts. A settlement
under such a narrow grant does not reconcile the device registry: it leaves
the device lifecycle dirty for the next Device dispatch, which is either the
next routed verb or the Device settle queued once that grant is released
(by the routed verb, the MCP frame or the delivery sweep step).
The Git and configuration probes run outside the reservation. The edit owns
move claims on its project or on its environment and each member. A claim
invalidates the owner's idle revision and lasts through settlement, including
failed edits. Each cut group takes shared project grants for its source owners
and applicable environment members at admission and revalidation. The captured
idle revisions and filesystem leases cover the unlocked Git phase.
The routed dispatch and its final settlement around these sections still take
Device.

Deferred workspace writers publish their own manifests at settlement. While a
writer is in flight, a registry reload preserves the previously published row
or its absence and keeps its topology revision current. Git initialization
and provisioning retry check that hold before modifying the manifest.
Workspace deletion captures the owning project at admission and retains the
removed conversation's message timestamps for that project's inbox at settlement.

A first run-stat fill uses the full board publisher. Refilling an invalidated
stat for a published run can refresh just that owner and its dependencies
while holding the install guard. A changed layout or pending broader
publication uses the full path. The board notice follows installation of the
read and push rows. If the refill cannot publish yet, the next accepted full
snapshot carries the deferred board notice.

When a refresh replaces a cached run stat, it publishes from a snapshot
assembled outside the app guard. A newer snapshot can invalidate the assembled
update. Two rejected attempts lead to one synchronous publication from current
state so Git subscribers still receive the committed refresh. That fallback
logs `fallback=sync` with its attempt count under the diff refresh label.

Run stats, checkout scans and workspace summaries all count a dirty checkout
against a base tree, and `bridge/src/diff/counts.rs` keeps the last count of each
(checkout, base tree) pair process-wide. A refresh always walks the checkout to
find what changed, derives a key from that one diff (`diff/key.rs`), and counts
lines from it only when the key differs from the stored one. The key covers the
base tree, each changed path's status, object ids and modes, its size, inode,
mtime and ctime, the `core`, `diff` and `filter` Git settings, and
`info/attributes` and `core.attributesFile`. Branch, ahead/behind, commit times
and workspace push counts are read on every refresh. Workspace summaries count
the rendered patch and the others use libgit2's line stats. The two can differ
over untracked files, so their counts are stored separately.

Because a stored count is checked against the checkout on every read, nothing
invalidates it. Reads are numbered as they begin, and a count never replaces
one that a later read stored or reused. A count is not stored when a changed
file's metadata moved while it ran or is under two seconds old, since a second
edit in the same filesystem clock tick could leave the metadata alike. A delta
naming a submodule, or a file not deleted whose metadata cannot be read, is
always counted. The store holds at most 4,096 counts, evicting the one unread
for longest, and each external checkout scan drops the counts of checkouts no
longer on disk. No lock is held during Git work. A write through an already
dirty shared memory map, a Git-ignored `.gitattributes` and Git's default
machine-wide attributes files are outside the key.

The M3.2 `project.rename` and `environment.rename` change display names
only: a nonempty trimmed line of at most 200 UTF-8 bytes, with control characters
and Unicode line/paragraph separators refused. IDs, source mounts and paths stay
fixed. The `environment.add_source`, `remove_source`, `update_source`,
`sync_source` and `set_isolation` operate on environment-owned references even
without a live project. Source membership is validated against every dependent
project's additions, including parked records; existing workspace directories
retain their cuts. Project and environment isolation overrides are independent,
resolved project → environment → device. Manual environment sync uses the existing
background service and common-Git-directory lock; its status has an environment
and source key, while project statuses retain their project and source keys.
Configuration edits stage prospective references under the app lock, capture
immutable observation inputs, then restore the visible configuration while the
existing deferred lifecycle probes repositories and isolation availability off
lock. Settlement revalidates the durable configuration, retains current per-owner
sync conclusions, and persists before publishing the configuration and owned
observations together. Conflicting configuration edits require a retry. Cached
source remotes match both source ID and path. Due sync passes include environment
references, including environments with no live projects.
These seven verbs have explicit HTTP resources and fixtures and are advertised
at wire 3.39.0 with the merged M3.3 product surface. Project rename uses
`projects.rename`; environment rename/source/isolation edits use
`environments.rename`.

A configured project whose home folder is missing at boot is parked, not
dropped (`bridge/src/app/projects/parked.rs`): its configuration is kept
verbatim and written back on every save, its `proj-N` stays reserved, and
whenever something needs it — a worker starting, `project.list`,
`project.ensure_conversation`, `project.create`, the source-sync timer — the
bridge looks again, loads it under its own id, and binds the owners a boot
could not bind, so its conversation, pin and workers answer unrepaired.
A project whose home is not a Git repository is a valid project: its project
agent spawns and is delivered to there (`agent_launch_for`, not `orch_for`),
and only the verbs that use git (branches, diffs, git checkouts) refuse it with
"project is not a git repository", which the SPA's compose box turns into the
Initialize Git offer (`spa/src/core/gitInitializationOffer.js`, #297). Nothing
runs `git init` without the user asking.
A repository with no commits yet is a Git project too: `open_repo`
(`bridge/src/lifecycle/projects.rs`) takes its base from the unborn HEAD, or
the one given, and does not resolve it until something needs a commit.
The project's Files face (`#/project/<id>/files`) browses those original
sources directly, one collapsible root per source, using the workspace's
shared explorer. Files, tabs and folded roots have project-scoped records,
and each source has a separate directory cache. `fs.projectSources` gates
the explicit project/source selector; an older bridge can still browse the
first source through its legacy project-only scope.
An explicit toolbar return restores the project's last face from local UI
state (`spa/src/core/projectRailState.js`); ordinary project links still open
Tasks. Moving a source changes its Files cache namespace. An open draft stays
visible, but its captured source location must still match before any read or
save is dispatched, so moving a folder cannot redirect that draft's save. On
a bridge that announces `fs.projectSourcePath` the SPA also sends that
captured location as `source_path`, so the bridge refuses a stale scope
itself even when the client's copy of the project is out of date. A
project source's root resolves to its canonical path, as a workspace
source's does.
The Git verbs reach each original source the same way (#529): every `git.*`
verb a Changes pane calls takes `project_id` + `source_id` + `source_path`,
announced as `git.projectSources`. `source_path` is required there, and
membership and the moved-source check come from one resolver shared with
Files (`resolve_project_source`, `bridge/src/app/projects/source_scope.rs`).
A moved source answers `conflict`; a plain folder answers `invalid_params`
("not a Git repository"), so no Git verb reaches some enclosing repository.
Every key a source scope answers is namespaced by project, source and
captured path: `status_key` and each status file's `content_key` (`git.status`,
the status every mutation answers, and the pushed `git` item), the
`content_key`s of `git.diff`, `git.changeset_diff` and `git.unpushed`, and
`git.unpushed`'s `diff_key` and the pushed `unpushed.diff_key`. No other Git
answer carries a key. So two sources with identical changes never share a
cache key, and a moved source starts a new namespace. A workspace directory's
unpublished keys stay raw, because its narrowed `git.changeset_diff` has to
agree with them. History marks nothing,
as the primary checkout's does; `GitScope::marks_unpushed` chooses a
workspace directory's publication marking explicitly. `git.changeset_diff`
reads a source's uncommitted work, like the primary checkout's. Legacy
`{project_id}` still reaches the first source with its established keys.
The same three fields name a source to `changes.subscribe` (scope kind
`project_source`, `changes.projectSources`). Every source, Git or plain, is a
watched entity keyed `project-source:` + a digest of project, source and
captured path (`project_source_entity_id`, `bridge/src/changes.rs`); its
items carry `project_source` and the keys its own Git verbs answer. Scope
`all` never covers those entities, so an older client hears exactly what it
did. A subscription given a new scope (another folder, `all`, an entity, the
board) drops what it held for the old one. A frame already taken is sealed
off-lock and sent under the bus lock only if the very subscription that
took it is still there (an instance minted per subscribe, so an id
unsubscribed and subscribed again is a new one) and its scope epoch still
matches. So once the re-scoping `changes.subscribe` is applied, no
old-scope frame follows it. A source moved or removed in settings leaves the
roots snapshot and its watcher stops. Reconcile passes apply their snapshots
in the order they read them, so a stale pass cannot restart that watcher.
The facts source checks immutable source identity; moved or removed sources
come back `withdrawn`, and their items are dropped. The independent observation
producer rechecks that identity before publishing its off-lock reads.
A frame whose facts passed that check just before the move
can still go out just after it. It carries what the old folder held before
the move, under the old `project_source`. Nothing collected after the move
goes out for the old folder. `project.sync_source` also accepts an optional
captured `source_path` (`sources.syncBasePath`, wire 3.21.0, #530). A manual
request captures the registered location and configured base through the
service queue; after acquiring the source lock the service rechecks both,
refusing a moved source rather than syncing either its old or new folder.

`term.create`, `term.list`, `term.attach` and source-asserted `term.close`
accept the same exact original-source selector under `term.projectSources`
(wire 3.21.0, #531). Plain folders support shells too. Terminal scope parsing
in `app/runtime/terminals/scope.rs` rejects malformed, foreign, mixed selectors
and caller roots before opening a PTY; `source_path` asserts the registered
location, and a moved location returns `conflict`. Each explicit source shell
keeps immutable project/source/location ownership beside its canonical cwd.
Lists and `terminals` facts use that ownership, so registered aliases sharing
a folder still have separate explicit tab rows. Legacy scopes remain canonical
root aliases, including shells opened before an explicit source selector was
available; input/resize/ack continue to address the captured terminal ID.

Client detach or reconnect keeps the shell and ID. Explicit tab close, EOF,
a missing root and project deletion use the existing kill/reap and screen
closure lifecycle. Source move/remove refuses while shells stand in that
source folder, naming their IDs. Create and move/remove admission run under
the app lock. All four terminal verbs probe physical scope paths outside it,
as does PTY spawn. Primary and scanned external lists retain the stored path
if canonicalization fails. Workspace and explicit source scopes require a
canonical root, and run scopes require the checkout to exist. Attach and close
use `term_id` alone unless `workspace_id`, `source_id`, or `source_path` is
supplied. A pending spawn holds its checkout and source location until
registration or child retirement. The existing Updating reservation blocks
shell starts and source removal throughout deferred source update work and
settlement. Reserve and commit guards recheck project deletion. Deletion
refuses while that project's shell spawn is pending and collects its registered
shells for retirement, even when their original source folders survive deletion.

An unregistered legacy workspace list uses published scope inputs to find
the candidate checkout, probes its canonical root, and filters published
shell rows by that root. It takes no application guard and waits on no
SQLite work. A single-flight job for the alias runs on a separate thread,
revalidates the scope, writes the registry dirty marker, and installs the
alias under a memory-only guard. Create, attach, and close persist the
marker before committing a legacy alias. Fenced registry reconciliation
for all four runs off the app lock on a separate thread, and the reply
never waits on it. Dispatch paths that retain the reply envelope start
follow-up work after enqueueing the reply. Paths that extract the payload
start the thread before returning the payload and do not join it.

Label changes leave live shells alone. These holds
keep the source's membership/location consistent; they do not restrict shell
commands or serialize them with Git/base sync. Worker holds also permit
source shells and base sync; both shell and worker holds must end before
relocation or removal.
A worker-held source can open and attach a shell while base sync waits on its
Git lock, and sync can fast-forward with that shell still open. Closing the
shell leaves the worker's location hold intact. An already-admitted terminal
create rechecks Updating before reservation and registration: a move's
reservation holds it back during the SyncLock wait and after work completes, until config settlement. The old
selector then conflicts; a fresh selector opens at the settled location.

`project.update_source` (`bridge/src/app/projects/source_update.rs`, git in
`bridge/src/lifecycle/source_update.rs`) edits a source in place:
- A new base branch must be a branch the checkout has.
- A new folder is held to what `project.add_source` holds one to.
- A new remote is written to the source's checkout with
  `git remote set-url`/`add`/`remove`. Each existing workspace checkout that
  has its own repository (a Rift or plain copy) and still names the old
  `origin` follows it; a worktree shares the source's config anyway. The
  answer's `checkouts_updated` counts them. A checkout git will not rewrite
  is not rolled back or hidden: `checkouts_failed` names it
  (`workspace_id`, `path`, git's `reason`), still on the old remote, and the
  source's own change stands.

**Keeping a base in step with its remote** (#267). A Git source whose
`sync_base` is on (the default for new sources and, unset, for existing ones:
`SYNC_BASE_FOR_NEW_SOURCES` and `SYNC_BASE_FOR_EXISTING_SOURCES` in
`bridge/src/app/projects/mod.rs`) has its base branch fetched and
fast-forwarded, never merged, rebased, reset or forced
(`bridge/src/source_sync.rs`). The fetch takes the one branch the base
follows (`branch.<base>.remote` and `branch.<base>.merge`, else `origin` and
the base's own name; `source_sync/upstream.rs`) and nothing else, no tags and
no submodules, from the url git resolves (rewrites applied) once it passes
`usable_remote_url`. Every git a sync starts runs as nobody's command
(`source_sync/git.rs`): unattended (`run_git_unattended` in
`bridge/src/git_process.rs`: no prompt of any kind, stdin closed, the process
group killed at its deadline), with no hooks (`core.hooksPath=/dev/null`: the
user did not start this merge, so their `post-merge` or
`reference-transaction` is not run for it) and no automatic maintenance
(`gc.auto=0`, `maintenance.auto=false`: it could detach and outlive the kill).
Filters stay on, since a checkout without git-lfs's smudge would write pointer
files, and run unattended like the rest. Where the base is checked out in the
source's own clean checkout, `merge --ff-only --no-overwrite-ignore` moves it
with its files, refusing to overwrite an untracked or ignored file. Only the
fetch is bound by the short deadlines: once started, the checkout is let
finish, capped at 10 minutes (`source_sync/checkout.rs`), since git killed
part-way through leaves `index.lock` and half the incoming files behind and a
filter such as git-lfs's smudge can make an honest checkout slow; past the cap
git is killed and the lock it took is removed. The files it had already
written stay as untracked files, and every later sync is skipped naming them
until the user removes them. Where the base is checked out
nowhere, a compare-and-swap `update-ref` moves the ref alone. Neither happens
while an operation on the base is part-way through in any worktree, read from
each worktree's git directory (`source_sync/in_progress.rs`): a rebase whose
`head-name` or a bisect whose `BISECT_START` names the base (a rebase detaches
HEAD, so its branch otherwise reads as checked out nowhere), or a merge,
cherry-pick or revert in the worktree whose HEAD is the base. An operation on
another branch, such as a merge stopped in an agent's workspace, does not
hold the base back. Local commits,
uncommitted changes, an operation in progress, the branch checked out in
another worktree, and a remote without the branch are reported and left
alone. Three things sync (`bridge/src/app/projects/base_sync.rs`): a service,
30 s after startup and then every five minutes, with the app lock released;
every workspace cut, first, for each source with the setting on (10 s, the
sources side by side, and the fetch skipped when one landed in the last
minute), which goes ahead and puts `warnings` on its answer for any base it
could not bring up to date, so an agent's `create_workspace` or `assign_task`
hears them; and `project.sync_source` (Sync now). The cut's 10 s bound the
whole sync: a cut fetches and moves a base checked out nowhere, but never
starts the checkout's fast-forward (`sync_base_for_a_cut`). A base checked out
in the source's own checkout and behind after the fetch is handed to the
service, which the cut asks to sync that source at once, and the workspace
branch is cut from the fetched commit instead of the base (#271), with no
warning. That needs the fast-forward to be one git would make: the cut reads
first, without writing anything, whether the checkout has uncommitted changes
or a file of the user's (untracked or ignored) where the remote now has one
(`refuse_what_would_stop`). If it does, the cut is taken from the base as it
stood, with a warning naming why. A remote that said it wanted a person (git
said it needed a password, or ssh could not use a key without its passphrase)
is left off the timer until one of the other two syncs it. A fetch that only
timed out is retried on the next pass, then after 10, 20, 40 and at most 60
minutes while it keeps timing out; a cut that ran out of its 10 s leaves the
source's status as it was. A security key waiting for a touch is one of
these timeouts: OpenSSH shows its notice only on a terminal, so Build cannot
tell it apart, and the key blinks for each attempt, about once an hour once
the backoff is at its longest, plus up to 10 s at each workspace cut. One sync runs per checkout at a
time. Each row's `sync` is kept in the store's `meta` table
(`bridge/src/store/source_sync.rs`), and a sync that lands notes the project
list changed.

Build-managed Git mutations across all resolved scopes (including legacy
first-source verbs and adopted workspace aliases),
source settings edits and base sync share `source_sync::SyncLock`, keyed by
canonical common Git directory (#530). Linked worktrees share that lock;
independent workspace repositories have their own. They acquire it off the app mutex and
revalidate source membership/location after waiting. A settings edit locks
its old/new repositories and affected independent workspace repositories in
canonical order, deduplicating aliases, through config settlement. Reads and
unrelated RPCs continue while an operation waits. Shell Git and file edits
remain outside this lock.

Worker holds pin source locations without preventing Git or base sync. Admitted
source moves retain their counted worker-start hold across repository-lock waits;
settlement releases only that move's count on success or failure, while retaining
its Git locks through source-record settlement.

Cut preparation groups aliases by common Git directory and pins exact configured
base OIDs under that lock, including when automatic sync is disabled. It keeps
#271's fetched OID when safe; otherwise it uses the configured base's committed
state, including local commits, never another checked-out branch's HEAD. Cut
warnings disclose local commits and a stale remote separately. Materialization
uses the pinned OID after releasing the lock and retains existing worktree/Rift
copy rules. Adding a local Git directory to an existing workspace also pins its
base before materialization. A lock wait beyond the cut's ten-second deadline
refuses creation rather than resolving an unprotected mutable base ref; a fetch
failure still cuts the pinned local base with its existing warning. Contention
does not prove a fetch occurred: a requested fetch uses only the budget remaining
after the lock wait. Refused preparation removes only that create request's
unpublished root and preserves existing workspace files.

Retry preparation uses only unfinished directories in the saved workspace
manifest. Their saved source identity, path and base remain the inputs after a
project source moves, is removed or changes base; those changes alone do not
refuse retry. A matching current source supplies its sync policy, while a
detached saved input is pinned locally without automatic sync. Every Git
directory requires an exact prepared OID before materialization. Failure to
access or resolve a saved input preserves the published retry root and all
ready directories. Settling an old cut never requests sync for a moved or
rebased replacement source.

`project.set_remote` is the same edit on the first source, kept for older
clients. Every remote a client names, on any verb, passes
`usable_remote_url` (`bridge/src/remote_url.rs`): no leading `-`, no
whitespace or control characters, no `transport::` helper, no ssh user,
host or port starting with `-` or holding a `%` (git decodes it), and only
https/http/ssh/git/file urls, `user@host:path` or an absolute path. Git is
handed a `--` before it.

A workspace brings together one checkout per project source. Its manifest is
`.build-workspace.json`, and they are indexed by `WorkspaceRegistry`
(`bridge/src/workspace.rs`). Creation and deletion live in
`bridge/src/app/workspaces/` and `bridge/src/lifecycle/`. Work branches are named
`build/<slug>`. `bridge/src/watch.rs` runs one filesystem watcher per checkout,
shared by every entity on it. Those feed git and files changes into the
`ChangeBus` and tell `app/checkout_counts.rs` when a checkout's counts may have
moved.
Workspace Done and branch rows share an outcome computed from all runs on the workspace root, including runs hidden from the inbox.

#### Names that are not UTF-8

A changed file's path crosses the wire as readable text, with any bytes that are
not UTF-8 replaced by U+FFFD. The bridge keeps the native path beside it, so each
`git.status` row's content key, edit time and line counts are its own file's.
Reading a diff back has only the readable path. `git.diff`
(`bridge/src/gitgui/patches.rs`) resolves it to a native path when exactly one
file is meant. When several changed files display as it, or a changed file does
while another file really has that name, the entry carries `ambiguous: true` with
an empty patch and content key, and no `range`. The other files of the batch are
unaffected, and the flag is absent everywhere else. The status cap never splits
rows that display alike, so the status key moves when one of them goes.

The SPA (`spa/src/core/fileDiffs.js`) never asks for a path its status shows
twice. An ambiguous answer replaces the cached patch, so a cut or stale status
showing one row still says why there is no diff, and the path is asked for again
only once `status_key` moves. Stage and discard still take readable paths.

#### When counts are taken

When a board is in use, periodic refreshes ask for external checkout counts
every ten seconds (#164, #2191). Each project describes its checkouts in
sequence. Git status leaves the index untouched and uses one thread for index
work. Rift base sync uses one pack thread and skips automatic Git maintenance.
`CheckoutCounts` (`bridge/src/app/checkout_counts.rs`) serves the last answer
instead of walking the tree while all of these hold:
- The branch, HEAD, base, upstream and the project's own base tip are the ones
  it was counted between. They are read on every ask, so a moved base recounts
  every checkout compared with it, with or without an event.
- The checkout's watcher has seen nothing move since before the count began,
  has missed nothing, and still sits on the same directory.
- The answer is under five minutes old. The full count after that bounds
  anything the watcher was never told.

Failed and partial counts are never kept. An explicit refresh, or one whose
cached value was thrown away, always counts.

`app/watchers.rs` watches a checkout when a client subscribes to it or the open
board asks for its external counts or workspace summary. Run stats watch
checkouts active in the last five days: a commit, branch change, staged or edited
file, or an agent running there. Their inactive checkouts give up those watches
and are counted every five minutes or when one of their tips moves. A change
found by that check makes the checkout active again.

A watcher stops vouching for its counts when the event queue overflows, `notify`
reports an error, a new directory cannot be watched, an ignore file changes, or
its root or Git metadata is replaced. It is started again, at most once every ten
seconds per checkout, and the counts are taken in full meanwhile. They are also
taken in full where a watcher cannot start. Ignored directories are left
unwatched unless they hold a tracked file. Force-adding a file inside one, or
editing the global excludes, is caught only by the five-minute count.

**Workspace locks** (#398). `workspace.set_locked` takes `workspace_id` and
the Boolean `locked`, persists the change, returns a `WorkspaceRow`, and notes
the workspace list changed. Managed manifests retain the flag; older manifests
default to unlocked. Adopted checkouts keep their locks in the registry's
`.locks/<workspace id>` metadata, so Build does not write into their working
copies. The command refuses `busy` while deferred filesystem work or a reclaim
reservation could overwrite the record or has already admitted a removal.
The browser calls this RPC from the toolbar control beside the workspace name
(`spa/src/core/toolbar.js`, `spa/src/styles/workspace-lock.css`), drawing from
the cached workspace row. Agents can read the flag but have no MCP action to
change it.

The bridge checks the lock before workspace Delete, Done and explicit reclaim,
before deleting a project with a locked workspace, and before run cleanup that
would remove files inside one. These paths return the same nonretryable
`locked` refusal before stopping processes or changing files. The SPA disables
the corresponding deletion controls while their cached workspace is locked.
The reclaim service also records `locked` as a hold, preserving build output.

**Reclaim** (#135) is a service, not a verb. `AppState::spawn_workspace_reclaim`
(`bridge/src/app/workspaces/reclaim.rs`) sweeps every managed workspace two
minutes after startup, then every hour. It also sweeps five seconds after a
task that links a workspace moves to Done or closes. A sweep captures managed
workspace rows and their registered checkout identities, along with session
handles and active paths, under the app lock. It releases the lock before
sorting the workspaces, polling session status, reading task and review rows,
and measuring each workspace (`bridge/src/reclaim.rs`: `Subject::measure`).
The measure covers the newest activity (a conversation message, a commit,
a file change outside `.git`,
`.build` and build output), dirty and unpushed counts, and the linked tasks.
Every walk spends from one budget per workspace (2 million entries, two
minutes, and the daemon's stop flag, `bridge/src/reclaim/budget.rs`). Git is
read in a process of its own, `build-bridge measure-git`, one repository at a
time (`bridge/src/reclaim/git_probe.rs`): libgit2's status, history walk and
diff cannot be interrupted, so the service kills and reaps the reading when
the budget runs out or the daemon stops. A measurement that runs out anywhere
(a Git reading, the activity walk, the size walk, or a budget found spent at
the end) is held as `unmeasured`: not idle, not reclaimable. A
sweep then takes the lock again to write the verdict. `workspace.list` rows
carry it as `lifecycle`. A workspace is idle after 24 h, or the device's
`workspace_idle_secs` setting (#167); `BRIDGE_WORKSPACE_IDLE_SECS`, where set,
overrides the setting. Each sweep reads the policy afresh
(`AppState::reclaim_policy_now`), so a change in Settings applies at the next
sweep, which the change asks for at once. What holds it: locked, not ready, an agent working or a
terminal open anywhere inside it, uncommitted or unpushed work, a plain
directory, a linked task not Done, or tasks that could not be read.

The registry anchors reclamation to its configured managed storage directory.
Before measurement or cleanup, the workspace root and every manifest checkout
must match the registered root identity and remain inside that boundary,
without substituted symlinks. Reloads preserve the registered identity. Git readers
start from a pinned checkout directory. Pruning and trash removal use directory
descriptors, so replacing a pathname cannot redirect deletion into another
tree. Explicit reclaim carries the same boundary through its deferred removal.
An invalid boundary leaves the workspace unmeasured and preserves its files.

Each project agent gets one digest a day for its quiet workspaces (#958,
`bridge/src/app/workspaces/reclaim/digest.rs`). The first sweep at or after
09:00 device-local, or the time selected in Quiet workspaces settings, runs
the check. A bridge that was down runs it at the next sweep after that day's
time. The digest message and its day's receipt are saved in the same store
transaction. Failed publication leaves the day owed.

Before the digest, the bridge attempts to suspend every eligible quiet
workspace in that project, one at a time, through the manual suspend
operation with its app mutex released (#2213). It rechecks recent filesystem,
Git and conversation activity and refuses to suspend automatically when an
agent is working or a terminal is open. An open linked task and the user's
removal lock permit suspension. The lock remains in effect across suspension
and resume. A completed resume restarts the quiet period in the manifest.
`BRIDGE_WORKSPACE_AUTO_SUSPEND` and `BRIDGE_WORKSPACE_IDLE_DIGEST_AT` can
pin the machine's automatic switch and daily check time. Devices and managed
workspaces both default to allowing auto-suspend. The Workspace settings
switch and the project agent's `set_workspace_auto_suspend` tool set a
workspace's opt-out. Manual suspension remains available.

The suspension manifest records when automatic suspension was selected.
The digest reports each successful suspension once, with the measured freed
bytes, and lists failures with their blockers and workspaces that opted out.
An agent can resume a workspace by messaging or assigning its agent, or
explicitly resuming it. A task comment that already calls for an agent to
answer is durable before asynchronous resume begins. Passive notices wait
for resume. A failed resume leaves the comment and its notice queued.
Linked task timelines record `workspace_idle` on the first listing in a
quiet period and `workspace_pruned` after cleanup, without waking trackers.
Suspended workspaces are skipped by regular Git and size observations.

Dropping build output (tier 1) is off unless the device's `workspace_prune`
setting turns it on, or `BRIDGE_WORKSPACE_PRUNE` is set, which overrides it.
When it is on and nothing holds an idle workspace, the sweep reserves the
workspace and its physical checkout paths. Its claim carries a generation
that the Git probes and final checks can read without the app mutex. A late
settlement can only release the generation it acquired. While a workspace is reserved,
the delivery queue holds every turn for an agent inside it, and every bridge
write inside it answers `busy`: `term.create`, the `git.*` verbs that change a
tree or its refs, `fs.write`, `fs.mkdir`, attachments, `run.git_action`, Done,
removals, renames and directory changes. The sweep measures the Git state and
activity again and inspects the build output, with the lock released. A final
killable Git child reads one fresh index per repository and validates its
candidates together. The five-second final budget includes that child, taking
the lock again, cheap checks of holds, index and ignore-rule metadata, and
candidate paths, and each rename into the workspace's trash (`.build/reclaim`). Deadline checks inside the loops
stop further work, and any unfinished validation keeps the candidates and
marks the verdict `unmeasured`. The holds read under the lock include the
linked tasks of every workspace whose root or checkout shares a path with the
target's root, not only the contained aliases deletion retires. No check before
the rename can see an edit that lands just before it, so a last look after the
moves, with the lock released, reads Git again and walks activity as the
measurement does. If a tree is dirty or unpushed, or a file outside build
output and Build's own files changed after the measured activity, each moved
directory is renamed back without replacing anything made at its path since.
Moved directories carry a `held-` name in the trash, which emptying skips,
until the last look passes. One that cannot be put back keeps it and is
logged as staged for manual recovery; Build never deletes it. A copy also
stays held when the bridge stops between the move and the last look. Every
sweep counts the held entries and their allocated bytes onto the lifecycle
record as `held_trash` (absent when nothing is held), whether or not
pruning is on, and logs changes so an operator can recover or delete the copies
by hand. Once the top-level listing finishes, an incomplete size walk reports
the new `entries` and the measured `bytes` with `bytes_partial: true`. If the
listing cannot finish, the sweep keeps the previous report without logging a
change. Writes into
build output are not activity, before or during the prune. The last look
also reads the holds, including every sharing workspace's linked tasks, and
the conversation again under the lock with the reservation still held; a
link, a reopened task or a message since the move puts the output back the
same way. The reservation lasts until the last look has decided, and is
released under the lock that read the holds when the output stays moved.
Configuration includes whose input files cannot be identified by libgit2's
configuration API keep their build output. Build output is an ignored,
untracked `node_modules`, `target`, `.venv` or `dist` inside one of the
workspace's checkouts, reached without a symlink and holding no repository of
its own (`bridge/src/reclaim/artifacts.rs`). The trash is emptied with the
lock released.

Reclaim reservations cover physical checkout aliases, including aliases in
other projects. Reclaim and prune give any sync already running on one of the
workspace's Git sources time to finish. The sync service retains a request
when a live reclaim or prune already holds that source.

The sweep's sections take scope grants, not exclusive Device (#131,
`app/workspaces/reclaim/scopes.rs`). Capture reads under shared Device. Each
prune section claims what explicit reclaim's probe claims: every workspace
overlapping the pruned one, exclusively. Settlement shares each measured
workspace and takes each task a prune is noted on. Digest publication takes
the project agent's roster and conversation owners, shares each quiet
workspace it lists and takes each task it notes first. Each section plans its
claims under shared Device, then reserves them and replans until the grant
matches, three times at most (`LoggedAppLock::lock_planned`). An unsettled
registry, an unresolved owner, or a project agent that would have to be made
or bound falls back to exclusive Device, where the digest provisions the
agent as before. So does a section that would reconcile device-wide state:
settlement dropping the lifecycle record of a removed workspace, or a due
digest forgetting the sent day of a removed project. A digest whose agent
changed after planning waits a sweep. Both sections publish the workspace list
without marking the device registry: it holds no lifecycle row, and its
reconcile needs exclusive Device.

The bridge never removes a workspace on its own. `workspace.reclaim` (the
Project Builder's `reclaim_workspace`, `app/workspaces/reclaim/explicit.rs`)
refuses at once on the holds the app state knows, then reserves the workspace
and measures Git off the app lock using the sweep's bounded, killable reader.
The first settlement rechecks the workspace revision, storage boundary and
live holds, then defers a five-second final Git probe with the reservation
still in force. This probe catches a commit made after the first reading.
Final settlement rechecks topology and current holds, including task links,
before releasing the reservation and handing removal to the drain.
Both probes must end before the reservation's 15-minute backstop, and an
over-budget probe holds the workspace as `unmeasured`. Reclaim logs
`workspace_reclaimed` on each linked task without waking its trackers and
removes the workspace through the same path as `workspace.delete`. That path
stops every agent and terminal anywhere under the workspace root first. Once
the checkouts are gone, the drain deletes the local branch each one carried
(#167), through Done's `BranchDeletion`
(`app/workspaces/branch_delete/`): measured off the lock, deleted only at the
commit the checks passed, never a default branch, never a branch checked out
anywhere, never one with commits no remote has or whose remote cannot say which
branch is its default. A branch that has to stay never holds the reclaim up.
The answer names each repository's outcome (`deleted`, `kept`,
`restore_failed`, with the reason), and each task linking the workspace or
the branch records the same entry as `branch_deleted` or `branch_kept`, under
whoever reclaimed and without waking its trackers. The verdicts persist in the store's `meta`
table (`bridge/src/store/workspace_lifecycle.rs`).

`workspace.delete` and `workspace.finish` admit under the claims reclaim's
probe takes: the workspace and every alias overlapping its root, exclusively
(#10, `app/workspaces/scoped.rs`). A merged Done completes the open tasks
linking the workspace, so it widens once to its project exclusively; that wait
releases the app mutex, so after relocking it refuses a request whose
authorization has ended. Under the
guard the claims are resolved again; a grant that no longer matches them is
refused as busy. An unsettled registry, an unknown workspace or an MCP caller
falls back to exclusive Device. The settlement keeps the narrow grant as
described for removals above, and leaves the device lifecycle for a Device
settle.

For private suspensions, one transaction-owned source ref per checkout
pins a deterministic commit containing the saved commit tips as parents
(#2214). Non-commit tips such as annotated tags have direct pins. Older
journals still recognize their per-object refs. The reserved transaction
refs copied into a private clone do not count as local work and are removed
from new Rift checkouts and from restored private checkouts. The completed
freed-space qualifier follows the deletion measurements. An uncertain
preview or a retained file does not qualify the completed freed-byte total.

Before explicit reclaim deletes the workspace, it moves the checkout tree
aside, rechecks Git and the checkout identity, and then deletes immediately.
A save at the original path is outside that tree. Reclaim cannot preserve
writes made through files opened before reclaim.

**Suspension** (#2196). Project settings → Workspaces and Workspace settings
offer Suspend and Resume for managed workspaces on bridges that advertise
both methods. The rail keeps the workspace and its conversation visible.
`workspace.suspend` with `preview: true` answers the space it expects to
free, the space it will keep and all known blockers. Confirming runs the
checks again. The existing size and discard walks exclude shared extents
where Linux FIEMAP can identify them, and fall back to allocated blocks with
an upper-limit label when sharing is unknown. Space walks count an inode once
if every hard link is inside the workspace. Suspension counts it as retained
if any link is kept. The discard walk counts it once when it removes the last
link. A preview can undercount data reflinked only inside the discard tree,
since FIEMAP marks those extents as shared until one copy remains.
Background workspace sizes use the same counter.
Held-trash figures still describe the allocation being held. A completed
suspend reports the sum of retained and freed space as its before size.
The Project Builder uses `suspend_workspace` for work it may return to,
`reclaim_workspace` for finished work, and `resume_workspace` to reopen the
existing checkout. `list_workspaces`, `workspace.list` and device sync carry
the same suspended status and space figures. The restore journal stays in the
local workspace manifest.

The workspace manifest retains its original identity, paths, settings and
conversation ownership. A suspension journal records each checkout, its source
repository identity, named branch, commit, retained paths and the phase of the
operation. The bridge reads that journal at startup before run recovery. It
reuses the workspace and Git source reservations and stops idle agents and
terminals after preflight. Source directories added after workspace creation
carry explicit provenance. Shared and unrecoverable additions stay in place.
Legacy directory IDs matching their recorded addition mounts also identify
additions. Other legacy records receive the inherited-directory checks.

Suspension requires a verifiably clean, named checkout. It reports dirty
files, private stashes, ongoing Git operations and unsafe paths with actions
to fix them. Linked worktrees retain their source administration and shared
stash and receive a suspension lock. For private clones, the source's
reachable commits determine which
named branches need saving. A guarded branch update verifies the old tip,
refuses occupied branches and records ownership of the change in the reflog.
A diverged source copy can move only when another source branch, tag or
remote-tracking ref reaches its old tip. Build excludes review receiving
branches and holds the qualifying ref through the update. Build branch
deletion checks the source guard before and after removal.
The saved clone metadata includes origin, branches, index, reflogs and local
Git config. The journal pins the linked checkout's expected commit and the
private clone's local refs, local reflogs, and recoverable `ORIG_HEAD` under
transaction-owned source refs. Pin fetches keep incoming objects packed
so loose objects hard-linked to the staged clone keep their timestamps.
Those refs survive ordinary branch deletion
and Git garbage collection. Build releases them after rollback or completed
resume. Remote-tracking refs and their reflogs are caches. After committing a
private restore, Build rebuilds these refs from the source's local copies and
clears `FETCH_HEAD`. The original upstream configuration survives, and the
workspace's next fetch fills any missing or newer tracking refs.
A Rift checkout also keeps the registration needed to reattach its original
marker after Rift garbage collection.

Checkout trees are staged by no-replace rename after workspace processes stop.
Build rechecks the staged status, branch and HEAD for each checkout. It also
compares all named refs and checks for stashes before moving private Git
metadata. Paths that Git cannot recreate move into private storage under the
same workspace root. Build discards an output directory, including Python
`__pycache__`, when Git and libgit2 agree on the root and its files. Empty
descendant directories can be absent from Git's listing, but libgit2 must
still report them ignored. Nested repositories, files on other mounts, and
unknown Git objects are held or refused. Freed bytes describe allocated files removed
from the staged tree. The filesystem can share blocks across reflink copies.
No suspension operation makes a second copy of an ignored file.

Resume verifies the source and exact branch tip, checks checkout occupancy and
available space, and recreates checkouts in private staging before publishing
the original paths and checkout folder permissions. A collision leaves the
existing path and saved local files intact. Startup rolls back an interrupted
suspend or resume and finishes
committed cleanup. A rollback that needs an operator keeps the journal and
blocks workspace writers until the recorded paths or refs are restored.

A suspended workspace does not hold up reviews of other workspaces on its
source. Opening, pushing, merging and reopening check the review's own
workspace with `refuse_writers_while_reserved`, which refuses a suspended one.
Opening and merging then check every checkout of the source in the project with
`refuse_while_source_checkouts_change`. It refuses while a checkout is being
created, removed, reclaimed, suspended or resumed, and while an interrupted
suspend or resume is unrecovered, because its refs can still move. Merges call
`refuse_protected_merge`, so they never move a branch a suspended workspace
needs, including one that a private clone saved in the source.

Suspended paths are excluded from reclaim, size measurements and the Git
watcher subjects. Durable task notices, alerts and digests stay on their
existing conversations. Explicit direct posts and assignment delivery request
resume before handing a turn to the existing recipient. The regular delivery
queue releases earlier notices in that conversation after resume. Managed
manifests use a locked recovery state that older bridges can read. The new
bridge projects the suspension-specific status and space fields to clients.
The journal itself stays on the machine. It names every branch of a private
clone, so device sync leaves it out of the workspace row, which is limited to
64 KiB; a refused row would stop the whole registry from syncing.

**Sizes** (#273). A sweep sizes only a quiet workspace, so the Workspaces
section of Project settings asks for the rest: opening it calls `workspace.measure_sizes`, which queues a
walk per workspace and answers at once (`bridge/src/reclaim/sizes.rs`). A
workspace already queued or being walked is not queued again, and a size
measured within five minutes (`SIZE_REUSE_WINDOW`) is reused. The walker is
a thread of its own (`bridge-sizes`, `app/workspaces/sizes.rs`), niced like
an agent on Linux, that takes one workspace at a time: it reads the boundary
under the app lock, walks it with the lock released through the reclaim
service's own `size_within` and budget, then writes `size_bytes` and
`size_measured_at_ms` onto the lifecycle record (creating one with no
verdict if no sweep has run) and notes the workspace list changed. A walk
out of budget writes nothing, and the last size stands. After an automatic
size walk uses up its budget, the sweep waits an hour before trying it again.
Each repeated exhaustion in the same quiet period doubles the wait up to a
day. The sweep still checks Git, activity and holds, and keeps the workspace
`unmeasured` while a needed size walk is deferred. The Workspaces section can
request a size during that wait. The delay is kept in memory and a successful
size walk clears it. A sweep keeps whichever size was measured later
(`LifecycleRecord::keep_newer_size`).
In the SPA the section asks each time it opens
(`spa/src/views/projectWorkspaces.js`), through `spa/src/core/workspaceSizes.js` (at
once on a greeted machine that names the verb, else at its next greeting), and
paints from the cache: the greeting writes whether the machine measures
(`spa/src/core/workspaceSizeSupport.js`), and a row with no size yet shows a
dim dash there rather than a spinner.

### Stalled tasks (#1460)

`app/tracker/stall_service.rs` sweeps open tasks every minute without a
connected client. Agent turn activity and threshold changes can request an
earlier sweep. The service reads the open task graph and relevant activity
from SQLite outside the app lock. It reduces activity from descendants,
checks the exact assigned agents and their pending or background work, then
revalidates the task facts and their row versions before committing marker
changes. In progress and In review default to two hours and one day respectively. The project can
change either threshold in Lifecycle settings.

Build's quiet timeline entries accompany marker transitions. Task activity
clears existing markers on the affected task and its open ancestors within
the task write. A work turn on an assigned worker also clears the marker.
The coordinator's activity on a task comes from its timeline and its open
descendants. User-held tasks stay outside the stall sweep. When every open
child is held by the user or is itself waiting only on user-held work, the
parent stays outside the sweep too. An independent open branch remains eligible.
Task rows and page headers read the marker from their existing
caches. It has no effect on the task column or unread state.

Each project's coordinator gets one notice per sweep with the deepest
newly stalled tasks, and a daily digest at the quiet-workspace digest time
while tasks remain stalled. The headline names the first task and counts
the tasks actually listed in that report. The delivery receipt and
coordinator message land in one transaction. A notice wakes the coordinator
even if it holds the stalled task. The resume roster records whether an
interrupted turn was maintenance. A restart notice for an idle agent or an
interrupted maintenance turn preserves the work clock, including any
automatic compaction that prepares the notice. A resumed ordinary work turn
or delivery of ordinary unread work counts as activity.

### Task status and comments

The tracker's `status` is authoritative. Done records completion and Closed
records discard. Both are terminal. The legacy `state` reads as `closed` only
for Closed. Each outcome carries its corresponding terminal timestamp.
Ordinary tasks reopen with an explicit move to an active column, subject to
the waiting-on rules. `tasks.close` and MCP `close_task` select Closed.
`tasks.reopen` returns an ordinary Closed task to Backlog. PR outcomes follow
the review record. Merged maps to Done, and Closed or Rejected maps to Closed.
An eligible unmerged PR reopens through the versioned review operation.

The startup repair in `store/tracker/terminal_migration.rs` maps old ordinary
Done-plus-Closed rows to Done and other legacy closures to Closed. Review
metadata takes precedence for a task's own PR. A bounded checkpoint lets the
repair resume, refresh persisted task summaries and reconcile existing waiting
assignments without replaying timeline entries or dependency notices.
Done and Closed both release ordinary waits.
The dependency record says `resolved_by: "done"` for completion and
`resolved_by: "close"` for discard. Reopening recomputes retained edges.

New comments and replies through device RPC or MCP check the task's stored
status after exact receipt replay. Terminal tasks return `task_terminal`
through the device RPC and an actionable message through both paths, for
example “Task #45 is Closed. Change its status to an active status before
commenting.” The writer checks status again before importing attachments or
recording a comment, including deferred review and secret-bearing comments.
Terminal refusal leaves the timeline, watch, notification and delivery state
untouched. The task page and Inbox chat refresh the cached task on refusal
and keep the draft. Both stop new replies, attachment uploads and retries for
finished tasks, while allowing the user to check unresolved sends.

`tasks.columns` advertises Closed. The SPA uses this to select canonical
`tasks.update` writes and terminal list queries. On older bridges it uses the
legacy close and reopen verbs and classifies broad list pages locally for
Open, Done and Closed. It uses the task's own versioned PR summary to classify
review outcomes in both full and compact reads. A current bridge's transient attention
flag includes review notices and applies the reopening cutoff before the SPA
decides what belongs in Needs you.

### Comment read receipts

Wire 3.79.0 (`tasks.commentReads`, #713) adds optional `readers` to
device comment projections. Each row holds `agent_id`, the saved display
`name` and a nullable RFC 3339 `read_at`. A new user or agent comment
captures its task trackers except the author in the comment transaction.
`tracker_comment_audiences` distinguishes an empty audience from an old
comment with no record. The additive migration leaves historical and
rollback-era comments alone. Reading can add a later agent once. Leaving
the task or changing a name does not rewrite the snapshot. An unnamed Project
Builder uses its default name at posting or, for a late reader, at first read.
Device comment replies include the audience. Agent write
replies and replays omit it.

The bridge counts the first successful handoff of the whole body. The MCP
socket observes the final result after authorization and pagination. The
adapter confirms after flushing its answer, dropping evidence on a failed
write or oversized replacement. Older adapters provide only socket delivery.
A task read, assignment or retry contributes its returned timeline. A single
comment read contributes that comment. A reply quote or alert in an agent
result can contribute its source only if the full text matches. Build marks
the quoted passage in task replies and alert notices for delivery and for
bounded conversation search. Native and legacy transports count sent or
seen messages. A review verdict carries the reason across its message parts.
The anchor list, bare notices, pending messages and device reads contribute
nothing.

A per-store worker receives these batches without acquiring the application
lock. Its last owner drains the queue and joins the worker before the
store can be reopened. It compares excerpts to stored text, verifies verdict operations and
upserts first reads in `tracker_comment_readers` with one statement per
task and agent. Only changed IDs produce a `comment_reads` patch on the
project subscription, grouped with the reader and task ID. Normal task
activity, notification, delivery, ordering and unread cursors are untouched.
The pending buffer falls back to task invalidation above 1,024 IDs.

Task chat and the task page request that kind only when advertised. They
merge the patch into cached timeline and anchor pages. Overlapping pages
preserve known first reads. Receipts leave the task revision unchanged,
so a new session or a truncated task invalidation takes a fresh snapshot
of affected open task scopes. A follower forwards the affected IDs to the
lock holder. Ordinary hints continue from the cursor.

Both views reserve room beside the time and
show a named breakdown on hover, focus or tap. A cached capability
downgrade hides receipts. Old rows without an audience stay unlabelled.

### Task reviews

Reviews have one creation flow: Request review in a managed workspace publishes
an ordinary review task in `pull_request` mode. Its immutable revisions retain
committed Git heads and comparison bases; working files are counted and excluded.
Reviewers read Changes and Files, leave anchored feedback and decide a verdict;
the author publishes another revision or takes approved work forward. Approval
never merges automatically. Legacy `snapshot` reviews retain their saved history
and are read-only, with an explicit close-out action rather than conversion.

Wire 3.31.0 announces `tasks.review.snapshotRetired`. Compact task summaries carry
optional `legacy_review: true`, so the SPA paints Legacy review chips from the
summary even before review metadata is cached. PR summaries keep `review_summary`.
Workspace get/list and feed rows also carry optional `legacy_review: true`,
derived from retained review ownership even when its task has no workspace link.
A cold branch view uses that fact to hide old merge/abandon controls without
waiting for a task or review record. The flag also identifies the snapshot
retirement behavior described below.

Task prerequisite storage (#560) lives in `store/waiting_on/`, separate from
parent links. Schema 16 adds the normalized directed graph, readiness state,
durable reconciliation cursors, transition receipts and task invalidations.
Edges are same-project, bounded at 20, and checked for cycles under the store's
IMMEDIATE write transaction, including edges already resolved by Done or close.
Forward summaries are batched; reverse reads seek by immutable task number
with a project/blocker/store-bound cursor.

The tracker owns a private SQLite row version for each task. Whole-row edits
prepared outside the writer transaction carry the version read with the task.
The writer refuses a stale snapshot before committing task, review, assignment
or timeline changes. A caller can reload and reapply the edit. Review verdicts
also retain their separate snapshot and review-version checks. Updates from
dependency reconciliation and stall markers advance the same task row version.
The column defaults to zero and its trigger also versions updates from the
previous binary's SQL. Task JSON and sync revisions keep their existing
public shapes. Workspace bookkeeping appends its timeline event by ID in a
transaction without rewriting the task row.

Assignment settlement checks the current generation and the matching accepted
receipt in the same transaction as the task write. A later blocker preserves
the task's column while the accepted receipt settles. Before recording a
failure, the writer checks whether the assessed prerequisite closures changed.
If they did and no post was accepted, the next delivery pass prepares an
updated brief for the same operation.

The common tracker writer journals status, state and title changes, so ordinary
updates, review lifecycle writes and workspace finish all reach the same
reconciliation rule. `app/tracker/waiting_on.rs` drains bounded pages at startup
and after committed writes, off tokio workers. It releases the app mutex for
the reconciliation and invalidation batches and publishes their affected task
summaries through the existing change bus. An intervening edge edit records
its own invalidation in SQLite. Readiness events preserve Done/close
provenance and have durable outbox receipts. This storage slice grants no
assignment delivery authority; durable assignments are the following #561
slice. #562 verifies the graph, dispatch and read contract and announces
`tasks.waitingOn` in the still-unreleased wire 3.21.0.

Saved review reads use `tasks.review.diff` (MCP `read_review`) with a snapshot
and directory identity. The UI calls snapshots revisions. In addition to
`changes`, `tree` and `blob`, wire 3.28.0 adds independently negotiated
`tasks.review.commits`, `tasks.review.commit` and `tasks.review.since`.
`commits` lists `base..head` in topological order, newest first, with author,
time, parent OIDs and first-parent change counts. Subject and author name are
display fields capped at 512 UTF-8 bytes each, matching `git.log`. Pages default
to 100 commits and cap at 200; `commits_truncated` and an opaque `next_cursor` expose the
remaining rows. The cursor binds the saved directory, base and head.

`commit` requires a full OID in that revision's `base..head` and compares it
with its first parent (or the empty tree for a root). `since` names an earlier
`from_snapshot_id` in the same review and compares that directory's saved head
with the selected revision's head and reports `since_baseline: "previous_head"`.
Rewritten history sets `rewritten: true`. If the prior head is unreadable, its
unavailable tree cannot be reconstructed: the read falls back to the current
revision's recorded `base..head` diff, sets `rewritten: true` and reports
`since_baseline: "base"` so the comparison remains explicit. An unavailable
capture with no recorded head takes that same fallback. Only an explicitly
unborn Git capture (`no_commits`) uses an empty previous tree, retaining
`since_baseline: "previous_head"` without claiming rewritten history.
Both reuse the `changes` response: counts, up to 1,000 file rows with
`files_truncated`, a `diff_key`, optional patch and byte-range paging. `paths`
filters before rendering and paging. Reads open the recorded common Git
directory, which is the retained receiver for PR reviews, so deleting the
original workspace does not remove review history.

`git.showPaths` independently advertises the same optional `paths` filter on
workspace `git.show`. Filtering precedes rename detection, so selecting only a
renamed file's new path can show it as an added file.
`tasks.review.anchorCommit` advertises an optional
`commit` OID on comment anchors; it must belong to the anchored snapshot and
directory's `base..head`. Older anchors without the field retain their range
meaning. Invalid commit selections return structured review errors. Anchor
writes resolve the saved directory under the app lock, validate the commit
range off-lock, then recheck metadata and write against the current task. An
opinion retains the review version captured before validation, so a newly
published revision still refuses the stale opinion.

The SPA gives every task with a `review_summary`, `legacy_review` marker or a
cached `task-review` record a review template, including legacy snapshot reviews.
The task route imports `trackerTaskPage.js`, `taskReviewPage.js` and the review
styles through static imports. The title and number stay in the task header.
`taskReviewLayout.js` adds the state, author, copyable branch names and a sticky
row of counted tabs. Its measured height sets the offset for sticky comment
headers. The review sidebar shows the reviewer, verdict, parent task, revision
and workspace. The header shows Review actions once the review is cached.
Below 800px of available width the menu becomes Details and includes the
sidebar content. If the first read fails, `coldReviewRead.js` retries a bounded
number of times. Newly cached device capabilities restart that read, replacing
any retry already running.

Conversation opens first unless the URL selects another view. The task body
forms the opening post. The task timeline keeps its own comment cards, replies,
attachments, asks, unread tracking and composer. `taskReviewConversation.js`
reads saved commit lists and loads excerpts near visible line comments from
the shared patch cache. `taskReviewTimeline.js` interleaves revision publications,
distinct commits, opinions and the merge with the task history. A missing
excerpt leaves the link to the original file and line usable.

`taskReviewDecision.js` places the current verdict and merge controls after the
timeline. The Review changes dialog in Files changed hosts the same verdict
controls and feedback controller, including the saved summary and pending
comments. A pending comment can be edited, removed or reopened at its line.
Clicking a line opens an inline composer, and existing threads offer Reply.
The dialog returns the controls to Conversation when it closes.
Archiving the project closes the review dialog and reviewer picker and
cancels open review confirmations. The three reading tabs remain available.

`router.js` and `taskReviewSelection.js` address the reading place as
`#/device/<d>/project/<p>/tasks/<id>/review/r<N>/<all|since|commit/<sha>>/<directory>/<path>?side=new&line=42`.
The optional `view=files|comments|commits` query retains the selected view. Selection
lives in the URL; in-page selections replace the current URL through
`markRoute` while keeping the mounted task and its reading place. An embedded
workspace task uses its ordinary navigator to leave for the dedicated review
URL rather than relabeling the workspace still on screen. Viewed marks and
action drafts retain their separate local UI records. Revision switches preserve
path and line, and a commit switch
preserves the path while that commit's file list includes it. A selected
revision stays pinned when a newer one arrives. Timeline anchor chips and
`/c/<commentId>` links select the anchor's revision, optional commit and line.
Unavailable commits fall back to All changes; unavailable revisions leave the
comment accessible in the timeline with an explanation.

Commits pages through the selected directory's saved commits with author,
relative time and change counts. Files changed offers a revision picker and
a comparison selector with All changes, Since my last review when an earlier
opinion supplies a retained baseline, and Browse files. Cached capabilities
gate the available comparisons. `taskReviewChanges.js` shares the diff renderer
and body cache across whole-range, commit and since comparisons, preserving
viewed marks, `.env` masking and the 1,000-file listing notice. Unviewed files
with up to 500 changed lines open by default. `taskReviewDiffViewport.js`
requests their patches within 480px of the viewport. An explicit file or line
target can open a collapsed diff. `taskReviewFiles.js` reads the saved
head, with non-Git directories still explicitly live. `taskReviewInline.js`
renders cached anchored comments and replies under their matching lines;
comparison commit identity keeps range and per-commit threads distinct. Since
comparisons show range anchors on the current head; old-side range anchors
appear only when the bridge falls back to that revision's base.

When the first review arrives while someone is reading ordinary task history,
the task page migrates its mounted timeline into the review template,
retaining its rows, text and loaded attachments. It keeps Conversation
visible at the existing reading width until the reader explicitly selects a
review view, revision or commit. That temporary width is bounded by the
viewport. A cold review opens at the responsive page width.

The comment bar mounts once beside the task page frame and stays aligned to
the reading column as the page switches layouts. It shares the chat composer
surface and controls (see [The message composer](#the-message-composer)). The
bar measures its height for the
scroller's bottom padding and uses `visualViewport` to lift above the phone
keyboard. The padding also accounts for any part of the pane that the keyboard
covers. The jump pill floats above the ordinary task bar. Reviews place
the jump button beside the composer and keep verdicts in the scrolling page.

**Review comment batches (#970).** A batch is the reviewer's anchored task
comments on one saved revision, posted since their previous verdict on that
revision, ending with a verdict comment. Plain Comment submissions post notes
without ending the batch. Request changes and Approve first submit pending
notes, then one `tasks.comment` with `opinion: {snapshot_id, verdict}`. Its body
contains the optional summary followed by deduplicated links to the batch's
anchors, including earlier plain Comment submissions. Links use #961's
`[[#<task>:r<N>:all:<directory>:<path>#L<line>]]` form; commit anchors use
`commit/<sha>` in place of `all`, and old-side anchors use `#old-L<line>`.
Verdict confirmation explains the author’s next step: approval hands the work
forward (merge, deploy, …), while rejection asks the author to stop and requires
a nonempty reason. Neither action merges automatically.

`taskReviewBatch.js` stores drafts and a prepared submission in the durable
local UI store, keyed by device, project, task and `snapshot_id`. Revision
changes never retarget them. A newly published revision leaves the reading
selection pinned, labels older drafts and disables older-revision verdicts.
Since comparisons accept comments on the current-head side. Under the
`since_baseline=base` fallback both sides are commentable; otherwise a plain
sentence links previous-head readers to the prior revision at the same path.
The anchor wire shape has no since-baseline identity.

`writeOperations.enqueueBatch` is an opt-in outbox path: it atomically persists
all comment intents with stable operation UUIDs and predecessor dependencies
before transport, including while offline. It adopts the first authoritative
journal before an unsent intent's first transport attempt. Each successor is
sent only after its predecessor is durably acknowledged; bridge dependencies
also fence execution. Existing `submit` callers retain their behavior. Reload
and lost acknowledgements reconcile these same IDs through status, so an
already accepted comment is never posted as a new operation. Drafts remain in
the tray until terminal success, preserving recovery after an accepted write
later fails. A failed predecessor holds unsent descendants; Edit pending
comments cancels only never-attempted descendants and restores failed/unsent
notes for correction, retaining successful-prefix and uncertain-outcome evidence.
An outbox storage failure keeps the prepared batch and offers Retry saved review
with the same operation IDs; it never discards an ambiguously persisted intent.

The outbox takes a method only when the bridge lists it in
`ack_confirm_methods`, and no bridge lists `tasks.comment`, so reviews go as
ordinary comments (#1949). `taskReviewDelivery.js` picks the route: the outbox
when it accepts the method or its rows were already attempted, otherwise
`taskReviewSend.js`. A review the outbox refused or declined moves to the
ordinary route on retry, after its unsent rows are cancelled. A review submitted
before the device connected moves without being asked again. The bridge keeps no
operation ID for these comments, so the sender reads the task first, records
each attempt on the saved submission before sending it, and sends one comment at
a time under a Web Lock shared by every tab. A refusal other than `internal`
means the comment was not stored. After any other failure it reads the task and
looks for the comment among entries that were not there before. If it finds
none, the outcome is shown as unknown; Retry looks again and sends only once
`ANSWER_TIMEOUT_MS` has passed since the attempt. A retry continues after the
last accepted comment, and drafts stay until every comment is accepted. Voice
verdicts (`submitVoiceReviewBatch`) use the same delivery. Voice says a verdict
was sent only when its own send finished: it reports unknown when the browser
could not record an accepted comment or another tab took the review over, and
`review_part_sent` when only some comments went out. Tests build the
greeting from `fixtures/api/v1/session.hello.json`, never by hand.

PR-style opening is a service in `bridge/src/reviews/opening.rs`, exposed by
wire 3.15.0's typed RPC and MCP adapters (#405). `api/v1/reviews.rs` owns the
strict wire selections; `app/tracker/reviews/` resolves project, workspace,
source and caller identities under the app mutex and drains Git work off it.
Clients name stable IDs and branches, never repository paths or actors. The
bridge attributes RPC calls to the user and MCP calls to the authenticated
agent in that project.

**Verdict loop (#972).** PR metadata records an optional `author` agent ID at
opening. MCP openings use the caller; user openings use the workspace's bound
agent at that moment. Publication tracks the author atomically. Legacy reviews
have no recorded author and resolve the workspace agent when delivering.

Only the assigned reviewer and the user decide status. Each one's latest
verdict on the latest revision counts; other agents' opinions remain advisory.
Request changes takes precedence over approval. A deciding `reject` requires a
nonempty reason and ends the review as Rejected, with its task Done, retaining
the workspace and saved history. Rejected reviews can reopen under the same
conditions as Closed reviews. Agent `merge_review` requires Approved; the user's
RPC merge keeps its existing authority. Approval hands the next action to the
author and never merges automatically. Reassignment recomputes deciding status;
when that changes status, the new assignee’s existing current-revision verdict
is journaled with its original batch, deduplicated by verdict comment identity.

A deciding verdict journals an immutable batch in the same transaction as its
comment. The batch includes that reviewer's anchored comments on the revision
since their prior verdict, ending with the verdict comment. The bridge service
delivers task/revision/verdict identity, comment IDs and anchors, and the verdict
instruction without requiring a connected client. Pending work survives restart,
a stopped author and usage limits. A deleted author falls back to the workspace's
current agent; no recipient produces a task comment mentioning the user.
The latest 100 delivery summaries (state, comment IDs and anchors, without
repeated comment bodies) are exposed on the review, with failures offering an explicit
`tasks.review.retryDelivery` / `retry_review_delivery` action. Normal failed retries reuse their
operation. A superseded failed verdict gets a new context-only attempt naming
current status and revision, while preserving its original comment and batch.
First acceptance uses immutable journal order; polling accepted pending receipts
rotates without rewriting unchanged rows. Review-service
mentions use the typed comment `review_notice` marker (`revision_ready`, `verdict_undelivered` or
`revision_undelivered`). Only marked Build mentions raise review-service attention,
including on a finished review; ordinary Build mentions remain ignored. A new revision
returns a user reviewer to Needs you or dispatches an agent reviewer with the
revision number and the previous revision to read with `since`. If several
revisions publish before dispatch, only the latest active revision wakes the
agent reviewer; superseded pending revision handoffs are settled. The surviving
handoff keeps that recipient's last delivered revision as its `since` baseline.
Only an accepted message operation counts; a waiting or cancelled assignment
intent does not advance it. Publishing while blocked retains the existing task
column until its prerequisites release the reviewer.
Without a known prior delivery it requests the full current revision. Transient revision-dispatch failures allow seven attempts, with delays of
30/60/120/240/480/600 seconds and no writes on skipped polls.
Permanent or exhausted failures settle as Failed and post one reserved-identity
`revision_undelivered` Build mention for the user. Failure notices drain
independently: a failed write cannot hold later notices, and removed projects
retire their notices. Comments show plain error text; the journal keeps the
classification prefix.

**SPA verdict loop (#973).** Cached `tasks.review.reject`, `tasks.review.author`
and `tasks.review.verdictDelivery` flags independently gate the new surfaces.
Rejected and Legacy review chips share the search, task and Inbox renderers.
Legacy chips use the compact `legacy_review` marker, with cached review metadata
as a fallback for older bridges; ordinary tasks are never probed with review-get
to discover their identity. The PR header names the author. The sidebar
uses the task assignee picker for the deciding reviewer. The user can always
decide as well. The header shows the last journaled verdict’s delivery state.
Failed delivery offers the independently negotiated `tasks.review.retryDelivery`
operation with only that verdict’s comment identity. Cache publication updates
the state; rendering does not wait for transport or infer it from connectivity.

Non-deciding agent opinions are marked Advisory in the timeline and inline
threads. Timeline revision dividers follow chronological events, including late
replies to an earlier revision. Marked Build delivery failures have plain labels.
A newer revision leaves the reading place and drafts pinned; View what changed
selects the latest revision and Since my last review from the user’s latest retained
verdict, falling back to All changes without a baseline or since capability.
The banner adds a commit count when a matching cached observation supplies it.
Manual merge sits in the decision box. Lifecycle and reclaim actions live in
Review actions (Details on narrow screens).

**Workspace creation (#971).** The Changes header, workspace menu and toolbar
all offer Request review and open the same form. It retains title, description,
per-directory bases and exclusions, with Reviewer defaulting to You and allowing
an existing agent anywhere in the project. For task is optional and preselects
an eligible task linked to the workspace. Its independent
`tasks.review.forTask` capability gates that field. Bridges without
`tasks.review.pullRequests` show “Update the bridge to request reviews”.
Published reviews offer View review. Task-side snapshot creation/update and the
workspace snapshot dialog are removed. Legacy reviews retain read-only saved
diffs and files. The review menu offers Close legacy review.

`tasks.review.open` and MCP `open_review` accept optional `for_task_id`, naming
a same-project, open work task, including one with a legacy snapshot review.
The opening journal retains it; publication rechecks the target and sets the new
review task's `parent_task_id` in the same transaction as its first revision.
If that task has an open legacy review, the same transaction completes it with
“Superseded by #N”, naming the newly published review task, and records one
ReviewCompleted event. Supersession leaves the work task’s status, done_at and
trackers unchanged; explicit Close legacy review retains its Done behavior. Retrying the opening
uses the reserved identity and original request without duplicating completion
or publication. The current task's
`links.parent_task_id` is the relationship's source of truth; the original
`for_task_id` remains only in the opening request journal. Review summaries and
workspace `active_review` expose the derived current `parent_task_id`. Reparenting
invalidates both the old and new parents. Task detail adds `linked_reviews`, the newest 20 child review
summaries, and an explicit truncation flag. Child review status changes invalidate
the parent task detail so its cached projection refreshes. The ordinary task page
uses only its own cached detail projection for “Review #N · <status>” links, independently gated
by `tasks.review.forTask`. Without a child review, a linked workspace instead
offers “Request a review from @workspace”, leading to its Changes view.

Review opening and the explicit lifecycle jobs load their workspace review
observations from SQLite off the app mutex, after durable publication.
Invalidation installs the owned observation before publishing its workspace
summary and replying. Close commits off the mutex and captures its completed
task and events in that same transaction. Apply installs the review summary
before publishing the task and delivering its completion notices once;
immediate workspace reads after RPC or MCP close see the closed review.
Each review opening phase checks live workspace placement and pending source
edits before taking its source Git lock. After admission it compares the
captured registry generation through a fresh SQLite reader. A generation
change releases the Git lock and repeats the live check within the original
acquisition budget.

Merge progress saves each Git step and publishes the observation after releasing
that source's Git lock. Background review sync also loads observations off
the app mutex. A monotonic observation generation prevents a delayed load
from replacing a newer lifecycle observation, even when another review task
now owns the workspace; installation also rejects a removed workspace.
A failed observation load preserves the accepted summary for maintenance to
refresh. A panicking sync turn releases its leases and retries interrupted
claims and publications. It rereads durable review state and backs off the
interrupted item when identified, or the whole turn for an unclassified panic.
A panic in a metadata work item leaves the scan cursor intact and gives the
item another attempt on the next normal poll. A panic fetching a discovery
page backs off that scan while events, known reviews and publications
continue. A poisoned app mutex stops review sync and logs that the bridge
needs a restart. The panic diagnostic omits the panic message and paths.

Periodic maintenance captures the workspace IDs and an owned review reader
in its existing capture section, loads review summaries alongside the
off-lock project refresh, and installs them through the same generation fence
in its existing apply section. Physical workspace refreshes do not query review
SQL; startup warms review summaries before shared admission.
Parent-only relinks have an independent observation generation and do not
advance the status generation. A deferred status observation preserves a newer
parent for the same review; a different review taking over the workspace never
inherits that parent overlay.
Once opening has published durably, an observation failure does not turn it
into an error or skip settlement. The opening saves any automatic watch with
the review and records its retry receipt at the commit. If the job drops
before publishing its views, review sync publishes the saved workspace and
watched-task summaries before sending their notices. Close likewise returns
its captured completed review if the subsequent optional sync/merge-intent
projection fails, and still settles its captured task and completion notices
once.

| RPC verb | MCP tool | Contract |
| --- | --- | --- |
| `tasks.review.open` | `open_review` | Workspace, request ID, title/description, optional user/agent reviewer and `for_task_id`, per-directory bases and excluded Git IDs. Returns the published task/review, reviewer delivery state and explicit local push instructions. |
| `tasks.review.push` | `push_review` | Review version and selected directory/head OIDs; explicit force-with-lease also names the expected received head. Returns independent per-directory publication outcomes. |
| `tasks.review.update` | `update_review_base` | Review version and per-directory base branches. Publishes a fresh snapshot against the updated targets. |
| `tasks.review.merge` | `merge_review` | Review version, latest snapshot, every included directory's expected target head and optional remote/branch publication. Uses the durable merge service. |
| `tasks.review.close` | `close_review` | Review version and a short action description. Closes without claiming a merge. |
| `tasks.review.reopen` | `reopen_review` | Review version. Reopens a Closed PR only when its original workspace and receiving setup remain recoverable. |
| `tasks.review.refresh` | `refresh_review` | Review version. Explicitly reconciles registered receivers, including observations on retained terminal PRs. |

Review results preserve `{review}` and add `sync` observations and
`merge_intents` only when populated. Push additionally returns `sources` and
optional recovery guidance. Task get/list and watched-task feed rows carry an
optional `review_summary`; workspace get/list carry optional `active_review`,
including the latest retained terminal link when no active PR remains. No new
push event or subscription kind is introduced: existing task and workspace
invalidations make clients refetch. `tasks.review.pullRequests` and each verb have
separate cached SPA capability flags; no flag is inferred from the wire minor.

Each sync observation may also carry `reviewed_snapshot_id`, the snapshot the
user last gave an opinion on, with `commits_since_review` (commits reachable
from `received_head` and not from that snapshot's head) or
`rewritten_since_review: true` when that head is no longer an ancestor (#427).
The bridge counts in the receiving repository, where snapshot pins keep a
rewritten head readable, with a port of libgit2's `graph_ahead_behind`
(its paint, stop rule and priority-queue tie order) using libgit2's
timestamp-only ordering: commit-graph generation numbers are not used (#462),
and the count can differ from `git rev-list`, for example under clock skew. It
is capped at 2000 commit lookups, wide merges' parents included
(`reviews/sync/since_review.rs`); past the cap both fields stay absent. A
stored result for the same `received_head` and baseline is reused, so idle
polls walk no history. The fields are
optional additions to 3.15.0 under `tasks.review.pullRequests`; agents'
opinions never set the baseline. A new opinion does not trigger a
reconciliation, so the next event or 30 s poll refreshes the count.

Refusals use existing error codes with structured details such as the task,
directory, expected/current version, reason and recovery action. Partial Git
results remain successful reply data, so one failed source does not hide another
source's saved success. Recovery and publication retries require explicit calls.

The opening service uses schema 15's journal to reserve a task identity by project and
request ID, prepare dedicated branches in a managed workspace, then publish
the task, PR header and first snapshot in one store transaction. Comparison
bases resolve in the project source repository. Workspace HEAD supplies the
committed work to publish. If preflight fails before a Git plan is saved, the
journal retains the original request for retry and releases the workspace
claim. A failed or interrupted opening with a saved plan retains its recovery
claim. The creator or Project Builder can use `cancel_review_opening`
with its workspace and request ID to unwind that setup and release the claim.
Cancellation removes only owned setup at expected values. The original
workspace branches and dirty index/files are preserved.
Cancellation checks all original branches for checkout, rebase and bisect
holders and validates owned receiver and tracking refs before removing setup.
It repeats the original-branch holder check before restoring HEAD.
`receivers.rs` owns a local bare repository per source repository outside the
workspace, and `publication.rs` imports and pins explicit committed OIDs there.
Initial publication fetches objects without updating refs, then creates the
receiving branch through the registered writer instead of native receive-pack.
It also establishes the working repository's owned remote-tracking ref before
success, including retries after the receiving write, so UI Push uses the local
review remote.
Git ref and config writes use registered Git locks that can
recover a dead owner's exact inode while preserving replacement locks.
Foreground waits for the Git recovery directory lock are bounded at 30 seconds
per acquisition. A timed-out guard can record its released ownership for the
next recovery pass. A new
receiver is initialized in a separate staging directory and published only
after its files are durable. Interrupted staging is retained without blocking
retry. The caller holds the workspace mutation lease and supplies hooks for
live reclaim/placement
checks, manifest installation and idempotent reviewer dispatch. Workspace
checks run before each source-lock acquisition. Each resumed Git stage
validates the recorded placement after acquiring the source lock. Reviewer
delivery runs after publication, with a durable status and explicit retry.

New receivers share immutable source object files through hardlinks when the
filesystem supports them (#839). They have their own directory entries, so
source ref deletion, garbage collection and source removal cannot invalidate
published reviews. Index files have independent inodes; linked packs have
receiver-local `.keep` markers to avoid repacking another physical copy.
Receivers never use object alternates: native
Git pushes cannot atomically install protecting refs in the source repository.
Optional seeding runs on a dedicated niced thread with a five-second budget and
verifies the imported graph before publication. Unsupported links, incomplete
graphs and budget exhaustion fall back to importing the selected commits and
their reachable history. Garbage collection at creation would not remove that
reachable history.

The daemon registers `reviews/sync.rs` independently of client subscriptions.
Its blocking worker discovers active PRs in pages, watches canonical worktree
Git directories, shared common directories and bare receivers, and reconciles
at startup and every 30 seconds. Metadata callbacks enqueue identities only;
tasks coalesce for 500 ms of quiet with a two-second maximum and retry with
bounded backoff. Its store loader reads only bindings and the latest published
snapshot; retained history and actions add no background polling reads.
Metadata watches are deduplicated across linked worktrees and recurse only
through branch refs. Objects, working-file writes, access events and private
pin trees neither allocate recursive watches nor trigger publication. Missing
watches are covered by polling.
Discovery, repository resolution and watch registration share an eight-operation
budget per worker turn; registration has no whole-set tail at the end of a scan.
Polling preserves a task's existing quiet deadline. Client worktree watchers
also share canonical Git metadata coverage and exclude private pin/ref-log
trees before registering kernel watches.

Reconciliation reads only each registered receiving ref for publication. It
compares the fixed directory/head/merge-base vector with the latest snapshot,
then pins explicit head, comparison base and selected target tip in the owned
receiver. Source target movement is recorded separately in sync observations;
only comparison-base movement creates a `base_changed` snapshot. Terminal
pushes use actor Build, and non-fast-forward received heads record rewritten
history while retaining old snapshots and their snapshot-scoped opinions.
Receiver ref locks and the review version check fence publication. A persisted
snapshot atomically updates bindings, resets PR status to Open and moves the
task to In review. Observations have separate, deduplicated revisions, and each
persisted result invalidates the task and workspace. Deleted receiving refs or
unavailable required bases retain the previous snapshot and expose sync health.
Snapshot readers validate the recorded receiver without requiring the original
source or disposable workspace.
Before capture, sync records one pending candidate per task in SQLite and writes
a durable candidate journal in the registered receiver. An advisory lock
excludes another sync writer through capture and publication. Explicit
reconciliation waits up to two seconds for an in-flight capture, then reloads
the current review under that lease. The background worker acquires immediately
or schedules its existing retry, so one busy task does not stall its turn.
Capture completion explicitly unlocks the directory, including error paths;
an unrelated child's inherited descriptor cannot extend the completed capture.
Restart and poll discovery include pending candidates even after a PR closes:
published candidates retain their pins, while unpublished candidates use the
existing marker/OID-checked cleanup. Recovery reads one candidate and an indexed snapshot
existence check, without scanning snapshot history. Project history deletion
waits for outstanding candidates to recover.

PR lifecycle writes live in `reviews/lifecycle.rs` and
`store/reviews/lifecycle.rs`. Only each actor's latest opinion on the current
published snapshot contributes: any request for changes gives ChangesRequested,
otherwise an approval gives Approved. Older opinions stay in the timeline.
Open and Approved map to In review, ChangesRequested to In progress, and Merged
and Closed to Done. Review status, task movement and their activity commit
together with a review version check. Ordinary board moves remain organization;
moving to Done or completing an active PR closes it without claiming a merge.
Tracker closure also closes an active PR and moves it to Done. Both terminal
statuses retain the older review state's Completed compatibility. Ordinary
comments and read-time identity/completion backfills preserve concurrent
lifecycle writes, including Done and archive timestamps.

Only a Closed, unmerged PR can reopen through the lifecycle service. It requires
the original managed workspace, configured sources, dedicated branches,
registered receivers and owned push routing to remain recoverable, with no
competing workspace claim. Successful reopen publishes a fresh snapshot even
when the received heads are unchanged, resets opinions and restores In review.
It preserves the user's workspace lock. A Merged PR needs a new PR for further
review. Explicit reconciliation of a terminal PR updates bounded observations
of later received work or unavailable receivers without changing its status,
version or snapshots; ordinary worker discovery still visits active reviews
and pending captures rather than polling retained terminal history.

Receiver maintenance (#839) runs independently on a niced background thread,
without the app mutex or an RPC caller. It releases merged reviews and Closed
reviews whose original managed workspace is no longer retained, including their
snapshot pins and opening journals; an unused owned receiver is removed. Closed,
unmerged reviews retain their receiving setup while the original workspace stays
ready, so reopen still requires that workspace. Metadata and comments survive
receiver reclamation; historical Git content can become unavailable. Startup
also collects retained receivers, with failures retried by later turns and
successful collections throttled to once an hour. Build-owned pack keep markers
are released when the source no longer shares their inode.
Running or unsettled merge publication retains its receiver until saved retry
work settles, even when local integration already marked the PR Merged.
Active receivers use Git's normal pruning grace period: `--prune=now` could race
native pushes before ref publication. Maintenance reports reclaimed bytes and
preserves receivers whose ownership or in-flight operation cannot be established.
Terminal ref cleanup follows Git's precedence: under both native locks the loose
ref decides the tip, and an outdated `packed-refs` entry it hides is removed
with it. A tip that moved since cleanup read it is refused. Setup cancellation
stays stricter and refuses any differing packed entry.
Its Git-lock recovery uses a maintenance-only try-lock policy and retries contention;
foreground opening and recovery retain their existing wait semantics. Recovery,
opening and PR fence lock guards explicitly unlock on scope exit, including
errors: CLOEXEC alone cannot release a flock inherited by a child before exec.
The recovery guard Drop, previously reverted for #845 scope, is required by
this production concurrency fix; no lock wait deadline changes. Contended
maintenance lock destruction records exact released ownership for a later reaper,
so a live daemon PID does not strand its completed reservations.
Unused receivers first close native Git admission with owned
`reference-transaction` (prepared-state) and `pre-receive` hooks in the gitdir's
own `hooks/` directory, with `core.hooksPath` unset so discovery follows a
quarantine rename. Foreign hook overrides are preserved. The marker and active
hook configuration are rechecked inside quarantine before the final inventory.
Migrating legacy absolute hooks restarts the full one-hour drain; inherited-hook
refusals preserve the original config bytes. A durable close
marker starts a one-hour admission drain; later turns require both that drain
and an empty gitdir/ref lock tree before quarantine. Git's normal pruning grace
remains independent and applies to GC of retained receivers. A new bridge
opening removes that marker. Complete ref and object inventories are checked
after quarantine; late or foreign state and unapproved interrupted quarantines
are preserved. Only the private quarantined path is deleted. A reappeared
canonical path is reported and retained. Deletion journals use a separate stable
lease inode so atomic journal replacement cannot admit another cleaner.
Accepted residual risk (#839): a Git process started before the close marker
can retain a cached absolute gitdir, outlive the grace period and lock drain,
and write afterwards. Receivers are bridge-internal; deletion is limited to
terminal reviews with no retained reopenable workspace or unsettled work.

`reviews/merge.rs` owns durable PR merge intents, independent of a browser.
Admission reconciles receiving refs, checks the selected latest snapshot and
version, and records every included Git binding with its configured base and
expected target tip. A repeated project/request ID retains the same plan;
changing that plan is a conflict. Source identities and checkout placement are
rechecked under source-sync sequencing. Per-step input and results commit before
the next Git step starts. Multiple directories sharing a repository/base advance
the expected tip in order; a partial failure retains successes in the other
repositories. A ref-transaction fence rejects target movement between the
preflight read and Git's actual update. The per-task merge lease is explicitly
unlocked when the operation returns, so a retry or recovery cannot mistake an
unrelated child's inherited descriptor for an executing merge.

PR merges resolve effective hooks from the actual target checkout before
applying the per-command ref fence. Traditional default/configured hook paths
and Git-configured hook commands retain their arguments, stdin, enabled flags
and vetoes; the original reference-transaction hook receives its transaction
phases and bytes while the prepared-phase expected-OID guard remains active.
Delegates restore the original `GIT_CONFIG_PARAMETERS` so nested Git commands
retain the user's hook routing. Repository hook files and configuration stay
untouched. The fence directory contains hook resources only, registered under
the canonical common Git directory with pinned ownership markers/files,
directory leases and process/group identity records. Startup visits persisted
action source paths, including settled results, before merge recovery and removes
only registered resources whose ownership and inactive process groups are
verified. Live or unverified launches, changed ownership and old unmarked
temporary directories are preserved.

Finalization reacquires native receiving and target ref locks, verifies each
reviewed head is still received and contained in its configured base, and checks
the current snapshot, review version and intent-owned successful action results
in the metadata transaction. Only that proof sets Merged and Done. Target-base
movement caused by the admitted merge is deferred while its current-snapshot
integration remains unsettled; newer received heads still publish immediately
and prevent stale finalization. Optional external publication can fail after
local integration: the PR stays Merged with its failed or interrupted Push
result visible. Explicit retry publishes the recorded successful merge tip,
never reruns that Merge, and can settle saved publication after a newer snapshot
or closure without changing the newer review lifecycle. Startup recovery never
replays Git; it finalizes recorded complete integration or preserves incomplete
or uncertain work for explicit retry, excluding live merge workers.

Explicit merge retries keep the saved completed or partially integrated plan
and its recorded results. RPC selection first matches the exact saved source
vector, including target preconditions, snapshot and Push destinations. Only
when no exact match exists does it match refreshed targets for the same snapshot,
included directories and Push destinations. Selection is independent of the
retrying actor, so a browser can resume an agent's intent, including older
actor-hashed request IDs. Among equally exact vectors, intents with unsettled
publication or running or uncertain Git work rank before settled intents. A
previously failed intent whose publication has settled cannot hide another
retained hold. A historical Interrupted Push stops ranking as pending only
after a later success in that intent matches its source, snapshot, input head,
destination and original Merge linkage. Its interrupted history row remains;
earlier or foreign results do not settle it. Running and other unresolved work
keep their recovery identity.

For a partial plan with known outcomes, explicit confirmation of the current
version and target tips refreshes admission under the merge lease and receiving
and target ref locks. Only unresolved target preconditions and admission versions change;
the request ID, original actor, saved heads, source identities, Push destinations
and action results remain. Successful sources must remain integrated, and Git
fences each remaining merge against its confirmed tip. Running or uncertain work
cannot be refreshed. The SPA offers a separate preparation step with fixed Push
choices; preparing the form never dispatches Git. Submission consumes prepared
mode and durably saves the confirmed targets. Both saved retry controls retain
those targets across reloads for the active latest plan; another explicit
preparation permits new targets. Publication-only result retries use the intent's
saved vector to address its original obligations.
Each retry reads and saves the draft for the intent's own snapshot, preserving
that snapshot's confirmed targets and choices. The clicked review version and
plan remain fixed while the draft loads; a newer cached opinion or snapshot
cannot silently advance the request's confirmation. Retrying another snapshot never
changes the selected form's draft. The form accepts only submitted requests for
its selected snapshot and ignores foreign submitted requests left by older
clients; preparation also requires that the intent's snapshot is selected.
Historical plans retain their publication-only recovery path without admitting
a new merge. If a failed plan integrated no source and has no uncertain Git work,
the caller can still confirm
the current review version to admit a fresh plan after the review changes.

Reclaim holds a workspace while a durable merge is running or publication of a
recorded successful merge tip remains unsettled, even after the PR reaches Done
and after restart. Unreadable publication state also holds the workspace and
its build output. These checks run during measurement and again before removal.
Settling publication releases only that hold; workspace locks and ordinary
activity, task and Git eligibility checks still apply. Project history deletion
refuses running merges before releasing any review pins.
The SPA evaluates those retained results from cache: a later intent-owned Push
with matching source, snapshot, tip, destination and Merge linkage settles an
Interrupted Push without erasing its history. Known failed sources from that
intent do not inherit the settled interruption. Running or unknown Git results
and missing action records still prevent Reclaim; cached workspace locks continue
to control the enabled state after publication settles.

**Legacy snapshot history (#974).** The `reviews` row retains `snapshot` or
`pull_request` mode. `tasks.review.get` / MCP `get_review` and
`tasks.review.diff` / MCP `read_review` continue to read both modes, including
saved action results. Legacy snapshots retain the recorded manifest, common Git
directory and saved OIDs; no bulk conversion or new capture is performed.
Git Changes and Files use the saved commits, with unchanged files available.
Non-Git directories retain their explicit Live label and exact saved identity.
Missing repositories show Source unavailable rather than falling back to live Git.
Private legacy head/base pins remain until explicit task-history deletion.

`tasks.review.snapshot` refuses creation and updates for absent or legacy reviews
with nonretryable `invalid_params`, naming the replacement:
“Request a review from the workspace (tasks.review.open)”. On an existing PR,
the compatibility call still refreshes registered receivers.
`tasks.review.act` refuses legacy actions as well as PR mode; new Git integration
uses the dedicated PR merge service. Existing legacy action facts remain readable,
and daemon recovery can still settle interrupted rows without replaying Git.
`tasks.review.complete` remains a legacy-only close-out RPC: it records the actor,
a brief action description, review completion and task Done in one transaction.
A changed column also gets a Moved event and ordinary follow-on behavior.
The trimmed UTF-8 description limit is 2,000 bytes. Ordinary moves to Done use
the same completion writer with “Marked done”. Review completion and workspace
Finish/deletion remain separate; removing a workspace retains review metadata.

The legacy review template shows “Legacy review (read-only)” without a verdict
bar, Merge & Push panel or Mark complete form. “Request a review from @workspace”
opens the workspace review form with this legacy task selected as `for_task_id`.
Close legacy review uses the retained RPC.
Anchored/inline review comments, the pending tray and verdicts are read-only; the
ordinary task timeline's plain comment composer remains available.
MCP agents create reviews with `open_review` and retain the shared reading tools;
legacy capture, selected-action and completion tools are no longer exposed.

The workspace Changes header and the workspace actions menu beside the lock open the shared
PR creation form (`workspaceReviewEntry.js`, `workspaceReviewForm.js`). It selects
a reviewer and per-directory bases, previews dedicated branches and retains the
exact submitted opening in its durable create draft for explicit recovery.
Definitive rejection returns to an editable draft; uncertain outcomes retain the
submitted request. Titles use the bridge's 200-byte UTF-8 limit. Draft cleanup
changes only the matching submitted value and write stamp, preserving a newer
other-tab draft. The header paints the bound PR, revisions and observations from
cache. Push confirms the destination, review version, working head and received
head; stale requests stay pinned until the user explicitly selects newer cached
changes. Another branch or detached checkout offers switching back first.
Reviewed-snapshot notes say changed or rewritten, or remain absent when unchanged.
An exact count such as “2 commits since your last review” paints only from a
cached observation whose `reviewed_snapshot_id` matches the cached timeline's
last user opinion and whose `snapshot_head` matches the displayed snapshot.
Older observations without the count retain the qualitative note.

Run/worktree branch views hide their legacy Merge split button and merge/abandon
controls whenever the workspace has a review. They retain those controls for a
run with no review, so ordinary run completion remains available. Review-backed
work uses the review's lifecycle controls. The live workspace Changes tray is
labelled Notes to agent; those notes stay distinct from saved review comments.

`taskReviewSupport.js` holds the individually announced review verbs and the
comment feature in the device cache. `taskReviewCache.js` stores metadata under
the project and task, orders replies by review version and shared task read
order, and refetches stale writes without retrying mutations. Sync and task
invalidations refresh previously opened review records. The Changes and Files
adapters use distinct project-owned kinds and snapshot/directory/path subkeys;
Git trees/blobs come from the saved head and plain folders use exact saved
directory IDs with live filesystem reads. Body pages use the ordinary body
cache, with the file-head writer accepting review kinds. Failed refreshes remain
visible alongside held data. Selection, viewed marks and drafts use `build-ui`
and survive replica eviction and reconnects. Drafts belong to a task/snapshot;
viewed marks match task, directory, path and content key so unchanged files
remain viewed across snapshots.

### Harnesses and the agents' slice

A roster is the unit of persistence. Two agents on one roster share a record
reservation. A status or activity writer takes the addressed agent and
conversation, their records and every committed alias together. The scrollback
remains in the live record while the writer saves a private candidate. The
writer releases the app mutex for SQL, retains the same reservation and checks
the roster identities and thread generations again on return. Only a successful
save replaces the live roster. Its snapshot uses the latest committed peers,
so another record can publish while that save is in flight.

An agent's spawn claim follows its agent ID and retains the physical checkout
for path conflicts. A waiting caller gives back its admission grant and waits
for that claim's completion, then revalidates the target under a fresh grant.
Another wait uses the original deadline. A shell claim retains the project,
workspace and launch paths until registration or retirement. Shell capacity and ID
allocation stay together with claim insertion, and registration for a known
workspace takes its checkout scope. Dropping a claim releases it even when a
launch unwinds outside the app mutex.

Lifecycle work reserves its entity, branch, checkout or task within its
owning project. Delivery and shell admission look up the affected entity
or updating checkout. The board keeps ordered display rows. A job owns its
exact claim until apply finishes, and an environment source edit can share
that claim with its configuration stage. The last owner releases it once on
completion, cancellation or panic (#1790). Abandoning a job or result also
retires its pending row and releases the drain's registry lease.

`harness_for()` in `bridge/src/harness/mod.rs` is the one place a provider
(`AgentProvider` in `bridge/src/models.rs`) is turned into a `Harness`:

| Provider | Module | Shape |
| --- | --- | --- |
| `Claude` | `bridge/src/harness/claude.rs` | Claude Code TUI in a full PTY (`bridge/src/pty.rs`) |
| `Codex` | `bridge/src/harness/codex.rs` | Codex TUI in a PTY |
| `ClaudeAdk` | `bridge/src/harness/adk.rs`, `bridge/src/harness/adk/` | Claude Code headless over its stream-json session protocol |
| `CodexAppServer` | `bridge/src/harness/codex_app_server/` | Codex's app-server JSON protocol |
| `Pi` | `bridge/src/harness/pi.rs` | Pi, with the `build-tools.ts` extension |

Both Claude providers set `CLAUDE_CODE_ARTIFACT=1` on the agent process
(`ARTIFACTS_ON` in `claude.rs`), on new and resumed launches in every scope.
Claude Code then adds its own artifacts MCP server beside Build's and the
user's. Build changes no setting or permission for it, so the user's Claude
settings and managed policy still apply. Other providers, the model-list probe
and the user's terminals do not get the variable from Build.

The provider command table distinguishes native app-server commands from text
sent to a terminal or stream-json harness. For Codex app-server, `/compact` keeps
its existing routing; other command-shaped input in standalone human submissions
(first token `/name` followed by optional arguments) is refused locally with a
visible Build notice. A token with no further `/` counts as a command, including
bare single-segment paths such as `/tmp`; slash paths such as `/tmp/foo` or
`/home/user/file` remain ordinary input. The request, failed delivery
mark and notice are saved with a terminal operation receipt in one transaction,
so retries cannot duplicate the notice or deliver the command. No provider turn
is started or interrupted. Legacy callers without an operation ID receive an
error before acceptance. Claude's command path is unchanged. This is command
feedback, not native Daybreak support; that integration is tracked by #929.

Codex app-server provider errors are turn failures, so an exhausted
`error` notification (`willRetry: false`) keeps the process and provider thread
available for the next message. Build classifies `codexErrorInfo`, its upstream
HTTP status, and explicit timeout/overload text (`codex_app_server/errors.rs`).
Stream disconnections, HTTP 408/5xx and internal-server failures receive one
continuation after `PROVIDER_RETRY_BACKOFF` (60 seconds). The continuation names
the sanitized error and asks the agent to continue from its preserved context;
it keeps the failed turn's model and effort. Codex's own `willRetry: true`
notifications consume no Build retry. Auth, quota/429, invalid requests,
context-window, sandbox and unknown failures never retry automatically. Permanent
failure hints in either the message or additional details veto a transient
stream wrapper; the unclassified `other` variant never opts into text fallback.

The session remains working during the backoff. `provider_recovery.rs` records
the failure episode, failed operation, absolute deadline and recovery stage in
a synchronous sidecar before the backoff and before sending its one
continuation. A bridge restart abandons a checkpointed recovery and reports its
failed dispatch, rather than starting an ordinary resume turn with a fresh retry
allowance.
The failure remains pending until its notices are saved; repeated boots reuse
the same episode identity. Delayed startup replay leaves an episode owned by
a live session alone; the continuation barrier rejects an episode already
abandoned or settled. Queued input does not clear the checkpoint. A successful
retry resolves it before starting queued work, while an exhausted retry keeps
its failure outbox. A new turn can start a fresh episode afterwards. A saved
dispatcher notice retains its recipient generation and message identity, so
boot can requeue its wake while the notice remains unread without posting it again.
An unrecovered turn failure or an unexpected protocol transition that ends the
session publishes one
`TurnFailed` activity. Terminal status becomes observable only after its failure
checkpoint and activity reports are ready. If the checkpoint write fails, the
activity uses the direct dispatcher failure-notice path; structured diagnostics
retain the internal I/O reason without provider-text sanitization. The final
status watch precedes activity-stream closure, and direct status reads wait for
that closure. The app records a failed outcome, delivers a failure
message to the dispatch requester (falling back to the project's coordinator),
and comments once on the dispatched task. The activity carries the failed
operation so a newer consumed turn keeps its task and execution clock. Task
comments require current assignment and conversation authority; ordinary
completion reports retain their existing semantics. Failure notices use the
ordinary 30-second notice settle window and wake without a client connected.
The failed holder is not woken to read its own failure. Lifecycle telemetry
records the allowlisted error code and `codexErrorInfo` variant name, numeric
HTTP status, and a bounded human message or epitaph. Only the text before the
first `{`, `[`, `<`, `=`, or `:` is retained; this also excludes unlabelled
bodies and plain key/value dumps. Credential-shaped values in that prefix are
redacted, the discarded suffix receives a fixed redaction marker, and the
result is bounded to 1 KiB on a UTF-8 boundary. The raw error still drives
classification; discarded text never enters telemetry or failure notices.
Build-generated protocol failures use a separate enum-based diagnostic path:
`protocol_failure` retains only fixed event, phase and connection-error labels.
The resulting summary preserves the protocol cause in terminal telemetry,
`TurnFailed` and its durable notice, without copying provider IDs or free-form
error details. These trusted summaries do not pass through the provider-text
delimiter sanitizer.
The terminal snapshot claims the summary and its typed provenance together
under one lock, then freezes that cause before publication. Telemetry and the
durable notice use the captured cause; a later failure cannot relabel it.
An exhausted provider notification logs `terminal_error` with `scope: turn`;
it does not request process shutdown.

Run reports use the same lifecycle transitions for Git and plain-folder
projects. The bridge records the report on the agent's conversation and applies
the usual idle and stage transitions. Completed reports can also record a
Git diff revision, and staged Git runs pin their boundaries to commits.

Capture routers own no canonical conversation or session lineage, so their
startup omits conversation recovery context. Delivery accepts their missing
session instance only after validating the registered router target and tab
identity. Ordinary agents retain conversation recovery and exact session
instance fencing.

ADK reports `Working` while a parent turn is open or its background-task roster
is nonempty. A delivered turn opens when its final newline is written. The
child can also start a turn itself: top-level assistant text, thinking or tool
calls, and top-level user tool results open it until the next `result`. Nested
subagent activity, echoed prompts and passive task/control events do not open
a parent turn. Both starts share interrupt and steering semantics; an
interrupted result hands the open turn to any queued steering message. The
reader publishes `Working` before success or activity updates, so the registry
starts the working clock and the idle sweep protects the resumed turn.
After the process exits, ADK drains its pipes for up to five seconds. The
stdout reader reports a pending sign-in failure before closing activity.
The idle sweep waits for that closure before recording a crash.

Agent working intervals belong to the process that is running the turn.
Terminal delivery starts the interval after a successful write to the still
live registration. EOF closes the interval even if the tab is retained for
its screen. A late delivery writeback, provider Working snapshot or MCP
progress report cannot start it again after EOF. Checkout abandonment clears
the marks on the detached roster when its tabs retire. Failed delivery and
idle demotion clear a working mark whose session never opened or has gone.

A notice from Build is stored at once, but its wake waits out the settle window
in memory. The transaction that stores the notice also writes a `notice_wakes`
row (`bridge/src/store/notice_wakes.rs`), so a stop or a crash inside the window
loses nothing. `resume_after_restart` asks the store which of those messages
still wait and queues one ordinary turn per agent
(`app/runtime/resume/waiting_notices.rs`), at once if one of them is an ending
the agent waits for. It skips an agent the roster already resumed, a removed
agent, a missing checkout, an archived project and an ask its owner no longer
holds. A roll that opts out of resuming leaves the rows for the next start. A
message stored before the table existed has no row and wakes nobody; it goes
with the agent's next turn. The restart notice and reminders have no row either.

The shutdown and crash rosters drive restart admission. After startup queues
eligible resumptions, it durably clears any marks without a live session or
an admitted resume and publishes the corrected owner state. This also runs
when the roster is missing or resume is opted out. A failed resume with no
session clears its mark. Native status observations carry the original
interval through startup and the first resumed turn until its first turn
boundary. The board's working timestamp uses the oldest mark held by a live
or resuming agent. Retiring a stale mark preserves the last observed work
activity timestamp.

Agent harnesses and the user's terminals are placed through
`bridge/src/priority.rs` as a `ChildKind` (`Agent` or `Terminal`). That covers
PTY children in `bridge/src/pty.rs` and the piped headless harnesses
(`bridge/src/harness/adk/session.rs`,
`bridge/src/harness/codex_app_server/process.rs`), all through
`ChildPlacement`. Short-lived git and isolation utility processes do not
go through it: `bridge/src/git_process.rs` spawns them directly, with a deadline.
On systemd, agents are placed in `app-build_agents.slice` (`AGENTS_SLICE`, CPU weight 20)
and the user's terminals in `app.slice`, through a transient unit started over
`busctl`. Where that is unavailable, it falls back to `nice`. `install-service`
sets the slice's weight (`bridge/src/service/systemd.rs`). The result is that
the bridge outranks the user's apps, and those outrank the agents.

**What the installed CLI runs** (#203) is `bridge/src/harness/installed/`. A
harness's `models()` is Build's curated catalog; `Harness::offer` is that
catalog seen through what its installed CLI said, and that is what
`models.list`, `list_harnesses` and the spawn gate use:

- Claude Code (`claude`, `claude_adk`) shares one model reading for the
  device's selected first-party account. Its stream-JSON initialization is
  the Agent SDK's model source. The probe sends only an initialize control
  frame and closes stdin. The reply supplies `ModelInfo`.
  It offers advertised concrete IDs and, when Claude
  resolves `opus`, a separate Latest Opus entry labelled with that version.
  Advertised efforts are intersected with the harness's accepted efforts.
  Known CLI minimums still gate offerings and launch. Context limits are
  filled from the curated rows where known. [Agent SDK ModelInfo](https://code.claude.com/docs/en/agent-sdk/typescript#modelinfo)
- Codex (`codex`, `codex_app_server`) is asked its own list over a short-lived
  `codex app-server` (`initialize`, then `model/list` with hidden models),
  because only the CLI knows the account's list. The picker gets the unhidden
  models in the CLI's order; a session may start on any listed one. The curated
  list is the fallback when the CLI cannot list, or lists nothing Build could
  start.
- Pi is asked `pi --version` (with `PI_OFFLINE=1`, so its startup checks
  nothing online) for its version alone, and offers its catalog whole.

`Readings` holds each CLI's last usable answer. A failed or abandoned refresh
keeps that answer without announcing a catalog change. Until a probe succeeds,
the curated catalog is the fallback. Catalog reads answer from what is held
and ask again on a background thread once a successful answer is ten minutes
old. Failed or incomplete answers retry from 15 seconds, doubling after each
failure up to the ten-minute TTL; success resets the backoff. Codex's version
alone is incomplete without a usable model list. A client's `models.list`
shortens the wait: once it is answered, `Readings::catalog_was_read` asks again
each CLI whose answer is a minute old (`CATALOG_FRESHNESS`). The look at the
answers' ages runs on a background thread too, and reads arriving together
share one, so the request takes no probe lock, reads no file and waits for no
CLI. The minute is the bridge's own, whoever reads, so a client that answers
every `models.changed` with a read starts no loop. Projecting a snapshot reads
the catalog without counting as a client. The daemon checks held
readings every 15 seconds even when clients use their cached catalog, honoring
each CLI's retry delay. For direct installs and symlinks, a change to the PATH
hit's path, target or modification time bypasses the delay and starts retries
again at 15 seconds. Underlying updates behind unchanged mise shims or wrapper
scripts change none of those observed properties; they rely on periodic
refresh and session version hints. A session that reports a new version
differing from the held reading (the adk init line's `claude_code_version`,
codex's `initialize` `userAgent`) asks at once; repeated hints honor the retry
backoff. Dropped or panicking probe jobs release their claim. Attempts
are ordered so an older background result or abandoned job cannot overwrite a
newer spawn-gate reading; a spawn uses its own fresh answer. A retained answer
after a failed refresh cannot refuse a spawn on its own word. Each probe runs
the program by name with fixed arguments and no shell, from the home directory,
with a 3 s deadline, bounded output and its process group killed afterwards.
Stderr is
drained concurrently, keeping a 4 KiB tail of the last nonempty line and
logging at most 512 sanitized characters with a failure. Up to 50 ms of the
same deadline is reserved for the final stderr drain. Probes run with
`MISE_OFFLINE=1` (and `PI_OFFLINE=1`), so a mise wrapper never starts an install that the deadline
would cut off halfway (`probe/child.rs`; `planning/v2/Installed CLI Probe Security Checklist.md`).
Claude discovery requires Linux Bubblewrap with an operational read-only mount
namespace. It runs the normal launcher with the real profile inaccessible for
writes and a disposable, size-limited `/tmp`. It copies no credentials, disables
session persistence, and excludes hooks, tools, configured MCP servers, and
user/project settings from initialization. The CLI can make its normal
account metadata requests. An unknown account, a managed or custom backend,
or unusable initialization falls back to the version catalog. Without
Bubblewrap, Claude is never started by discovery, and the fallback uses a
session version hint when available. An unchanged known account keeps its
last successful reading across transient failures. An explicit signed-out or
non-first-party response revokes the resolved catalog. The periodic sweep watches
selected profile and credential metadata and the Omarchy account selector.
A changed or unknown account drops its old discovery and invalidates in-flight
results when the next account observation runs. An idle device usually
observes local account changes at the next 15-second sweep. Custom selectors
and OS-keychain-only accounts without an observable profile are outside
discovery coverage. A changed answer is pushed as
`models.changed` (`bridge/src/app/model_catalog.rs`).

An explicit Claude model ID remains a pin, including when it leaves the
picker. The launch still receives that ID, subject to the existing CLI
minimum gate, and lets Claude report account-level availability. Latest Opus
passes the alias so Claude can resolve it on launch. Discovery never writes
agent settings or migrates explicit pins. Any future automatic migration of
pins needs its own policy for opting in, session continuity, and effort.
The model menu does not verify account quota, access on a paid turn, or
worktree-specific overrides. Codex already uses `model/list` for both
carriers. On Linux and macOS, Pi RPC probes the installed Pi version. Asking the
legacy carrier by name could execute a wrapper on PATH.
A spawn is refused on a model the CLI cannot run, before anything is written
or started: `AgentSpawnPlan::probe_and_scaffold` (`bridge/src/delivery.rs`)
asks `refuse_unrunnable` with the `AppState`'s readings, which asks the CLI
again first when its answer is over 30 s old (a spawn runs off every RPC, so
it may wait out that one probe). The sentence says which version the model
needs; it is the agent's `start_error` and its conversation's `last_error`, and
the message that asked is settled as failed, not uncertain. `agent.add`
refuses such a model on a fresh answer alone, since an RPC cannot wait on a
CLI. A role (`role_models`) or the
Project Builder setting that names such a model is a default rather than a pick:
the role passes to the next declared model, and the Project Builder starts on
the harness's own default.

**The harness inventory** (#434) is `bridge/src/harness/inventory/`, a daemon
service with its own lock (never `AppState`'s). It keeps a revisioned snapshot
of all five harnesses, each linked to a credential context it shares with the
other carrier of its CLI (`Harness::auth`): `claude` (Claude Code TUI and
headless), `codex` (TUI and app server) and `pi`. Each row carries three facts
apart: installation (`installed` / `not_installed` / `unknown`), the installed
CLI's version from the readings above, and the versions live sessions
reported (`inventory/running.rs`: the ADK init line and the app server's
`initialize` hold a `ReportedVersion` for the session's life; the TUIs report
none, so theirs reads "not reported" rather than borrowing the installed one).
Each context carries `method` (`oauth`, `long_lived_token`, `api_key`,
`external`, `mixed`, `none`, `unknown`), `status` (`signed_in`,
`not_signed_in`, `expired`, `invalid`, `refresh_pending`, `unknown`,
`not_required`), `verification` (always `saved_configuration` once observed:
nothing here is a provider check), the kinds of `evidence` it was read from,
`health`, `checked_at_ms`, a `credential_generation` that rises when the
credential changes, and `supported_login_methods` (empty until in-app sign-in
lands). Pi's context lists each provider on its own.

The adapters are passive and metadata-only (`inventory/adapters/`): no
authentication read starts a process (installed versions still come from the
CLI readings above and their own sanitized probes). Claude Code's `auth status` is not passive through its
startup (2.1.284's root pre-action hook can refresh OAuth and run policy
helpers, #466), Codex's `login status` prints part of an API key and its app
server's account read could refresh, and Pi has no status verb. Claude
Code's adapter reads `expiresAt` and which tokens `.credentials.json` holds
(under `CLAUDE_CONFIG_DIR`), `primaryApiKey` in the global config (an API key
saved by `/login`), an `apiKeyHelper` in any settings source a
session started in the home directory reads (user, the home's own project
and local `.claude` settings, managed policy and its `managed-settings.d/`
drop-ins), and token, key and cloud-provider variables by name. Codex's reads
`auth.json` and `config.toml` (parsed as TOML) under `CODEX_HOME`. Pi's reads
`auth.json` under `PI_CODING_AGENT_DIR` and its documented provider variables,
and never resolves a key (a `!command` key reads as `external`). Every file is
opened without blocking, refused unless regular, and read up to 1 MiB; a
missing file means nothing is saved, and one that is there but unreadable or
malformed fails the observation, so the prior facts stand, stale. One
presence rule holds for every credential field and variable
(`adapters::is_blank`): a credential is there only as a string holding
something other than Unicode whitespace (`str::trim`); `null`, booleans,
numbers, arrays and objects are absent. Codex's externally managed token
mode counts as signed in only with a token. Claude Code's global config is
resolved in its own order: `<config dir>/.config.json` when it exists, else
`.claude.json` in `CLAUDE_CONFIG_DIR` or the home directory.

The service sweeps every 15 s from daemon start with no client needed
(`inventory::start` in `main.rs`): executables each sweep (installs, removals
and retargeted links are seen at once, and so does `models.list`'s
`installed`, no longer cached for the process's life), each context at most
once a minute after success, backing off from a minute to ten after failures.
A changed executable, credential or settings file, or `harnesses.refresh`, checks again
sooner, no more often than every 5 s. A failed check keeps the facts it could
not replace with `health: stale`; an older check never overwrites a newer one.
Each change raises the revision, is saved nonsecret to
`harness-inventory.json` beside the store (restored stale on boot, the
revision continuing), and wakes `harnesses.changed` (`{type, revision}`) for
each greeted session (`bridge/src/app/harness_inventory.rs`). A check time
moving alone is not news. `harnesses.list` answers the snapshot without
waiting; `harnesses.refresh` answers `{request, revision}` at once, and the
snapshot's `refresh.completed` reaches `request` when that observation is in.
The SPA routes the push per device whether or not change subscriptions are
armed (`spa/src/core/harnessInventoryEvents.js`). Controls and evidence:
`planning/v2/Harness Authentication Security Checklist.md`.

#### Dynamic model catalog (#2059)

A client checks for `models.dynamicCatalog` in the device greeting or HTTP
Opening before requesting the extension. Pass `{"include_dynamic":true}` to
`models.list`. On HTTPS, send
`Accept: application/json; build-model-catalog=dynamic` on
`GET /v1/models`. This exact header value requests the same extension.
The reply is ordinary JSON. An opted-in reply includes the legacy
`dynamic_harnesses` array, which is empty on devices publishing only
completeness-aware offers. With omission or `false`, the legacy catalog
has the same fields as before.
The HTTPS resource path, operation ID and JSON body rules stay the same.

The OpenCode and Pi RPC pickers return
`dynamic_harnesses_with_completeness` over that same opt-in. This field uses
the same offer shape with an explicit `complete` boolean. A harness appears
in only one of the two arrays. Older clients can keep reading
`dynamic_harnesses` without seeing an offer whose interpretation they do
not support. The SPA drops both arrays when a new greeting withdraws the
capability. MCP `list_harnesses` projects the same two fields.

Each entry in `dynamic_harnesses` has `id` (`opencode` or `pi_rpc`),
`label`, `discovery`, `providers` and an optional `dropped_models` count.
An omitted count means zero. Discovery is
`{"state":"loading"}`, `{"state":"ready"}` or
`{"state":"error","code":"timed_out"}`. Error codes are `unavailable`,
`unsupported_version`, `timed_out`, `failed` and `catalog_too_large`.
A provider has `id`, `label`, `availability` (`unknown`, `available`, `unavailable`),
`auth` (`unknown`, `signed_in`, `signed_out`, `not_required`), and
`models`. Use `not_required` for a free or local provider that needs no
login. Each model has the exact `id` combining provider and model, a
`label`, optional positive `context_window` in tokens, and that model's
exact `efforts` array. An empty array offers no explicit effort.
Provider and model IDs and labels are untrusted display text.

The harness identity occupies the existing `provider` setting or MCP
`harness` argument. The `model` field carries the full `provider/model`
ID. Split it on the first slash, preserving case and the entire suffix.
Provider and effort tokens are up to 64 bytes. They start with an ASCII
letter or digit and also allow `-`, `.` and `_`. The full ID is up to 512
bytes. Its model suffix is the tool's exact ID, with printable non-whitespace
Unicode and punctuation such as `@cf/meta/...`, `claude@20250514` and
`~anthropic/...`. The suffix cannot start with `-` or contain empty, `.`
or `..` path components, whitespace, controls or directional formatting
characters. Carry it to the tool as one argument or JSON value. Preserve
the original bytes and avoid shell interpolation. Static model validation
has its own rules.

Explicit dynamic selection requires an exact model, ready discovery, an available
provider and any explicit effort on that model. In a ready offer with
`complete: false` or `dropped_models > 0`, a missing model or provider leaves the saved choice
unresolved. Choices still listed retain their own efforts. Known sign-out
and unavailable-provider states keep their specific errors. The next
complete ready offer can establish a removal. A refusal leaves the saved
selection available for retry or change.

`harness::installed::Readings` owns the device snapshot. A producer
publishes a complete observation for its harness, including any transition
back to loading or an error. Producers order their own observations.
The bridge sanitizes and deduplicates the allowlisted data at publication.
The offer counts omitted model rows, including models in invalid or duplicate
provider rows. It publishes only the count for those rows. An unsafe or
oversized display label falls back to the validated ID clipped on a UTF-8
character boundary. Each harness gets 512 KiB of compact UTF-8 JSON,
including escaped bytes.
Two full offers fit in 1 MiB before array framing and the existing fields,
within the 8 MiB HTTPS and RTC limits. An oversized observation replaces
its harness's offer with `{"state":"error","code":"catalog_too_large"}`
and an empty `providers` array, omitting `dropped_models`. Selection on that
harness returns a distinct size error so callers can keep the saved ID. The next complete observation
replaces the error. The bridge uses the existing content-free
`models.changed` invalidation. An identical sanitized observation sends
no change. MCP `list_harnesses` adds the same
offer arrays when observations exist.

Linux test fixtures can opt into the isolated OpenCode picker with the existing
session flags, `BUILD_TEST_ENABLE_OPENCODE_PICKER=1`, disabled external model
fetch, the dev channel and a temporary home containing the bridge state. Its
own authenticated native discovery server samples one provider registry across
refreshes. OpenCode can add providers after initial discovery, so its offers
remain incomplete. An unset model and effort uses OpenCode's native default
resolver, and Build confirms the selected model on the session without saving
it as an override. The session-only fixture exercises explicit OpenCode
sessions with the capability withheld.

The wire and snapshot are exercised with synthetic offers. The adapter
slices register and run each harness, supply bounded discovery and login
observations, and connect selection validation to settings, role resolution
and dispatch. The picker slice uses the advertised capability and opts in
through its carrier. Terminal `pi` still uses its existing identity and
startup. See the
[dynamic catalog security checklist](planning/v2/Dynamic%20Model%20Catalog%20Security%20Checklist.md)
for the publication bounds and evidence.

The browser and native desktop map the typed opt-in for `models.list` to
the fixed Accept value on `GET /v1/models` without a body. The device context
stores the authorized projection with its ordinary model catalog. A failed
refresh keeps the last list and marks it stale. A current greeting without
the capability withdraws the extension from cache, even if the legacy
request has yet to answer. Live selection writes and retained project
creation writes check the current greeting before dispatch.

Chat, creation, defaults, and role and task forms reuse the same dynamic
model control. It groups exact IDs by upstream provider, filters by label
or ID, and remembers up to five recent choices per device and harness.
An explicit saved ID stays visible through discovery changes. Only a
complete, ready, fresh list confirms a missing model. Optional
`dropped_models` (zero when omitted) leaves a missing choice unconfirmed.
Matched models still offer their own effort levels. Known sign-out,
unavailability and catalog overflow have their own messages. The app calls both Pi carriers Pi. New work uses
`claude_adk` for Claude Code and `codex_app_server` for Codex. Pi (`pi_rpc`)
and OpenCode (`opencode`) follow the device's dynamic offer. The app resolves
old choices when it reads them, keeping the stored settings intact. A saved
Pi choice without a native offer and a Codex installation without a supported
app server show as unavailable. Existing conversations keep their original
carrier and open in chat, including panels once saved in terminal mode.

| Client and bridge combination | Catalog and saved selections |
| --- | --- |
| Client opts in and the current bridge offers one or both harnesses | The bridge advertises `models.dynamicCatalog`. An opted-in read returns the eligible offers. |
| Legacy client reads from a current bridge | Omitted or false opt-in keeps the legacy catalog shape and static Pi TUI entry. |
| Current client connects to an older bridge without `models.dynamicCatalog` | The app requests the legacy catalog and withdraws cached dynamic choices. Saved model and harness IDs remain available to display. |
| Current bridge withdraws just one harness | After refresh the other eligible harness stays offered. A saved selection on the disabled harness keeps its identity and cannot start until enabled. |
| Linux and macOS, production or dev | Both channels use the same installation and version checks. |

#### Installed Pi RPC and OpenCode on Linux and macOS (#984, #985)

The [installation table](docs/using.md#pi-and-opencode-on-linux-and-macos) lists the
supported layouts. `harness/installed/discovery.rs` runs one qualification
job per enabled harness, off the app lock. The greeting can advertise the
catalog protocol immediately. An empty search or `off` publishes no row.
An unusable install publishes an existing typed discovery error and no
models. A qualified launch target is installed once in the device readings
before starting its independent catalog producer. Saved choices survive
disablement. Session admission and authenticated creation consult the same
readings. There is no change to the wire version.

`harness/installation.rs` checks up to 64 absolute PATH entries, fixed
service locations and bounded mise release candidates. Linux package paths
are in `installation/linux.rs`. It skips scripts and manager aliases, including
hard links. An explicit `BRIDGE_PI_BIN` or `BRIDGE_OPENCODE_BIN` path is
authoritative. Missing settings and `auto` select discovery. Dev buildctl
maps the respective `pi.toml` and `opencode.toml` files to these variables.
Removing a dev override restores discovery. Production service installations
preserve explicit settings and support systemd drop-ins.

Build bypasses the Arch launchers. OpenCode's native executable must report
stable 2.x from 2.6.7. Its server subsequently verifies authentication,
version, MCP configuration and model API. Pi accepts native releases or a
verified npm entry with its own absolute Node runtime. Build checks the
package identity, declared bin, version, Node requirement and file identities.
The startup probes use separate temporary homes, a cleared environment and
a three-second limit each. Each search has ten seconds in total, including
Node checks. Automatic discovery probes distinct launch targets in order
until one qualifies. Otherwise the newest identified release determines
the failure. An explicit path gets one attempt. Each carrier retains the resolved launch target
until restart. The bridge never asks an installer or shim to resolve it.

#### Mac harness lifetime and local trust (#985)

The LaunchAgent preserves the installing PATH and explicit harness settings.
`installation/darwin.rs` also searches both Homebrew prefixes. Each native
program, including Node, must be a thin or universal Mach-O executable
with a slice for the bridge architecture. The Homebrew Pi wrapper leads to
the package in the Cellar. Build launches Node with the checked entry file.

A supervisor starts the agent in its own process group. It watches for pipe
EOF with kqueue even when data remains unread. When the bridge dies or the
agent exits, it enumerates reachable descendants, checks their PID, kernel
identity and start time before signalling them, then ends the group before
reaping its leader. The scoped MCP server watches its parent for exit.
As with Claude Code and Codex, a child that left the group and lost its
parent before observation may survive. Linux keeps its child subreaper.

On 1 January 2027 the user accepted the Mac account as the trust boundary.
Build does not isolate programs running as the same user from each other.
Pi receives a fresh 0600 Unix socket in a 0700 directory for each launch.
Build checks the connecting UID with `getpeereid`, the socket identity,
the proxy and Pi executables and their ancestry up to the pinned supervisor.
These checks guard against accidental cross-session connections. The owner,
tool surface and token stay bound to the scoped server. OpenCode uses a
separate loopback password and checks session ownership on each tool call.

#### Private OpenCode transport (#2061)

The transport takes an absolute path to an installed native OpenCode
binary. The bridge starts one supervised `serve --stdio` process per agent
with an ephemeral IPv4 loopback port and a unique environment password.
OpenCode removes that password before spawning tools. The bridge validates
the opened executable descriptor in a blocking job with a nonblocking open.
Validation, placement and the bounded readiness announcement share one
startup deadline. The client verifies that unauthenticated
requests are refused and checks the authenticated server version. Local
requests use a fixed origin with redirects and proxies disabled.

The supervisor lives in the bridge’s child placement, holds an stdin lease
from the bridge, and reaps the OpenCode tree. It observes the lease while
waiting for the placement release, so a bridge crash can end startup
before OpenCode runs. Lease closure also ends the live server on abrupt
bridge death. On Linux the supervisor adopts orphaned descendants and cleans up
processes that started another process group. OpenCode stderr is discarded
and stdout after startup is drained to a sink.

Build attaches its stdio MCP adapter through the authenticated OpenCode
client MCP socket. The namespace is refused if an existing configured server
could claim it. Startup checks the child identity and its tool list before
admitting sessions. The scoped Build token is passed only to the Build MCP
child, which also exits with the bridge. OpenCode exposes the tool through
Code Mode as `tools.build.post_thread_message`. The relay requires the exact
OpenCode session metadata on each tool call. The child forwards accepted
actions to the bound Build Unix socket with its existing owner and token.
OpenCode loads project and user config through its normal rules. Inline
environment config is refused because this release can pass that content to
child processes.

Permission reconciliation polls pending requests for Build-owned sessions,
so a missed event cannot strand a request. The server evaluates user rules
first. Build replies `once` to requests that remain pending. It surfaces
unexpected forms or reconciliation failures and stops polling on interrupt.

The catalog waits for the initial plugin inventory, then reads the model,
provider and integration snapshots. It retains display metadata, exact IDs,
model-specific variants and typed states. An empty initial snapshot and a
timed-out discovery have separate outcomes. Providers can add models after
initial activation, so absence is unresolved in the private catalog, even
when the sanitizer discarded no rows. Publishing this distinction is part
of the public catalog rollout. The picker publishes only sanitized observations.

#### Private OpenCode sessions (#2062)

The session adapter starts the supervised transport and confirms an
exact provider, model and variant through the private catalog and the session
read-back. Model changes are frozen into queued turns and applied at native
idle boundaries. Both channels use the same qualification.
On a bridge binary built with the testing feature, the internal fixture can
submit the provider through the normal agent and thread RPCs by setting
`BUILD_TEST_ENABLE_OPENCODE=1` and `BUILD_TEST_OPENCODE` to an absolute
path to the native CLI.

The native session ID is derived from the durable Build conversation and
thread scope and the checkout. A resumed ID must match the expected ID, native
location, parent status and Build binding metadata before the transport
authorizes it. The deterministic ID covers a bridge restart before the roster
has recorded the native session. Each delivery operation gets a stable,
session-scoped prompt ID. The native inbox and persisted user messages remain
separate. Build records consumption only after reading the matching message
from history. The inbox can hold a prompt through a lost SSE connection. A
reconnect starts with an authenticated subscription and rechecks durable
history. Pending reconciliation is bounded and an unconfirmed exit is
reported through Build's uncertain receipt state. A consumed message keeps
its seen receipt if OpenCode becomes inactive and history never supplies a
terminal outcome. The eight-second grace period starts when an inactive
session has a consumed input and resets when execution resumes.

A Stop generation travels with each queued turn. Stop cancels older
generations, so the next prompt in a warm steering request is admitted
after the interruption. A recovered compaction uses the exact completed
native record to reset context and settle its boundary. Recovery projects
that completion without replaying tool output.

SSE carries live text, tool lifecycle, compaction and retry activity.
Execution notifications wake reconciliation. The session log supplies the
terminal outcome, including the status of a manual compaction, and recovers
activity and context after dropped events. Tool names and outcomes are
shown without retaining tool arguments or output. Native diff counts point
to Build's ordinary checkout Changes surface. Native child activity is
reconciled from the paginated worktree session list and the current active
sessions. Only a same-directory descendant of the verified Build session
can appear in the panel or be interrupted by its Stop action. A running
native child keeps the agent working with its own turn closed. Children
created through Build keep their own roster rows. After a restart, a child
with a recorded start and no terminal outcome enters failed history once a
fresh active read confirms it is idle. A child that never started stays
queued, and an absent end time leaves duration unset. Ordinary permission
requests follow the transport's one-time policy, and only the parent gets
Build's MCP capability. The adapter cancels unsupported forms and reports
the stopped turn. Provider error text stays private to OpenCode. Build
reports typed authentication and limit failures and uses structured reset
times when present.

#### Private Pi RPC transport (#2066)

The adapter qualifies the resolved Pi command with an isolated
version check. Pi 1.4.0 or a newer stable 1.x release must answer the commands
for state, models, thinking levels and native MCP. The bridge places the
ephemeral `--mode rpc` process in the agents slice where systemd is available.
Its supervisor inherits the RPC stdin pipe as a lease. When it closes, Linux
reaps Pi and its detached descendants. macOS uses the group policy above. A bounded reader
splits stdout at LF and correlates command replies by ID. Streaming events have
a separate bounded queue. Pi stderr and native error strings stay private.

The launch passes a temporary TypeScript extension with an explicit
`registerMcpServer("build", ...)` registration and direct exposure. Pi applies
its own project trust and MCP configuration. The bridge requires the active
Build tool namespace and the connection from the launcher's own proxy.
Native status can identify a conflicting registration after a failed
readiness check. The reader handles the private readiness notice and leaves
other startup events in the bounded event queue for the session adapter.
The extension and Unix socket are private launch files. User and project MCP files are read by Pi under its normal rules.
The scoped Build server runs in its own child with the existing conversation
owner, surface and MCP token. Pi receives the proxy endpoint, and the token
stays in the Build server. The bridge verifies the connecting executable and
its process ancestry. A replacement connection gets its own scoped child.
The supervisor removes its launch files on exit.

Private discovery projects `get_available_models` into the shared catalog.
It retains exact provider/model IDs, applies the selected model's thinking
map, and reads typed auth status with `auth check --json --no-refresh`.
The native list can omit models, so an absent ID stays unresolved. Live
selection checks the model's levels at an idle boundary and confirms the
native result. The RPC setters keep global defaults intact.

#### Pi RPC sessions (#2067, #2141, #2070, #984)

Build registers `pi_rpc` as Pi. Existing terminal sessions keep their
original `pi` carrier. For a new agent, a saved `pi` preference selects
`pi_rpc` only when the device offers it. Otherwise Pi appears unavailable
with a reason. Build never falls back to a terminal for this choice.

The supervisor spawns the checked native file directly or invokes the
checked Node executable with Pi's absolute entry file as its first argument.
The same pair is used for version checks, catalog, auth and sessions.
No shell sits between supervisor and Pi. For either launch, the proxy
executable must match Build and the proxy's grandparent must be this
session's supervisor.

The isolated Pi test route still requires the testing feature,
`BUILD_TEST_ENABLE_PI_RPC=1`, `PI_OFFLINE=1`, an absolute `BUILD_TEST_PI`
and a temporary Dev home containing bridge state. Its special schema is
confined to that Pi session's scoped MCP server. Installed Linux and macOS bridges
offer qualified Pi RPC to authenticated Coding and Project sessions.
A child created through those tools is a Build
roster agent with a `created_by` link. Pi's supported RPC stream describes
the current session and its tool calls, so it supplies no native child rows.

The session adapter seeds Pi's native session header before opening a
conversation so even an idle restart can resume it. A private identity record
binds the exact path and native ID to the Build agent, conversation, thread and
working directory. On resume the adapter checks both files and the state Pi
returns. Missing or mismatched storage refuses the resume. The supervisor
owns the session directory lock through process-tree cleanup.

Build saves the verified native ID before it registers the live child. When
the agent and its conversation have different owners, the canonical thread
saves a pending opening, then the addressed agent saves the ID. Build adds
the session and run start events after both writes succeed. A retry uses the
pending opening's exact ID without adding a start event for the failed attempt.
Conversation reset removes the pending opening along with the old history.

One event consumer drains Pi during command replies. `started` and `queued`
are command receipts. Matching user-message events or `handled` confirm
consumption. The session waits for `agent_settled` across native retries, and
fences ambiguous prompt delivery with a private operation journal. Stop
clears Pi's queue before aborting. Selection and thinking changes are applied
only at idle boundaries and confirmed from native state. Context, compaction,
tool and narration events feed Build chat, and file modifications appear in
the Git-backed Changes view.

The RPC reader declines unsupported blocking extension dialogs with Pi's
original ID, including events emitted before the first state reply. The
session reports the refusal in chat and leaves project trust to Pi. Provider
failures carry bounded guidance and usage-limit reset times when available.
A listed model that the provider rejects stays visible and selected, with a
warning for that agent and exact model in the composer picker.
When Pi cannot activate the exact model before accepting a turn, Build
keeps the selection and records a definite delivery failure. The guidance
offers signing in to the provider in Pi or choosing an available model.
For a live session, the worker sends a refusal receipt before dispatch.
Build commits that receipt and the failed message together, including when
the refusal reaches Build before the delivery runner records its handoff.

### Messages to agents

A post owns its acceptance receipt and any secret binding through the same
transaction as the roster save. A synchronous queue checkpoint marks the
immediate and settling turns of one operation. Refusal discards that
operation's tentative turns, preserving work from nested calls and retries
that already received delivery tickets. A checkpoint ends before unlocking.
A detached post keeps its delivery private until the save succeeds.

Delivery discovers candidates, reserves the records, conversations and agents
it needs, then checks coverage before removing a turn. It issues the ticket
under that same guard. The ticket covers the handoff to the provider, which
runs after the guard and reservation are released. Unresolved targets and
shared maintenance work retain exclusive Device.

The local MCP socket wakes a background delivery drain after a tool result is
ready. A bounded queue coalesces these wakes and retains update admission for
accepted work. An unrelated recipient waiting for its scope can continue to wait
while the socket returns the tool result.

A workspace created with a missing or whitespace-only name gets a placeholder
label using the first eight characters of its id and retains a defaulted
`waiting_for_name` flag in its manifest (schema remains 26). Named,
agent-created and adopted workspaces do not wait. Blank workspace creation
intents under distinct operation IDs do not conflict; retries under the same
ID retain the journal's existing identity checks. Private creation writes the
ordinary pending-workspace marker before materialization, so each Git source
registration uses its workspace-qualified name before the manifest exists.
The wizard keeps the derived environment-target project name separate from
the workspace's optional name and omits a blank workspace name on every path.

The first delivered coding turn claims the workspace naming request once
across its agents in memory. Claim and release perform no disk I/O. No turn
waits because a workspace is unnamed. A still-unnamed workspace is asked again
after a bridge restart, recovering a crash between claim and send. A pre-send
delivery bookkeeping error or rejected provider write releases the claim.
Textless turns with no naming request leave unread legacy messages waiting.
A successful rename clears both the persisted wait and the memory claim. `messages/workspace_name.md` asks for 2–4 words and carries
`BuildTool::SetWorkspaceName` so on-demand harnesses load the tool. It composes
with the agent-name note. Provider commands remain bare and project
coordinators are exempt.

Everything Build says into an agent's conversation goes through
`bridge/src/agent_message/`. A message is a `MessageKind` (a delivery, a
thread nudge, a task notice, a restart, a usage-limit resume, a compaction, a
provider command the user typed, …), a body, and typed attachments.
`ComposedMessage::framed_for(harness)` turns it into the text one harness is
handed. Four `Harness` methods have no default, so a new harness does not
compile until it answers all of them, and each terminal harness's `framing`
names every kind, so a new kind does not compile until each has decided on it:

- `framing(kind)`: `WithAttachments`, or `Bare` for a command the CLI parses
  as typed (`/clear`, Claude's `/compact`, the compaction command);
- `wrap_attachment(text)`: how Build's instructions are marked apart from the
  user's words. Claude and adk use `<system-reminder>`; Codex, the app server
  and Pi use `<build_instructions>`;
- `build_tool_name(tool)`: a `BuildTool` as the model sees it,
  `mcp__build__<tool>` everywhere but Pi, whose extension registers the bare
  name;
- `tool_loading()`: `ToolSearch` on Claude and adk, whose Build tools wait
  behind tool search, `Loaded` elsewhere.

Attachments are short. A **reply** attachment names where the message is
answered, chosen from where the speaker spoke (`OperationPayload::turn_attachments`
in `bridge/src/operation.rs`): the user in the thread → `post_thread_message`,
a task comment → `comment_task`, another agent → `message_agent`. A **tool
hint** names the other Build tools the words ask for; on a `ToolSearch`
harness it says to load them with `ToolSearch select:`, and elsewhere it adds
nothing. Attachments ride in the turn's text after the body: no harness has a
per-turn system channel, and the app server's receipts match the echoed text,
so the transport and the wire are untouched.

**Recordings.** A voice message is an ordinary audio attachment, on a thread
post or a task comment. `turn_attachments` also collects the audio files of the
messages a turn delivers, and `deliver` puts them on `Turn::audio` when
`installed::listens` answers true for the turn's model. Only audio up to 5 MiB is eligible. Larger files travel by path. That takes both a
harness whose `delivers_recordings()` is true and the installed CLI listing the
model with audio input. Only the Codex app server passes recordings on, as
`localAudio` input beside the text on `turn/start` and `turn/steer`. Build's
Claude, Codex terminal and Pi connections pass text only. That says nothing
about what those models can do. The text is the first input and names every
file, so the echo receipts keep matching.

A **voice message** is a file the SPA's recorder made, in the user's own message
or task comment. Both sides know one by the recorder's exact timestamped name
and the ending that goes with its type (`bridge/src/voice_message.rs`,
`isVoiceMessage` in `spa/src/core/voiceRecorder.js`), and share the cases in
`fixtures/voice/recorder-files.json`. It is heard or not handed over
at all; its name alone is never delivered in its place. Other audio, and files
from agents, still go by name where they cannot be heard. The rule is applied
when a post or comment arrives and again as a turn is handed over
(`delivery/voice.rs`), because the model may have changed in between:

- A chat post is refused with its reason and kept as a failed message with its
  files. A running turn is not interrupted.
- A task comment is refused before it is saved. If it was saved already, its
  notice stays queued for the agent it was written to, Build says so once on the
  task, and a change to that agent's model tries again
  (`tracker/held_recordings.rs`). Reassigning the task never moves it. Other
  messages go on without it.
- A handoff that was started but never confirmed becomes `uncertain` and is
  never repeated. For a task comment Build says so once on the task. A task comment's recordings go only with
the notice of the agent the comment is for: its addressee, or the holder when it
has none. Watchers get the line alone. A comment may consist of files with no
words; one with neither words, files nor secrets is refused.

Where a machine turns recordings into text, the app sends the text as an
ordinary message and the recording goes nowhere: these rules never see it. See
[Transcription](#transcription).

Stored thread bodies (tracker, dependency and runtime notices) name tools
bare, because they are thread content any harness may later read; the
harness-exact name travels on the attachment of the turn that delivers them.
A standalone dependency notice composes as `DependencyNotice`. Its task
envelope identifies the task, and the delivery attaches the `get_task` tool
hint for harnesses that load tools on demand. The delivery omits the reply
attachment and task hand-off note. Classification checks for an operation ID
starting with `task-dependency-notice-`, a task envelope, an absent sender,
and the `Task #` opening. These fields also identify notices in receipts saved
before the fix.
The nudge that sends an agent to its unread thread
(`new_thread_messages_prompt(provider)`, `TurnText::reading_unread`) is
rendered for the harness that will hear it. A turn's kind is a provider
command in the thread it reads, else the kind its own text was rendered as
(the idle-workspaces digest, #958), else the thread's delivery
(`turn_kind` in `bridge/src/app/runtime/delivery/preflight.rs`).

A task notice's words can differ per recipient for the same write: a user
comment reads in full to the agent it is for and as not-for-you to the other
trackers ("Tracking" under [MCP tools](#mcp-tools)). Sub-task bookkeeping on a parent
(`subtask_added`, `subtask_finished`) tells no one; the parent's agent hears
only "all required sub-tasks of #N are done".

The words live in `bridge/templates/messages/`, beside the role prompts, as
`MESSAGE_*` constants in `bridge/src/templates.rs` filled by
`templates::fill`: one pass, a value is never rescanned, an unknown
`{placeholder}` is kept as written. Code does not `format!` text an agent
reads. Each harness's exact bytes for each scenario are pinned in
`bridge/src/agent_message/golden/<harness>/`; regenerate them with
`UPDATE_GOLDENS=1` only for a deliberate change, and review the diff.

### Transcription

A machine can turn a recording into text for the message field (#556). It takes
recordings only while its own switch is on: when (`off`, the default, `when_needed` for a model that cannot take
audio, or `always`), and by what. Which machine the app asks is each browser's
choice, `chosenTranscription.js` (#673). The code is `bridge/src/transcription/`; the
wire is `bridge/src/api/v1/transcription.rs`, and `transcription_engine.rs`
beside it for the engine below.

`Transcriber` in `mod.rs` is the plug-in point: a checked WAV recording in, text
or a `TranscribeError` out. Dropping its future releases the resources Build
controls.
To add one, give it a `TranscriberKind`, its settings in `config.rs`, its arm in
`TranscriptionService::transcriber`, and its entry in `TRANSCRIBERS` in
`spa/src/core/transcriptionPanel.js`. There are three:

- **Server** (`server.rs`) posts to `<base>/v1/audio/transcriptions`, the shape
  OpenAI and most local servers share. It follows no redirect and uses no proxy,
  so the key and the audio reach the chosen address or nothing.
- **Command** (`command.rs`) runs a program by its full path, never through a
  shell, with the path of a temporary WAV file in place of `{audio}` or last. It
  prints the text. `process.rs` gives it a short environment and a new session.
  Build discards stderr and signals the original process group on exit, at a
  limit or on cancellation, before reaping the leader. On Linux x86-64 and
  arm64, `process_group.rs` installs the same inherited seccomp filter as
  webhook scripts. It denies `setsid` and `setpgid`, and `no_new_privs`
  prevents elevation via sudo or setuid executables. Setup failure aborts the
  launch. On macOS and other Linux architectures there is no filter. A helper
  that changes group or session can survive. Build never searches for stray
  PIDs. Work delegated to another service is outside the group on all systems.
- **Built in** (`builtin/`) runs an engine Build downloads when asked (#557):
  sherpa-onnx with the Moonshine Base model, which understands English only. It
  runs as a separate low-priority program through `process.rs` for each batch
  recording or live recognition pass and exits afterwards. The pinned engine
  does not need detached helpers. It uses ordinary process-group cleanup and
  keeps the fast spawn path for live previews. It opens no port, and nothing
  of it is linked into the bridge.

For whole recordings, `audio.rs` admits exactly one format, 16 kHz mono 16-bit WAV with a plain
header, up to 5 MiB independently of file transfers. The app makes it, so the bridge has no
audio decoder.

`service.rs` runs each transcription as a job, since one can outlast any
request: `transcription.start` answers a `job_id`, `.status` where it stands and
`.cancel` stops it. A job without audio transcribes a second of silence, which is
how the settings are tested, even while transcription is off. Two run at once,
each for at most 120 seconds. A finished job is kept five minutes, in memory
only. A failure is a job state with a `code` and a sentence for the user.

`config.rs` keeps the settings in `transcription.json` in Build's state folder,
readable by its owner alone. The server key goes in and is never answered: a
client is told `key_set`. It needs `https`, or a server on the machine itself,
and it is dropped when the address changes to another origin.
`transcription.configure`, `.start` and `.cancel` are writes, so they need the
`bridge:write` scope like `settings.set`. None of the five is an ack-confirmed
method, so no audio or key enters the write journal.

**The built-in engine.** `release.rs` fixes the addresses, sizes and SHA-256 of
one engine and one model per platform. An install names only the release its
person was shown. `install.rs` downloads over HTTPS into a staging folder,
refuses anything that misses its digest before it is unpacked, takes only the
program and its library out of the archive, transcribes a short clip, and then
renames the folder into `transcription-engine/` in Build's state folder. The clip
is the only check that the prebuilt program runs on this machine, so a failure
there removes the install and says why. A download that has changed says so and
points at the other two transcribers. To move to another engine or model, change
`release.rs` with a new release id: the old folder stops counting as installed
and the next install replaces it.

The model takes at most 20 seconds at a time and drops or repeats words beyond
that. `split.rs` therefore cuts a recording at its quietest points, and
`engine.rs` ends each piece with half a second of silence, without which a piece
cut mid-word can make the model repeat itself. All pieces go to one process.

The model often hears nothing in a piece that opens with more than half a second
of quiet, though quiet later on does no harm. An opening that is plainly quiet is
therefore transcribed as a part of its own, so no sound is dropped. When the
opening is unclear (a click, a noisy room), the piece is sent whole, and only if
nothing is heard is it cut where speech most likely starts and sent once more.
On both passes, before joining a piece's answers, Build checks empty parts
against the same speech threshold as the whole recording. If one part has
words and another has detected speech but no words, the recording fails.
An entirely empty piece with detected speech still fails after any retry,
as does excessive repetition. A short or quiet word can escape detection.
The other two transcribers get the recording untouched, as each engine has its
own weak spots.

**Live dictation (#689).** Only the enabled built-in transcriber accepts
`transcription.live_start`. All four calls in `api/v1/transcription_live.rs`
require write scope, bypass the write journal and travel over the device's
existing encrypted session. The returned random session ID belongs to that
Opening. A different Opening cannot append, read or cancel it.

`live_append` takes consecutive zero-based chunks of base64 little-endian
16 kHz mono PCM16. The browser sends 250 ms at a time. Admission in
`transcription/service/live/input.rs` limits each chunk to one second, the
recording to 150 seconds, the rate to eight chunks per second with a burst
of eight, the lead over real time to two seconds and the queue to eight.
Only the last append (`finish`) may be empty. Each response carries the
latest settled text, its end offset in samples and a replaceable preview. The worker coalesces audio
received during recognition. It never waits for the engine under the app lock.

`live/window.rs` previews the open phrase after 750 ms of new audio with
speech. Half a second of quiet settles it, keeping half the pause on each
side. At eight seconds without a pause, the cut falls in the quietest
200 ms of the last two seconds. Each pass uses the same installed Moonshine,
process group and private scratch folder rules as a whole recording.
Settled text only grows. Combined text is limited to 64 KiB.

`live_status` polls until `done` and consumes the terminal result. Polls
are limited to 16 per second. The worker shares the two running slots with
batch jobs and releases its slot before retaining the result for up to ten
seconds. At most 32 live entries are held. `live_cancel`, closing the Opening,
losing the service, a ten-second idle or decode timeout and a three-minute
lifetime all drop in-flight recognition and end its process group.

### Conversation resets

Reset locks only the conversation's members. The claim reserves
`roster_set(delivery_owners(entity, agent))`: the canonical record, the
conversation and every member agent, aliases included. A plan member reserves
its roster like a run member. Under that grant, the `conversation.reset` route
checks that no plan in the roster has a linked implementation (one that can
move the plan's location); a linked plan gives the grant back, takes exclusive
Device and runs the routed admission checks again. The deferred outcome
carries a `ResetScope` (conversation, canonical owner, member IDs), and the
claim is released before the retirement work. Settlement re-reserves, through
`reserve_published`, the union of the live members and each carried member's
current chain, so an alias that has moved since the claim is still covered,
and applies the same linked-plan check. Unknown ownership, a linked plan or a
set that does not settle within the retry budget falls back to exclusive
Device. Before any mutation, `guard_reset_members` compares the live member
IDs with the carried ones and refuses the reset if an agent joined or left the
conversation in the unlocked interval; the held turns are then restored. An
unrelated conversation proceeds throughout.

A workspace removal can run its filesystem phase while its conversation
members are still registered. A reset can be admitted in that window using
the live roster. If removal retires the conversation or an alias before the
reset commits, settlement refuses because the generation or members changed.
If reset commits first, the removal can still retire the reset conversation.

The retirement job claims a filesystem footprint of paths, not the device:
the members' attachment homes, each harness's
`conversation_artifact_roots` for the members' current and lineage providers
(Claude `.claude/projects`, Codex `.codex/sessions`, Pi's sessions directory),
and the parent directory of every artifact a retired tab names, because
cleanup stages each artifact beside itself. An unrelated checkout removal
proceeds while the reset holds those paths. A new removal that overlaps the
reset's footprint is refused as busy. An empty footprint is correct only when
the reset touches nothing outside the store.

The conversation fence is a `ResetFence` held by the reset request. Taking it
marks the conversation resetting in the MCP read authority, which admission
(`guard_conversation_reservation`) and delivery read; dropping it clears the
mark. The claim takes it after the scope and in-flight checks pass, a refused
claim takes none and so cannot lift another reset's fence, and settlement
drops it only after the complete commit or failure restoration. A job dropped
without settling lifts its fence too. The pending turn and in-flight ticket
checks include aliases. A stale completion cannot install authority for the
replacement generation.

An agent is a durable identity; its harness process and transcript are
replaceable. `conversation.reset` keeps the agent ID, canonical conversation
binding, name, roster position, workspace membership, task assignments and
trackers. It gives the conversation a new `Thread.id`, exposed as `thread_id`
on the agent digest and thread responses, and advances the canonical thread's
`thread_generation_revision`. Aliases share that revision; their independent
model-choice revisions do not order conversation generations. The generation
separates a fresh empty conversation from its predecessor even when both have
the same agent address and the replacement's sequence counter starts at zero.

Reset removes the old transcript, session lineage, revisions, operation
payloads, attachments, readings, compaction state and conversation summaries.
It stops every process bound to that conversation and retires their queued
work and MCP capabilities. An established running turn is stopped and reaped;
already admitted sends settle outside the app lock before history is replaced.
An unadopted spawn or delivery handoff is refused retryably. Reads remain
available during retirement, while conversation mutations are refused.
MCP admission captures the source thread generation. Done reports and agent
writes validate it under the mutation lock. Independent read capabilities also
retain the issued source generation and validate it against saved addressing
and private runtime authority. The runtime reset
reservation remains active through complete commit or failure restoration.
Saved addressing, thread admission and task overlays publish every affected
alias in one metadata batch. Source/roster guards consult the reservation;
router history targets may read the complete old committed history during
retirement, with their frozen binding/thread fence rejecting a replacement at
completion. Deferred task handoffs retain the source generation until
settlement. A late callback or a request carrying the old generation cannot
restore the cleared content.
A new project-agent session uses the ordinary fresh-start scaffolding and
standing instruction templates.
After the first reset, conversation mutations require the current `thread_id`;
an older client that omits it receives a refusal rather than recreating a
retired payload. Internal service wake-ups capture the current generation
when new work is accepted under the app lock. Restart rosters retain the
canonical generation observed before disk and filesystem checks, so an old
roster cannot wake a cleared conversation. Initial-generation omissions and
ordinary reads retain their existing compatibility behavior.

The browser's conversation menu offers **Clear conversation** only when the
cached capability says that device supports `conversation.reset`. The
confirmation leads to the existing harness/model/effort chooser, prefilled
with the agent's settings. The final **Clear and start fresh** action sends
one reset; cancelling the chooser keeps the conversation. Detail and compact
settings are retained, and the empty conversation opens in the same place.

### MCP tools

While webhooks are offered (the bridge's `WEBHOOKS_ENABLED` rollout switch,
on since delivery was wired in #1520), Coding and Project sessions list `create_webhook`
(`label`, absolute `script`) and `delete_webhook` (`hook_id`); otherwise both
are unknown tools and the bridge refuses them too. The project and the target
agent come from the calling session's binding, never from an argument. Create
pins the script (`#!`, at most 256 KiB), reserves the hook by label so a retry
after a lost reply recovers the same one, and replies with the hook id,
endpoint and header name only: the hosted registration secret is discarded,
and the user gets a credential once from Settings, Webhooks. Delete reaches
only the caller's own hooks under the fixed operation `agent-delete-<hook_id>`,
so a retry replays. Hosted calls run off the app lock as deferred work.
Removing an agent, or forgetting its whole run, marks its hooks
`target_missing` whether or not webhooks are offered.

With wire 3.46 or later, an agent's local producer feeds
`buildctl --env <channel> secrets stage-task` via stdin. Staging and status
use the private runtime socket. The agent passes the resulting staged ID and
draft metadata to the authorized tracker tool over the separately authenticated
MCP session. Discovery controls what a compatible adapter can show and send.

On a capable Coding or Project session, `attach_task_secrets` takes an existing
task ID, new stages for its body, the ordered IDs observed on that body, and the
draft and operation UUIDs. The FULL writer compares the reference set, keeps
the current body and existing attachments, and advances the task revision.
The reply contains the task ID, task number, and frozen attachment descriptors.
An exact retry returns that receipt. The device user retains authority to revoke
Project grants, including agent attachments.

Coding agents have `set_workspace_name`, taking only `name`, for their own
workspace when its creator left the name blank. It collapses whitespace and
refuses empty labels, labels over 80 bytes, callers outside a workspace, and
workspaces already named. It prefers the unnamed row selected for the naming
request when several workspace rows share a root, then falls back to ordinary
conversation ownership. It uses the ordinary `workspace.rename` path, with
its busy checks and board-list notification, changing only the label and
clearing the wait. A client rename clears that wait too, so an agent cannot
overwrite the person's choice. This is an ordinary mutating control turn,
like `set_name`; no provider or external work runs under a new lock scope.


Review tools expose one workspace flow: `open_review`, `cancel_review_opening`, `push_review`,
`update_review_base`, `merge_review`, `close_review`, `reopen_review`,
`refresh_review` and `retry_review_delivery`. Shared `get_review` and `read_review`
read both current and legacy reviews. Legacy snapshot creation, selected Git
actions and legacy completion have no agent tool; the user retains the explicit
Close legacy review UI backed by its compatibility RPC.

Each agent gets Build's MCP server as `build-bridge mcp --task <owner>`.
`DoneServer` in `bridge/src/mcp.rs` speaks newline-delimited JSON-RPC over stdio
and forwards each call to the daemon's Unix socket (`BRIDGE_MCP_SOCKET`, default
`<worktrees>/build-bridge-mcp.sock`). The daemon side is `spawn_done_socket` and
the handlers in `bridge/src/app/mcp.rs`.

The stdio adapter's `mcp/client.rs` sends an action once and keeps its connection
and partial response through socket read timeouts. An absolute five-minute reply
budget bounds the wait; reaching it reports that the call may have been applied
and must be checked before retrying. It never automatically resends an action.
Pi's owned stdio wrapper allows 310 seconds for `tools/call`, so the Rust
adapter's five-minute result can arrive first. It queues tool calls locally and
starts each deadline when that call is dispatched, after the previous call's
reply; time waiting behind another call does not consume the active-call budget.
Its existing 30-second initialization and tool-discovery deadlines remain
unchanged. If the outer
tool-call deadline fires, it also warns to check the outcome before retrying.
An authenticated action the daemon cannot parse gets an explicit error response,
so a newer adapter's unsupported action does not wait for the reply deadline.

On each `tools/list`, the stdio adapter asks the live daemon whether that
session has `tasks.secretAttachments`. The private discovery frame carries its
usual MCP owner and token. The daemon checks the issued conversation generation,
current project binding and persisted surface. A short, bounded negotiation
requires an affirmative response for the adapter's surface. Old peers, refused
or malformed replies, and an unavailable socket select the legacy inventory.
Router sessions have no task-secret capability.

The workspace and project agent creation tools negotiate OpenCode and Pi RPC
independently through `agents.create.opencode` and `agents.create.pi_rpc` on
the same authenticated discovery path. An installed Linux or macOS bridge
advertises each eligible harness while its catalog
is loading. When either is offered, both creation schemas accept string
effort values. Use `list_harnesses` to get the exact provider/model IDs and
their OpenCode variants or Pi thinking levels.

| Qualified installations | Dynamic choices in each creation schema | Effort field |
| --- | --- | --- |
| Neither | None | Legacy enumerated values |
| OpenCode only | OpenCode (`opencode`) | String |
| Pi only | Pi (`pi_rpc`) | String |
| Both | OpenCode and Pi | String |

Before either tool creates a conversation or changes a roster, the daemon
resolves the requested role or default, checks current device admission and
validates explicit dynamic choices against the current catalog. Cached
schemas cannot authorize a disabled harness or an effort for the wrong
model or harness. Listed available models in a partial catalog are usable.
An absent model stays unconfirmed until a complete catalog can settle it.
The saved worker uses the admitted choice, and a newly created coordinator
uses its own project setting. The legacy catalog retains `pi`, `claude` and
`codex` for compatibility. Creation tools and `list_harnesses` offer the
native providers.

A protected action requires fresh discovery before the adapter sends it. The
receiving daemon checks the current session and its allowed surface under the
app guard before dispatching the action. Discovery replies travel only as
answers to discovery requests. They grant no authority when supplied with an
action. Discovery and action or completion report fields cannot share a frame.
The shared task-secret switch remains closed during A0.

MCP control-frame slow logs account for semaphore admission (`permit_wait`) and
blocking pool scheduling (`pool_wait`). These fields appear only when measured;
ordinary RPC frames omit them. Both MCP and ordinary RPC dispatch measure every
app-lock acquisition (`lock_wait`), including the update-admission check.
Reacquiring a turn after deferred work is included in the permit wait; the
deferred work itself is not pool queue time.

The two control turns continue to bound mutation work. MCP task, roster, list,
history and review reads on an exact allowlist use a service captured during
listener setup and take neither a writer turn nor the app mutex. Malformed
actions and done reports retain their existing routing. Private immutable
capability state publishes token installation, rotation, revocation and router
incarnations immediately. Token bytes authenticate before issuer data is used;
coding capabilities bind to the validated issued owner, agent, canonical
conversation and thread generation. Project scope and tool surface follow
current committed policy rather than becoming lifetime token entitlements.

Saved immutable addressing retains roster order, canonical bindings, thread
identity and persisted pin/name policy. Failed saves cannot admit candidate
identities; temporarily borrowed owners retain their saved records. Roster and
list reads use accepted producer fragments and scope/selection metadata, with
roster target stamps taken from the captured payload itself. Read preparation and final
validation compare those targets with saved addresses and current authority;
changed bindings, generations, selections or project paths refuse the captured
request instead of retargeting it. No request initializes producers, probes
workspace paths or drains deferred writer work.

SQL reads use the shared asynchronous reader pool and one transaction across
related rows. Listeners and service clones share quotas on the eight-reader
pool. MCP task lists can borrow up to four readers, and each other MCP SQL
type can borrow up to two. Task lists and details, conversation reads and
searches, and both review reads share an additional seven-reader cap. A call
acquires its type permit, then any combined permit, then a connection. This
keeps excess callers outside the pool and leaves at least one connection
outside heavy MCP use, regardless of the mix. Comment and dependent lookups
bypass the combined cap. SQL-free reads enter neither queue. The connection
and its permits stay with the SQL job through cancellation and are released
before external I/O. Admission and work take no app lock.
Snapshot materialization and the exact harness catalogue resolver
run off-lock. The catalogue combines accepted default/ordered-role settings
with the existing CLI readings service, preserving TTL/executable refresh and
hidden-model startability without a new catalogue cache or publisher-side
executable probes. Review work releases SQL capacity before external I/O and
retains its observation fences. Final checks reload immutable capability,
address and accepted scope metadata; comment-name decoration uses saved policy.
The update-admission lease survives caller cancellation until blocking work
finishes, and responses retain their ordinary shape. Calls on one socket remain
ordered; independent sockets read while mutation turns or the app mutex are
occupied.

MCP `list_tasks` returns at most 20 full task rows, defaulting to 20. Its
optional `limit` accepts 1–20; `cursor` continues the same state/status/label
filter. The reply is `{project_id, tasks, user_session, next_cursor?}`.
Only an absent `next_cursor` ends the walk: a filtered page may be empty.
The existing store/project/filter-scoped cursor seeks below an immutable task
number, in descending order, so editing a task does not move it between pages.
Selection and the cursor probe precede timeline, identity and summary hydration.
`get_task` retains the complete task and timeline. It batches frozen
attachment descriptors by body and comment inside the authorized project
snapshot. `read_comment` returns that comment's descriptors in the same
scope. Agents retrieve eligible values separately with
`buildctl --env <channel> secrets get --id <secret_id>`.
This MCP paging contract
does not change the SPA's separate `tasks.list` RPC or its 100-row page requests.
Router `list_work` selects its compact fields directly from the accepted shared
board fragments, without materializing the full board first.

The tools an agent sees depend on its surface (`McpSurface`: `Coding`, `Router`,
`Project`), which a project's agents take from their persisted purpose (see
A project's agents below). Each action is a `BridgeAction` variant. The tool lists are
`coding_tools()`, `router_tools()`, `project_tools()`, `workspace_tools()` and
`task_tools()`. They cover conversation tools (`post_thread_message`,
`message_agent`, `set_topic`, `compact_self`, …; compaction in
`bridge/src/mcp/compaction.rs`), workspace tools (`create_workspace`,
`add_workspace_agent`, `list_project_agents`, `add_project_agent`, …) and the
tracker (`get_task`, `comment_task`, `move_task`, `label_task`, …).

The Project Builder can call `set_agent_model` with an `agent_id`, an exact
model ID from that agent's installed harness catalogue, and optional `effort`.
It reaches the same agents as `compact_agent` and saves with the same
`set_agent_model_choice` path as the composer's model picker. The reply reports
whether the session was between turns or the change is deferred. The next turn
admitted with the saved choice applies it through ordinary delivery. Turns
already admitted retain their frozen choice. The SPA reads the saved choice
and the active model from the existing agent digest.

Codex app-server applies model and effort on `turn/start`. Claude ADK sends
`set_model` before the next prompt. A non-interrupting delivery with a changed
ADK choice waits for the open parent turn to close, even if it leaves background
tasks running. Omitting effort keeps the selection. Claude ADK keeps the launch
effort on models that use it and supports model-only changes to models without
effort settings.
Claude TUI, Codex TUI and Pi have no structured live model-change path in
Build. The tool refuses stopped sessions and choices that would require
reopening the live session, including an incompatible launch-time compaction
policy.

Only the Project surface exposes `list_project_sources`, `add_environment_source` and
`remove_environment_source`, alongside `add_project_source` and
`remove_project_source`. Environment tools resolve the calling agent's bound
project and then its environment; they accept no project or environment
selector. `list_project_sources` reads the environment references followed by
this project's added references from the accepted `environment.list` and
`project.list` fragments in one immutable read view, returning
id, path and scope for each. It works without workspaces and never derives its
inventory from a workspace's cut-time directories or probes the filesystem.
Its real MCP requests use the independent read lane, including session,
purpose and bound-project validation, without writer permits or the app mutex.
The add/remove tools reuse the client environment-source operations and their path,
remote, membership and removal checks. Environment sources apply to every
project in the environment; project source tools change only that project's
added folders and therefore its divergence. Existing workspace directories
stay as cut. Coding agents, including project workers, cannot call these
source-membership tools, even through a direct action frame.

`post_thread_message` and `message_agent` accept optional `attachments` entries
with `path` and optional `name` (#696). They share the task tools' file intake
in `app/tracker/agent_files.rs`: up to ten files of 1 GiB each, of any type
(#380), read as regular nonempty files without following the source leaf
symlink. `app/conversations/attachment_types.rs` types them. An agent's file is
`image/*`, `video/*` or `audio/*` only when its bytes carry that signature. PDF
and UTF-8 text keep their types; HTML, SVG and everything unverified are
`application/octet-stream`, which the SPA draws as a download. The descriptor
keeps the file's own name, while the stored leaf stays sanitized. A user's
upload is still typed by its extension. `thread.attachment` and
`tasks.attachment` answer the verified type for every stored file, except that
SVG keeps `image/svg+xml` so a user's SVG picture still draws. Absolute agent-created paths are allowed by that
existing policy; relative paths must identify an existing stored attachment.
The bridge validates every source before copying bytes into its durable store.
Conversation records and delivery payloads retain the existing
`{path, name, mime, size}` descriptor, and receiving agents get readable copies
through the conversation's normal attachment homes. User-supplied attachment
paths retain their existing storage containment checks.
`thread.attachment` bounds both default and explicit reads to 5 MiB while
returning the full file size; the existing ranged SPA reader reconstructs
larger agent recordings without exceeding the transport message limit.

The task board's column and assignee carry routine status. Agent prompts and
MCP descriptions tell agents to comment on tasks only for a decision or
finding that changes the plan, a question, a handoff, or the final result with
its evidence. Questions about assigned tasks belong on the task, with
an ask alert only when the answer is the user's call. Agents do not comment
just to say they are still working. The shared task-tools note and conversation
protocol carry this rule; wording tests keep them consistent with the tool
descriptions and assignment prompts.

`bridge/templates/notes/user_ask.md` supplies the same instructions for
user requests to the project and coding role prompts, the cold workspace
protocol, and `comment_task`. An ask is a self-contained comment with an ask
alert. For hands-on work, the agent also assigns the task or
the relevant sub-task to the user. A thread message reported as Waiting links
to the task that carries the ask.

The coordinator, project workers, and coding agents share
`bridge/templates/notes/agent_placement.md`. A cold workspace delivery also
carries it. Use a new workspace for
work that changes files and needs its own branch. Use an agent in the existing
workspace to help with its work. Default to a project worker for work that
changes no files. Choose a project worker for edits only when the work calls
for changes in the shared sources.

Don't create a workspace just to review. Tell a project worker assigned to
review to leave the shared sources unchanged and use `get_review` and
`read_review`. For PRs, the latest snapshot shows committed Git work through
the last publish. Uncommitted changes are outside the snapshot. Use the
existing workspace if the reviewer needs to build or run its code or inspect
newer or uncommitted changes. The guidance is carried in prompts and tool
descriptions.

The same task-tools note (`bridge/templates/notes/task_tools.md`) and the `create_task`,
`comment_task`, `assign_task`, `track_task` and `open_review` descriptions say
where a task goes (#1217): one direct ask from the user is one top-level task,
work serving it is a sub-task, non-essential work is `later`, and a step
finished this turn gets no task. They say a user comment on a task an agent
holds is that agent's to answer, and that a task an agent files starts muted.
The Project Builder's prompt adds one top-level task per
ask, with reviews filed under the work they review. Wording only: nothing is
refused for filing elsewhere.

**A project's agents.** A project's conversation owner (the run
`project.ensure_conversation` mints over the project's scratch directory)
holds exactly one pinned coordinator and any number of workers
(`bridge/src/project_roster.rs`, `bridge/src/app/projects/coordinator.rs`).
The owner persists `pinned_agent_id` and each agent its `project_role`; every
one of them still carries the `project-` id prefix, so nothing reads purpose
off the id. The owner is born with its pin; boot and every ensure settle an
older roster (its coordinator, else its primary, becomes the pin, and every
other agent a worker with its id, history and settings) and mint a pin only
where none can be kept, never by roster position. The pin is first in rail
order, so every verb that names no agent reaches it. `agent.remove` and
`run.abandon` refuse the pin and its owner with `conflict`; `agent.add` makes
only workers there. Recovery never retires the owner either. A boot or the
vanished-run sweep that finds the scratch directory gone creates it again
instead of abandoning or archiving the owner. A boot that cannot reach the
project's folder keeps the owner live, recognised by the project path on its
record, so the pin keeps its purpose and refusals. The same owner answers
once the folder is back. Only `project.delete` retires the pin. The coordinator is on the `Project` surface with the
`project_agent` prompt; a worker is on the `Coding` surface with the
`project_worker` prompt (`bridge/templates/project_worker.md`): it starts in
the project's folder and is refused a start while that folder is missing.
Workers can write to the original sources. The coordinator keeps them
read-only. The daemon authorizes every call by the persisted
purpose (`AppState::agent_mcp_surface`). A worker's launch also declares the
coding surface to its MCP server in `BRIDGE_MCP_SURFACE` (codex through its
server `env` and `enabled_tools`), which `McpSurface::launched` only ever
narrows, so a copied value grants nothing.

**Project workers at work** (#533). Both working surfaces carry
`list_project_agents` (the owner's whole roster, the pin first, each with its
`project_role`) and `add_project_agent` (one more worker through `agent.add`,
unwatched unless asked, stamped `created_by`), scoped to the caller's own
project by its binding, so an agent in a named workspace can staff the project
too (`bridge/src/app/projects/agent_tools.rs`, `agent_writes.rs`). Source
administration, reclaim, `compact_agent` and `set_agent_model` stay the pin's. `assign_task` and
`tasks.assign` take `{kind: "new_project_agent", agent_name, …}`: a new worker
on the task's project's owner, handed the task, linking no workspace
(`bridge/src/app/tracker/dispatch.rs`). `tasks.assign` takes the client's
`operation_id`; the delivery is queued under it, and asking again with the
same id validates the saved assignment target, actor, sender and note and
answers its durable delivery state instead of delivering again or making a
second worker (`bridge/src/app/tracker/delivery_acceptance.rs`).
Removing a worker retires its session, token and queued turns alone, and
resetting one replaces its own history and session: siblings and the pin keep
theirs though they share its folder, and the task it held keeps its record. A live worker — a session running, being
started, or owed a queued turn — holds every source of its project:
`project.remove_source` and a folder move through `project.update_source`
refuse with `conflict` naming the workers to stop, and while a move is in
flight no worker starts (`bridge/src/app/projects/source_holds.rs`). Workspace
reclaim never sees the project's owner, and reclaiming or deleting a named
workspace never retires a project worker, even one its agents made.
`project.delete` retires the pin and every worker, revokes their tokens and
queued turns, and removes the project's scratch; its sources stay.

**Project archive (M3.1, #1059).** `project.archive` and
`project.restore` retain the project's identity and all history, persisting
`archived_at` in `config.json`. Project-list publication carries the timestamp,
including archived rows. Archive reports every unfinished/provisioning workspace,
held worker/coordinator session, pending assignment or waiting-on dependency,
Needs-you task and review awaiting a verdict. Nothing is stopped implicitly.
The existing global filesystem-job fence also keeps archive out while deferred
work is active; journaled workspace admission holds that fence until its durable
reservation exists. A configuration failure publishes no archive state.

`app/projects/archive_guard.rs` shares one archived-project refusal across
routed/session RPCs, MCP mutations and final agent spawn reservation. Framed
routing checks archive admission inside its existing routed/session mutation
guards; clock-only snapshots and global presence gain no app-mutex acquisition.
Shell reservation and final registration recheck archive under their existing
guards; pending shell reservations and registered live shells block archive.
The registry retains the reservation's project attribution at registration;
exited shell rows do not block while awaiting cleanup. Removal and replacement
retain project-attributed shell and agent retirement receipts until reaping
completes, separate from the tab list. Archive polls and prunes these receipts
without waiting under the app guard. Each held receipt names the terminal or
agent still exiting in the archive refusal (`conflict`, `retryable: false`).
Agent start checks its addressed owner before resolving or changing the roster.
RPC write classification comes from the effect registry, with project scope
resolved from project, workspace, task or conversation identities; upload calls resolve their
retained scope after owner validation. Reads and screen-attachment bookkeeping
remain available. Restore and project deletion remain allowed. Environment
reference maintenance can still update archived projects' effective sources.
Pending verdict/revision handoffs and unposted failure/dependency notices also
block archive. The background delivery service excludes archived project keys
before each bounded page, including receipt polling and revision failure notices.
Rows, operation identities and retry budgets stay unchanged while suspended;
other projects continue draining. Restore makes the saved rows eligible on the
normal service tick, using the ordinary delivery/supersession/failure policy.
The workspace-admission hold releases its count even if unwinding poisons the
app mutex; its destructor preserves the poison flag and never panics.
Pending dependency-reconciliation markers also block archive; their worker excludes
archived keys before paging and leaves markers/cursors intact until restore.
Review autosync acquires a filesystem admission lease through persistence and
publication; denied tasks retain their queued work and retry deadlines. Reclaim
excludes archived projects during selection, final prune/settle checks and digest
admission, retaining owed work for the first normal sweep after restore.
Idle detection and vanished-run sweeps skip archived owners, including late
sweep settlement. Boot recovery hydrates archived plan/run records without
persisting lifecycle or missing-disk changes. It retains skipped run-recovery
obligations: restore runs the same captured publication/worktree decision off
lock, with per-run mutation/spawn admission and a committed-revision check at
apply. Every ready run is reserved until settlement, including runs waiting for
the eight-job concurrency limit. Branch joins, adoption and agent minting check
the same reservation at their shared mutation boundary. Vanished-run sweeps
defer those runs until recovery settles. A restart
reconstructs obligations from archived records or performs ordinary boot recovery.
Stale restart rosters cannot queue archived agents. Durable provider-failure
notices replay independently on restore; failed checkpoints remain pending and
retry on the restored-recovery service tick, without requiring another restart.
Boot reconstructs notice retry obligations from durable owed checkpoints on
active projects, including after an unsuccessful startup replay. A delivered
terminal notice ends that retry obligation without changing its active flag or
rewriting/waking it on later retry ticks. Restore separately requeues already-written
terminal notices once when their durable native acknowledgement is still unseen;
this pass neither rewrites checkpoints nor enrolls them in notice retries.
Archived boot defers coordinator roster repair until the owner's restore recovery
settles. Archive admission counts settling wakes alongside queued/in-flight work.
Ready owners retain their existing turns until recovery settles, including a hold
at final spawn admission; settlement releases delivery off the app lock.
Usage-limit resets and shared-harness success retain each stopped agent's owed
retry before consuming it when its owner is archived or ready; eligible agents
continue, and the held agent resumes once after admission reopens.
Snapshot refresh preserves archived finished-workspace records until restore.
Journaled environment/project replay resolves archive admission from the saved
project key, while fresh sibling creation remains allowed. Recorded pending
attempts are refused on user retry and excluded by recovery before claim/effects
or retry backoff changes; restore makes them eligible on the normal service tick.
The workspace admission hold spans both retained retries and new reservation
through durable admission. Terminal environment-creation results remain readable.
Configured conversation-item retention applies independently of project archive.
The active wire contract is `API_VERSION` in `bridge/src/api/mod.rs`, now
3.39.0 with the merged M3.3 consumer. Archive/restore are gated by
`projects.archive`; display-name edits by `projects.rename` and
`environments.rename` (the latter also gates environment source/isolation
editing). Those capabilities and method advertisements shipped with the
M3.3 consumer; clients use the advertised capabilities to enable each action.

**Waiting-on tools.** `create_task` accepts `waiting_on`; `link_task` adds
those edges atomically with its ordinary links. A string ID waits for Done.
Choose a `review_approved` edge when the downstream work can start on approval.
This uses the exact review or a unique active review linked to the work.
A confirmed merge preserves release while the work remains open. Task detail
reports `merged` and names the work's assignee for an outstanding Done wait. A closed
or rejected exact PR triggers the prerequisite assessment path. Agents choosing
Done own getting the prerequisite to Done. Agents are told never to make a task
wait on a release or the task tracking it; the bridge does not refuse such a
link. `unlink_task` removes only
waiting-on edges, and `list_task_dependents` pages same-project reverse digests
with an opaque scoped cursor and a maximum of 100 rows. Every endpoint is
validated before a write lands. `assign_task` accepts `retry_deferred_id` alone
to retry the exact current failed intent, retaining its target, note and receipt
identity. The failure writer checks the current generation, readiness and
any committed receipt in the transaction that records the failure. Complete
rechecks the consumed delivery generation, review record and dependencies
in the transaction that moves the task. Assignment while blocked saves
authority without enrolling or waking its holder. Comments still arrive; Complete reminders and automatic
moves exclude blocked or undelivered assignments. A blocked user assignment
is not an assignment-only ask; explicit questions and existing watch/read/
dismissal marks remain effective, and unblock makes the assignment actionable.
An agent holder that records a blocker moves its task back to Ready, which
cancels its delivered assignment, and calls `link_task`. If the task it
returns is blocked, it stops; if not, the prerequisite finished meanwhile, so
it checks how with `get_task`, moves its task back to In progress and
continues. When the task's last
unresolved prerequisite becomes Done or closed, the `unblocked` release
(`bridge/src/app/tracker/delivery_notices.rs`) is its one wake-up: an agent
assignee, or the pinned coordinator for a project-agent assignee, of a Ready
task with no live assignment gets a notice telling it to move the task back
to In progress and continue. A prerequisite closed without Done is named in
it, as in an assignment brief. Releases are per blocked-to-unblocked
transition, so prerequisites clearing in turn wake it once, on the last.
Before delivery takes the app lock, the service screens the next ready
release on a reader (#681): where it stands decides what delivery does with
it. A release on a closed or Done task, or one overtaken by a later recorded
`blocked` or `unblocked` event, is dropped for every audience, even when that
later wait resolves before its own release is reconciled; the release that
ends the later wait wakes the holder once. A screen notes the store's task
write generation (a counter bumped after every commit that touched a task)
before it reads, and the locked step acts on a screened release only if the
counter has not moved; otherwise it leaves the notice and the next step
screens it again off the lock, so a prerequisite reopened after a release was
screened current never lets it through. A release that is still the latest event
while a wait is unresolved again (a prerequisite moved back before
reconciliation) is neither posted nor dropped: the writer holds the notice
(state `waiting`, indexed by task) only after rechecking that standing in its
own transaction, so the hold never races reconciliation. The task's next
reconciliation requeues it. Closing the task or marking it Done reconciles it
too, since it has waits, so its held notices are requeued and delivery then
drops them. If reconciliation records the wait, the release is superseded. If
the wait has already resolved again, no new release is recorded and the held
one wakes the holder. A current release is delivered. Its holder copy needs
the task open, Ready and held by that agent with no live assignment, checked
when the notice is frozen and again before each delivery attempt, saved-message
retries included. A saved message keeps its recipient, conversation and
operation id, but its body is written again when it is sent from the facts
the screen read with the release (prerequisites closed without Done, and
removed prerequisites), so a release held through later changes names a
prerequisite closed without Done since and the locked step runs no SQL for
it. A message saved by an older bridge without its audience is sent once, as
saved. A
holder whose assignment is still waiting is woken by the dispatch instead,
and other trackers' releases stay informational; the holder, resolved through
the coordinator pin for a project-agent assignee, never also gets the
tracker's copy.

**Placement.** Where a task sits is its parent and its `later` flag
(`bridge/src/tracker/placement.rs`; writes in
`bridge/src/app/tracker/placement.rs`). Every entry point — `tasks.create`,
`tasks.update`, MCP `create_task`, `place_task` and `link_task`'s older
`parent_task_id` spelling — parses one `Placement` and applies it through
`apply_placement`, which runs the existing `link_parent` checks (same
project, not itself, no cycle, bounded depth) inside the locked task write
and records one `placed` event (`parent_task_id`, `from_parent_task_id`,
`later`; only what changed). `placed` tells trackers like `linked` and never
counts as unread. A parentless `create_task` from an agent other than the
project's coordinator goes to Later unless it says `later`; the answer names
where the task went (`placed`: `top_level`, `later` or `sub_task`).
Tasks filed before that rule get it once: at boot,
`Store::triage_parentless_into_later` (`bridge/src/store/tracker.rs`, marker
`tracker_triaged_parentless_into_later` in `meta`, beside
`end_tracking_on_finished_tasks`) moves into Later every open, parentless,
required task an agent filed that `Task::is_stray_agent_filing` keeps: not by
the coordinator (a stored pin, or the coordinator role the task recorded in
`identities`), not in progress or in review, not assigned to or watched by
the user, with no unfinished sub-task, and with no unread ask
(`attention_asked` in the query facts). Each gets `later` and one `placed`
event by Build with `by: "triage"`; nothing else changes, `updated_at`
included, so Promote (`later: false`) undoes it.
An alert on a comment follows nothing: the task's level stays as it was. `open_review` with `for_task_id` goes through the same
placement check before anything is reserved (`check_new_child_placement`;
a too-deep chain is refused), and the published review's timeline says
`created` then `placed`.

**Sub-task events and the parent's notice.** Every child row write adds the
parent's events in the same transaction (`bridge/src/store/subtask_events.rs`,
called from `write_tracker_task`, so tools, review merges and dispatch reports
all write them): `subtask_added` (`task_id`, `number`, `later`) when the child
comes to sit under the parent, and `subtask_finished` (`task_id`, `number`,
`outcome`: `done` or `closed`) once per finish. Build is the actor. They are
bookkeeping: not unread, not activity, and no tracker is told. When a
`TaskWrite` moves a required child (not Later, not a review) to Done and the
parent's summary counts then read `required == required_done`, the parent's
agent assignee, if it is not the writer, gets one
`messages/subtasks_required_done.md` notice
(`bridge/src/app/tracker/subtask_notices.rs`). The parent's column stays
manual. A watched child's inbox row carries `parent` (`id`, `number`,
`title`) when the parent is in the same project (`TrackerTaskObservation`).

**Sub-task counts and selectors.** A parent's summary row stores
`subtasks: {required, required_done, later_open, reviews_open, asks_open}`
(absent with no children), computed at write time by one seek down
`tracker_tasks_by_parent` inside the parent's project
(`bridge/src/store/task_summaries/sql.rs` `subtasks`). A review child (one with
`review_summary` or `legacy_review`) counts only in `reviews_open`; a later
child only in `later_open` while open and not Done; a required child closed
short of Done leaves both required numbers; `asks_open` counts children whose
asked Needs-you rule holds. The producer hooks in `maintenance.rs` refresh
the old and new parent on every child write, removal, review attach and
`attention_asked` change. `tasks.get`, whole or `timeline_paged`, adds a
`parent` digest (`id`, `number`, `title`, `status`) when the parent is in the
same project (`task_subtask_digest`); `tasks.list` rows leave it out
(`read::Parent::Omit`). The `top_level` (no parent, not later),
`parent_task_id` (direct children) and `later` (later, open, not Done)
selectors are `placement` membership rows written by
`query_projection::refresh_relations` and matched in `task_query_matches`
with the project key, so `tasks.list` (`summary: true`) and sync scopes
share them, and a parent in another project selects nothing.

**Tracking.** A task's `trackers` are the agents told about each change to it
(`bridge/src/app/tracker/notices.rs`; never the agent that made the change).
A user comment on a task an agent holds is that agent's to answer: the holder
gets the full notice and every other tracker gets the not-for-you words
naming the holder (`comment_addressee`, `recipient_line`). A `reply_to` naming
a current tracker's comment makes it that tracker's instead; a reply to the
user's own comment stays the holder's. The task keeps the comment ID in
`reply_to` and a snapshot of the author and excerpt in `reply_quote` (#693).
The full notice labels the quoted comment and keeps it separate from the
new words. With the task user-held or unassigned,
every tracker gets the full notice. An agent's comment also says who else was
told of it (`app/tracker/comment_audience.rs`): "user notified" when the task's
level lets it through (any comment at `messages`, one with an alert at
`alerts`), and "agents notified" with the other agents this write's notice
goes to, each by the name conversations use, plus its id when two share one.
The line asks the reader not to announce or forward the comment to anyone
notified. It is worked out when the comment is written and adds no notices.
`comment_task` answers its author from the same audience as `already_notified`:
`user`, the `agents` (id and name) and a `summary` that says, when the level
kept the comment from the user, who got it or holds its alert instead.
"Notified" means the notice was accepted for delivery, so an agent whose notice
was refused is left out. An alert the raiser's own unmuted thread announces
counts as notifying the user though the task is muted
(`CommentDelivery::alert_announced`). A repeated call that finds its comment
saved has only a `summary`: who the first call notified is not stored. The
device's `tasks.comment` reply carries none of this.
Each recipient still gets one notice per
write through `post_from_build_and_wake`, with its session-generation check.
`create_task` tracks by default, assignment tracks the assignee, and every
other write tracks with `track: true` (`also_track` in
`bridge/src/app/tracker/tools.rs`). Tracking ends with the work (#444): the
store write that takes a task from live to Done or closed
(`Task::end_tracking_on_finish`, called from `save_activity_in_tx` and
`finish_review_in_tx`) removes every tracker and records one `untracked`
event each, by Build, with `by: "finished"`. The notice for that move or close still
reaches them, read from those events, and it names the move or close even when
the same write changed other things. Writes never put back a tracker list they
read earlier: `save_activity_in_tx` takes the stored trackers and applies only
the write's own `tracked`/`untracked` events, so a stale write after an off-lock
finish restores nobody. The inbox skips these `untracked` events when it picks a
row's last event and checks dismissal (`bridge/src/app/tracker/inbox.rs`).
Reopening restores nobody, and `track`
on the write that finished the task is ignored. An agent that tracks a finished
task explicitly afterwards keeps its tracker. `untrack_task` is for dropping a
live task early. At boot `Store::end_tracking_on_finished_tasks` clears, once,
the trackers left on tasks that finished before this rule. The user's watch
(`watched`, the inbox) is a separate field and does not change on Done.

### Relay and direct connection

On first startup the bridge imports the personal `BRIDGE_HTTP_*` settings
into `connections.json` under the channel state root. Version 1 stores a
revision, the hosted or personal mode, and up to one direct route with a
stable ID, enabled flag, bind, origin, app origins and absolute TLS file
references. Keys stay in their original files. A present origin reserves
the personal slot even when disabled. The daemon leaves the old service
environment and endpoint record format intact for rollback. The settings
store shares the endpoint transaction lock and durable replacement code,
with its own lock file. A digest of the imported environment detects
changes and removal at startup. Only saved settings control the listener.
Invalid settings keep HTTPS off at startup. If a hosted first start cannot
create the file, the bridge runs hosted and retries on the next start.

`build-bridge connections` edits the channel's local settings by expected
revision. Only the CLI accepts arbitrary paths or binds. The sealed setup
can also ask the bridge to provision its own Tailscale identity on port
9443. The bridge compares the approved origin and bind with a fresh local
status read before issuance. No certificate files come from the client.
A private directory named for an issuance UUID and identity digest marks
bridge-managed pairs without changing the stored settings schema. The
enabled listener checks renewal at startup and every 12 hours, retrying
errors hourly. The bridge stages a validated pair with an empty
`issued-<leaf SHA-256>` file, then switches the `current` symlink in one
rename. The normal TLS reload checks still apply.

Only the issuance path can identify a bridge renewal. It checks that
the previous leaf matches its private key and issuance record, then
rechecks the predecessor after issuance. A changed predecessor cancels
the swap. Missing or mismatched evidence allows repair without continuity
of trust. A file watcher observing a new key cannot infer renewal. The
record supplies no owner assurance or permission on its own.

The daemon checks the saved selection every two seconds and retires the
affected listener before
applying a valid change. Missing, unreadable or malformed settings leave the
running selection intact and produce one warning until reads recover.
Disabling or removing Direct HTTPS leaves the slot
personal. After removal, `connections hosted --confirm-hosted` explicitly
returns to account-managed setup. See the [local example](docs/how-to/tailscale.md).

The personal listener checks the key, certificate usage, validity, DNS or IP
SAN, and offline chain against system roots and any local CA file. On an
imported address without a CA file, an unknown issuer alone gives a warning
once per leaf. The deadline includes every intermediate supplied in the
file. This exception survives restarts and ends at the first successful
edit. Client trust requirements stay unchanged.

Parent directory watches, `connections reload` and a one-minute poll recheck the
files. Partial replacements leave a valid serving pair alone. Replacing the
chain for the same leaf updates the TLS resolver atomically. A new leaf
fences all openings on this listener, registers a successor against its
predecessor and waits for durable acknowledgement before accepting again.
At leaf or intermediate expiry the listener closes even offline and retries
withdrawal. The hosted connector keeps its own TLS lifecycle.

The optional HTTPS listener prepares on the liveness runtime, independently of
relay, MCP and agent startup (`http/supervisor.rs`). The bridge registers its
personal origin with the hosted issuer. Endpoint registration
failures, including predecessor conflicts, keep HTTP off and retry after 2 seconds,
doubling to a five-minute cap. Retries retain the prepared endpoint epoch and
predecessor candidates; they never discard the hosted CAS fence or manufacture
new generations to resolve a conflict. Persistent conflicts require out-of-band
recovery of local endpoint state or reconciliation of the hosted registration.
The port is bound without listening during preparation; TCP connections are
refused until registration and durable acknowledgment both succeed. Retry logs
distinguish registration from deactivation, including during shutdown.
Shutdown cancels pending registration;
an active listener still shuts down through its authority fence. A managed
deploy or updater marks the exact running service invocation before stopping
it. The marker expires after one minute, so an interrupted rollout cannot
preserve registration on a later ordinary shutdown. A clean marked stop
closes every local opening and retains the hosted
registration. Startup must still register and acknowledge its actual policy
before listening. The same policy reuses its epoch, while a changed or disabled
policy publishes a new generation and revokes the old families. An unmarked
stop or listener failure runs hosted deactivation after closing local authority.
Endpoint records and restart markers belong to the device identity. Buildctl
migration retains the target's endpoint state and excludes source copies.

Build maintains the crypto bindings in [transport/](transport/README.md) and
`bridge/src/transport.rs`. The historical [E2E-MVP](transport/E2E-MVP.md)
describes the envelope protocol; its older relay/presence topology does not
replace the signaling-only relay and API-owned device keys described here.
The bindings do not enforce replay protection or authenticate the outer
`route_to` field. Moving them into Build changes ownership and build inputs,
not the protocol, sessions or network behavior.

- **Relay client**: `bridge/src/relay.rs` holds a `wss` connection to
  `/ws/device` (default `wss://relay.getbuild.ing`, `DEFAULT_RELAY_URL` in
  `bridge/src/config.rs`) and authenticates with the device's Ed25519 identity.
  `relay_forever` in `bridge/src/main.rs` reconnects with backoff while the
  local RTC gate is open. With a legacy issuer, a hosted bridge closes
  bootstrap signaling when its HTTPS registration is acknowledged. The
  persisted latch restores that fence on restart. With a compatible issuer
  and bridge, the signed claim below lets signaling stay up alongside HTTPS.
  A local HTTPS acknowledgement cannot override an issuer denial.
- **Relay broker**: `bridge/src/bin/relay.rs` and `bridge/src/relay_server.rs`
  serve `/ws/device`, `/ws/client` and `/health`. They validate against skriftapp
  over `/internal/*` and forward opaque envelopes for WebRTC signaling.
- **WebRTC path**: `bridge/src/rtc.rs` on the `webrtc` crate answers the
  browser's offer and carries the `app` and `term` channels, plus a separate
  [`voice` channel](#voice-over-webrtc-1909) for the voice registry.
  `carrier.rs` puts both carriers behind one `FrameIntake`/`SessionSender`
  boundary, so handlers never know which one a frame came in on.
- **LAN discovery**: `bridge/src/rtc/mdns.rs` resolves browser UUID `.local`
  candidates on each addressed LAN interface, selecting multicast egress and
  membership explicitly and skipping container bridges, veth, loopback and
  VPN/tunnel or point-to-point interfaces. Answers must match the receiving
  LAN's subnet: Linux uses packet arrival metadata; other supported hosts use
  a conservative source/subnet check for private, link-local or CGNAT addresses.
  A shared wildcard receiver dispatches multicast and unicast replies to concurrent
  queries. Each completed lookup logs one bounded, redacted round summary at
  ordinary diagnostic level: up to eight local interface ordinals with kernel
  ifindices, membership/send/arrival counts, retries, response and rejection
  categories, shared-receiver errors/lag, and applied timeout/elapsed time.
  Interface names, LAN addresses and queried names are omitted. A deadline with
  no observed matching response does not establish whether the browser answered
  or where a response was lost.
  `rtc/remote.rs` defers names from offers and trickle without holding
  negotiation, validates names before starting discovery, and retries transient
  failures twice. Only live lookups count toward the discovery limit. Work is
  cancelled when remote ICE credentials change or the peer closes; same-credential
  offers preserve it. A session keeps resolved addresses for 60 seconds across
  ICE restarts; fresh ICE credentials and ports still determine whether a cached
  address works.
- **Late direct checks**: the bridge opts into bounded ICE checks on waiting or
  in-progress non-relay pairs after TURN is selected. The selected path and its
  keepalives remain intact; successful alternatives do not nominate themselves.
  The browser's existing direct-pair monitor may then use its single optional
  ICE restart to select direct. Default behavior of the vendored library is
  unchanged unless its setting is enabled.
- **Unresolved-host conntrack sweep**: the bridge enables the vendored
  `SettingEngine` host-socket sweep; the library defaults to disabled. A valid
  unresolved UUID `.local` UDP host candidate starts a 250 ms grace, racing
  mDNS rather than waiting for discovery to fail. Scout and sweep packets also
  require matching IPv4 server-reflexive addresses in the current operational
  local and remote ICE candidate sets. Local evidence must still derive from a
  current advertised live host socket; terminal stats and previous remote
  generations cannot authorize work. Srflx equality is a traffic-avoidance
  heuristic for honest off-LAN peers, not a security boundary. The remote
  srflx is self-reported, and a malicious paired peer can copy the bridge's
  advertised srflx back. Distinct LANs behind CGNAT or a shared enterprise egress
  can also match. Missing evidence waits within
  the existing 25-second lifetime, then skips with `nat-evidence-missing`;
  unequal addresses yield `nat-address-mismatch` without values or packets.
  Later accepted trickle can establish a match before expiry. Host and relay
  addresses are not substituted for missing srflx evidence. On Linux/Tokio,
  neighbor scouting resolves on-link addresses without charging unresolved ARP packets
  to the ICE socket. Credential-free STUN Binding Indications then leave the
  advertised host socket for freshly usable neighbors on its actual interface
  subnet. `IP_PKTINFO` fixes the source/interface and `MSG_DONTROUTE` prevents
  off-link routing. Only wholly
  RFC 1918 or IPv4 link-local subnets with at most 1024 total addresses qualify;
  the bridge's addresses, network and broadcast are excluded. A container
  interface qualifies only when it owns the advertised host socket. Other
  platforms/runtimes skip the sweep with a fixed reason.
  The security controls are these private on-link subnet bounds, a candidate
  port floor of 1024 enforced by both bridge and vendor, the 200-packet/s ceiling,
  the 60-second interface lease, resolved-neighbor-only real probes,
  credential-free payloads, and authenticated-inbound-only candidate creation.
  Ports below 1024 cannot create a plan or consume its 32-port allowance;
  the floor does not exclude services on higher ports.
  Before each probe, Linux send-queue accounting reserves at least three
  quarters of `SO_SNDBUF` for ordinary ICE, DTLS and SCTP writes. A probe yields
  under pressure without advancing its destination; 200 packets/s is a ceiling,
  not a required rate. Ordinary ICE writes keep their existing path. A bounded,
  read-only snapshot identifies reachable, stale and delay neighbors on the
  owning interface. Before returning the bridge's answer, the active ICE
  generation records usable neighbors on the current owning interface as its
  baseline. That interface set and baseline are immutable for the generation:
  a later owner change cannot make an unobserved interface eligible for early
  probing. Resolving a port erases that port's destinations and closes scouts
  when none remain. The bounded baseline and eight-address admission membership
  survive a temporarily empty candidate-port set, so a later port with the same
  credentials still uses the pre-answer baseline without resetting its budget.
  They retire on credential change, direct selection, close or original plan
  expiry; retaining them does not extend the 25-second lifetime. For the first
  250 ms after an unresolved candidate arrives, a bounded snapshot poll runs
  every 20 ms, then every 100 ms. This reuses the existing
  read-only neighbor snapshot rather than adding a notification socket. At most
  eight distinct newly usable addresses per generation, shared by all candidate
  ports, may receive an early real-port indication before the ordinary 250 ms
  scout grace ends. On a busy LAN, unrelated newly usable neighbors can occupy
  those first eight slots; a ninth phone then loses early-grace priority. After
  the grace, the ordinary eligible real-port probe still precedes anonymous
  scouting, but scouts and a later restart may still be needed. Newly learned
  neighbors can also receive this baseline-absent priority after grace; the
  aggregate early-neighbor count can rise after scouting starts, without holding
  that started scout pass. Each send still requires current matching srflx
  evidence, a live owning host socket, approved subnet and destination, a fresh usable
  neighbor, source/interface pinning, packet and send-queue headroom, and active
  credentials. The early path uses the same credential-free indication and
  cancellation rules as every real probe. It neither trusts an ARP entry as peer
  identity nor creates an ICE candidate. Unknown destinations are scouted from
  at most five temporary
  sockets across the process, bound to that interface address at ephemeral ports.
  One zero byte to UDP discard port 9 causes ARP without credentials or session
  data. Scout sockets also yield at the quarter-buffer watermark. A scout pass
  orders addresses by distance to initially usable neighbors and the bridge's
  address, with stable ties.
  No new unresolved scout is admitted if observed incomplete neighbors plus
  unobserved reservations would exceed `min(256, gc_thresh2 / 2)`. A separate
  read-only `RTM_GETNEIGHTBL` guard admits no work at 75% of the actual global
  ARP table's `gc_thresh3`, including failed entries and other network namespaces.
  Repeated global ARP configurations in multipart dumps are validated independently
  and folded using the maximum entry count and minimum thresholds.
  Closing a socket does not erase kernel neighbor state; numeric admission
  accounting stays conservative until a fresh observation. Neighbor addresses
  are used only for active work, without a persistent cache.
  A process-wide owning-interface key and first successful scout-enqueue timestamp
  reserve one scout pass per 60 seconds, including an in-progress or canceled
  pass. Source aliases, peers, generations and candidate ports share that reservation; neither
  completion nor restart renews it; known-neighbor-only work consumes no reservation.
  Later work probes only freshly usable kernel neighbors and does not re-scout
  unknown addresses inside the window. No
  neighbor knowledge is retained across sessions by this reservation. The registry
  holds at most 64 unexpired interface timestamps and skips new interfaces when
  full; it never evicts a live reservation. A fully
  sparse /22 pass produces about 3,000 ARP requests including default kernel
  retries, at most once per interface per window (about 50/s averaged over 60 s).
  Honest peers reporting unequal srflx addresses produce zero scout and sweep
  packets. This reduces
  broadcast load at the cost of deferring new unknown addresses during cooldown.
  Scout and real-probe traffic share a process-wide 200-packet/s ceiling;
  kernel ARP retries are measured separately by the namespace fixture.
  The driver accepts at most 32 distinct candidate ports and 32768 attempts per
  generation, and permits one
  repeat one second after a pass only while TURN still carries the connection.
  A successful early indication holds an unstarted scout pass until one second
  after the latest successful early indication, so the browser's authenticated
  check can arrive. An exact validated
  host/peer-reflexive tuple following that indication prevents scout start even if
  TURN is still selected, while preserving unresolved evidence for the existing
  optional restart. Absent that proof, the original bounded scout pass
  begins. A scout already started is not paused. A later STALE neighbor learned
  through a browser's unicast ARP refresh can move ahead in the real-probe order
  without restarting discovery. The process-wide 60-second interface lease
  begins only when a scout datagram is successfully enqueued, never when early
  observation or an early indication occurs.
  Every plan expires 25 seconds after candidate arrival. A complete pass requires
  subnet scouting and real-port probes to usable neighbors; a queued unresolved
  packet is not proof of delivery. Resolution, direct
  selection, credential changes and close cancel it and erase destination
  state and close scout sockets. Expiry also erases destination state; numeric
  upgrade eligibility and bounded local-subnet retirement markers survive so
  a late candidate port cannot start another discovery pass in that generation.
  Completed or expired unresolved work may still justify the existing optional
  fresh-generation restart while current NAT evidence matches. Missing or
  mismatched NAT evidence exposes zero eligibility even when historical probe
  counters are positive.
  A sparse subnet's tail may expire before a full pass, and direct selection
  stops a pass immediately. Each 28-byte indication
  has only a FINGERPRINT and a fresh random transaction ID, without credentials,
  ufrags or session identifiers; it requests no reply. Outbound packets open
  conntrack tuples so a browser's authenticated inbound STUN check can create
  a peer-reflexive pair through an inbound UDP DROP rule. No guessed address
  becomes an ICE candidate. Fixed-code `host-sweep` diagnostics report the
  generation, status, attempted/sent counts, aggregate eligible unresolved
  plans and whether a prflx pair followed, without addresses, ports or names.
  Three additive counts, `early_neighbors_probed`, `scout_holds` and
  `scout_starts`, make the early path and fallback visible without exposing an
  endpoint (`rtc.conntrackSweep`, additive within wire 3.12.0).
  Chromium 152 namespace measurements on a mostly-empty /22 completed scouting
  in 15–24.4 seconds, depending on global neighbor-table pressure. An unknown phone
  near a known neighbor received its first real-port probe 369 ms after the
  fixture proved its absence (419 ms after candidate gathering) and carried
  both encrypted pulls directly with zero
  restarts. An unknown far-edge phone took 11.6–19.0 seconds in coverage controls
  and 18.9 seconds in an initial production run. The final same-NAT run hit at
  17.5 seconds; both production runs exceeded Chromium's roughly 15-second initial
  check window. The existing single optional restart then
  selected host/prflx for the same encrypted session. Kernel ARP and global
  neighbor-table pressure make this timing variable; discovery must remain
  within the unchanged 25-second plan lifetime. The measured incomplete-neighbor
  peak was 256 and the advertised ICE socket's send occupancy stayed zero.
  The final same-NAT far-edge run observed 3,058 ARP requests including kernel
  retries, averaging 159/s over its active ARP interval with a maximum aligned
  one-second bin of 256. Full-coverage controls averaged 136–224/s with maximum
  aligned one-second bins of 250–252. The far-edge run's sampled
  global ARP table peaked at 768 entries with `gc_thresh3=1024`, and the kernel's
  table-overflow counter did not increase.
  Retained FAILED entries can pause admission at the global occupancy guard even
  after INCOMPLETE reaches zero; this accounts for the pressure-limited coverage
  run's longer tail. The guard and lifetime are not relaxed to improve a benchmark.
  The #377 Chromium namespace controls separately show that a cold on-link
  browser's request for the bridge can create a STALE neighbor within 26.4 ms
  of the first answer. Cached bridge-MAC and gateway-routed controls do not
  always generate that ARP, so scouting remains necessary. The 20 ms early
  snapshot cadence is based on Linux namespace observations with Chromium; physical
  Android/iOS devices and Wi-Fi access points have not been measured.
  With #377's final source, three independent cold on-link Chromium runs sent
  one early real-port indication each at 44.9–71.3 ms after the first bridge
  answer, received a matching authenticated STUN exchange at 306.8–317.4 ms,
  selected host/host direct with zero restarts, and enqueued zero scouts or
  bridge-originated ARP requests. Three final-source runs each for cached-MAC
  and gateway-routed controls kept the bounded scout fallback and ended on
  direct with one restart recorded. The first browser-nominated direct pair
  can precede that restart; it is not the final application-ready path. One
  additional old-code routed run missed the browser before the 26-second
  observation boundary, so full coverage is not guaranteed in every run; the
  small paired timing samples do not establish latency equivalence. Cold
  different-NAT and missing-srflx controls learned a usable neighbor through
  browser ARP but emitted zero
  feature packets. The 12-case namespace matrix is recorded in
  `web/rtc-lan-upgrade/arp-findings.md`.
- **TURN/ICE diagnostics**: the bridge correlates its process-local opening ordinal,
  remote ICE generation and TURN allocation ID. Opt-in vendored TURN diagnostics
  use a private hash key shared within the opening, so an endpoint can be compared
  across fresh allocations without logging its address. Each allocation assigns
  lifetime first-use ordinals for up to 256 peers, aggregating additional peers
  under an overflow ordinal. It records transaction outcomes and directional
  indication/ChannelData counters. Packets update counters silently after first
  use; periodic and terminal summaries carry those counts. Data rows do not
  consume the control-plane log budget. The dedicated diagnostic log target
  bypasses the general gatherer warning throttle and folds control-plane storms.
  ICE selection and failure snapshots record pair types and connectivity-check
  counters with opaque pair IDs. Statistics requests run outside the negotiation
  mutex; diagnostic rows are checked against the current peer and offer generation
  before logging. Connected events always record Carrying in the transport ledger,
  including while a restart offer awaits delivery. These are observations, not proof of why a
  provider rejected or dropped traffic, and do not change the retry state machine.
- **Paired LAN hint**: `rtc.offer` accepts optional `client_id` under
  `rtc.clientLanCache` (wire 3.12.0). The SPA sends it only after a greeting from
  that paired bridge advertised the capability. It uses `crypto.randomUUID`,
  stores it separately per device and pinned transport key, and removes it on
  unpair or account replacement. Invalid or noncanonical 36-character UUIDs
  are treated as absent. The encrypted session's Opening binds its first valid
  hint, including a post-greeting offer; later offers, ICE restarts and
  `rtc.close` followed by peer recreation cannot change that binding. Carrier
  reattachment retains it; a new session opening may bind a new value. The hint
  is an unguessable client-held bearer value: UUIDv4 has 122
  random bits, is held in that paired browser's storage and sent only inside
  encrypted offers. It is not an authenticated client identity. Anyone who can
  read it already has access to that browser's pairing; a holder can cause one
  extra query to its already-validated address or replace the entry with their
  own freshly validated LAN address. The hint cannot supply an address or skip
  reply validation. A bridge keeps at most 64 previously validated IPv4 LAN
  addresses, one per hint, in a memory-only LRU cache. Entries expire one hour
  after validation; using an entry refreshes eviction recency but not expiry.
  First-wins session binding means each additional cache entry needs another
  session and a validated resolution. For a new name the
  first lookup sends one extra query to that address on its matching interface;
  retries remain multicast only. Every query is QM from port 5353. A fresh
  reply must pass the existing name, arrival-interface/subnet, private-address,
  not-self and DNS TTL checks; the cache never substitutes an answer. Explicit
  source-address probing is Linux-only; other hosts retain multicast discovery.
  Neither the hint nor the cached address enters logs, pushes or diagnostics.
- **Superseded failed sessions**: `SessionPeers` closes a session's peer
  whose ICE connection state is `failed` once a newer open session presenting
  the same hint holds a peer (#373). It checks on every offer and whenever a
  peer's ICE fails, so a reload closes the old peer at once in either order
  instead of after the 20-second write stall. State callbacks only prompt a
  look; they never decide. The peer decides under its negotiation lock, the
  one every offer holds, in two reads. First it checks that the driver has
  delivered every have-remote-offer signaling event the connection's core has
  queued; `answer()` counts them under the same lock, one each time the core
  leaves stable. Then it takes one statistics snapshot and closes only if the
  ICE state the core recorded as it drained is `failed`. That failure belongs
  to the current ICE generation. Every native ICE restart happens inside
  `set_remote_description`, after the call has queued its have-remote-offer
  event, so a delivered offer means the core has drained since its latest
  restart. The agent leaves `failed` only through a restart, which queues
  `checking` behind the failure, and the core records ICE states in the order
  it drains them. A drain after the restart therefore leaves the record at
  `checking` or later, so a `failed` record cannot predate it. The lock keeps
  any restart out between the two reads. A failure recorded after the latest
  restart always prompts a look once its events are delivered: the `failed`
  event prompts it, and so does the restart's offer if it is delivered after
  the failure. So an idle peer that really fails is closed, including after a
  restart that leaves the agent checking and queues no `checking` event. An
  offer the core refuses after leaving stable is counted too, because it may
  already have restarted ICE (an empty password restarts it and is then
  refused). The vendored wrapper sends its driver no wake for a refused
  description and a failed core has no timer, so `answer()` wakes the driver
  itself by reapplying the configuration; the refused offer's event is then
  delivered and prompts the look like any other.
  An offer never closes the peer it is answering through; an offer whose peer
  was closed mid-answer answers through a fresh registered peer. Only the peer
  goes: the session stays open, and its next offer negotiates a fresh peer.
  Sessions without a hint are unaffected. The hint correlates sessions as a
  bearer value; it is not authenticated client isolation. Any session that
  presents a hint, including another paired client that has learned it, can
  get a failed peer of an older session with that hint closed. It cannot close
  a peer whose native core has not recorded an ICE failure since its latest
  restart.
- **Candidate diagnostics**: `rtc.diagnostics` reports remote candidate type
  counts and discovery reasons without names, addresses or credentials. Actual
  direct-check snapshots on ICE restart or close report up to 64 tracked remote
  host endpoints by a bounded ordinal with request/reply counters and successful-pair evidence;
  receiving a host candidate alone means checks pending, never a failed check.
  ICE failure retains a stats-only terminal snapshot until valid restart or
  close, so cleared operational candidates cannot erase earlier checks. A
  peer-reflexive pair contributes evidence only when its remote IP and port
  match an already tracked remote host; relayed pairs never count as direct.
  Success records historical evidence in the generation, not current selection.
  An unresolved sweep-discovered endpoint is reported by sweep and path
  diagnostics without asserting a name-to-address mapping. Reports
  are coalesced by generation/reason; resolution evidence is also delivered when
  needed for an upgrade. Normal logs contain one discovery summary per generation,
  while query detail is debug-level. It uses an authenticated data channel
  (app preferred), and the rendezvous before that. Older clients ignore the new
  push; older bridges
  provide browser-stat-only diagnostics. The greeting advertises
  `rtc.candidateDiagnostics` (wire 3.11.0). The `direct-checks` event and
  pending/not-sent/no-reply/succeeded reasons are added in 3.12.0; old clients
  may ignore those additional diagnostic fields.
- **Initial signaling completion**: channel greeting makes application RPCs
  usable immediately. The rendezvous lease remains until the initial gathering
  completes and every queued candidate RPC has settled, bounded by the offer's
  original negotiation deadline. Recovery follows the same rule. Closing a link
  cancels completion and cannot release a newer restart's signaling lease.
  Local diagnostics separately count gathered, delivered and failed candidates
  per generation. Completed native gathering with no host in its events, local
  SDP or stats reports `browser-no-host-candidates` and keeps TURN instead of
  taking the mDNS upgrade fallback. Path classification uses the transport's
  current `selectedCandidatePairId` before nomination flags, since browsers may
  retain nominated pairs from earlier ICE generations.

The relay authenticates peers and carries WebRTC rendezvous traffic. When
WebRTC uses Cloudflare TURN, TURN can observe connection metadata and carries
DTLS ciphertext. The planned hosted HTTPS path uses public TLS termination
at Cloudflare. See the
[WebRTC transport spec](<planning/v2/Strict P2P Transport Spec.md>) for the
relay contract.

1. `POST /api/gateway-token` (Skrift-session authed) returns `{token}` with a
   5-minute TTL (`GATEWAY_TOKEN_TTL` in `skriftapp/buildapp/devices_controller.py`).
2. `GET /api/devices` returns `{devices, transport_policy}` for the authenticated
   account. Each device includes `device_id`, `approved`, `status`,
   `transport_public_key_b64` and a `transport` projection with `source`,
   `rtc_allowed`, `reason`, `origin` and `assignment_revision`. On compatible
   pairings it also contains `build_webrtc` for the picker. Released clients
   still read the legacy `rtc_allowed`. The relay's internal device lookup
   receives the live decision under its existing `rtc_allowed` key. The top-level
   `transport_policy` carries `tunnel_access` and `promotion_revision` for
   the disclosure. Older issuers omit that metadata. Presence and transport
   keys come from this listing. `status` is `online` iff the
   bridge's heartbeat landed within 90 s (`ONLINE_WINDOW` in
   `skriftapp/buildapp/presence.py`).
3. The browser opens `/ws/client` and sends `{"type":"authenticate","token":…}`
   first. The app rechecks membership and WebRTC access when the relay
   validates the token. The relay replies `{"type":"authenticated"}` or closes.
4. The client seals a fresh session key to the app-pinned device transport key
   and sends `session_init` with `route_to: "device:<id>"`. For an owned,
   connected target the relay checks approval, owner and WebRTC access.
   Concurrent openings on that device connection share one lookup. After
   30 ms the route can open under that socket's existing authorization.
   The lookup continues for up to five seconds in total. A refusal removes
   that connection and its routes, even after `session_accept`. A replacement
   connection must authenticate and get its own check. The normal 60-second
   recheck continues. An issuer outage alone leaves established sockets
   intact. New sockets still require successful authentication.
5. That socket then carries only E2EE envelopes whose inner method is `rtc.*`
   (offer, answer, trickled candidates). A bridge answers anything else with
   `error_code: "unavailable"`, `details: {reason: "relay_is_not_a_data_plane"}`
   and never dispatches it. The client closes the socket once both
   DataChannels are open and reopens it for an ICE restart or another mint.
6. Envelopes are opaque to the relay, which never holds a session key. A relay
   frame is capped at 64 KiB (`MAX_WS_MESSAGE_BYTES` in
   `bridge/src/relay_server.rs`).
7. Relay→app calls to `/internal/*` carry `X-Internal-Secret:
   $INTERNAL_API_SECRET`.
8. The bridge posts a device-signed `POST /api/devices/heartbeat` every 30 s.
   Its refusal ends the bridge's WebRTC connections (Device authority, under
   [Relay and direct connection](#relay-and-direct-connection)).

### Update and install

`buildctl` (`tools/buildctl/`, launched with `scripts/buildctl --env <name> …`)
is the supported management entry point for authorized agents working against
non-production environments. Its checked-in registry declares channels,
services, isolated paths, public origins, hosted deployment branches and mutation
policy. Production is read-only. The Python/uv CLI provides `bridge` deployment,
status/logs, pairing, verified rollback and pruning; `app deploy` advances the
registered hosted branch, while `app status` reads the public version and latest
deployment workflow. An explicit `--force` uses an exact force-with-lease.

Task branches start from `origin/dev` and enter `dev` through the serial merge
gate. The dev branch runs its own deploy-only workflow on pushes: resolve the
triggering SHA, build the app/relay images, then roll out only successful images
to `build-dev`. Trusted dev pushers control that workflow and dev-only
credentials; no main-owned signal workflow or CI checks precede dev builds.
Rollout groups never cancel, and each rechecks the dev tip before applying
immutable image digests. The `development` environment must allow the `dev` ref.
After validation on the dev stack, [full local checks](docs/full-tests.md)
record a status on the exact commit before promotion by fast-forward. Main's
`CI and deploy` checks that status and the remaining hosted gates before either
image builds. A manual dispatch runs the full graph on GitHub. Both rollouts
require successful validation. `buildctl app deploy` still fast-forwards `dev`.

Bridge deployment builds a resolved commit (default `origin/dev`) in a temporary
worktree under `nice -n 10`, stages immutable binaries in
`~/.local/state/build-dev/builds/<sha>/`, strips inherited `BRIDGE_*` settings,
and invokes the selected channel and public origins from the registry. It
installs/reloads/stops/starts only that channel's unit, then checks active state,
the running executable's SHA-256 and fresh relay authentication before recording
current/previous commits. First installation needs deploy → pair → deploy after
approval. An unrecorded legacy executable is reported from `/proc` as unmanaged;
its first verified replacement creates no previous record and never deletes the
external binary. [Working against dev](AGENTS.md#working-against-dev) documents
the policy: validate on `dev.getbuild.ing` / `relay-dev.getbuild.ing` before
production; moving `dev` auto-deploys the hosted stack. Production rules remain.

`BRIDGE_CHANNEL=dev` disables the updater independently of whether a binary
has release provenance: no checks, installs (even confirmed replacement),
schedules, staging, helper dispatch, recovery, probation or heartbeat. Its
`UpdateService` is an inert status service that reads no updater files and
calls no backend. This is separate from a production-channel development
binary, whose explicit release-replacement behavior below is unchanged.

The [hosted tunnel installer](bridge/src/update/release/connector.rs) shares
`connectors/<cloudflared version>/` across bridge upgrades in the same state
root. Before each start it checks the private directories, regular file type,
owner, mode 0700, single link and platform SHA-256 from
[`bridge/cloudflared.SHA256SUMS`](bridge/cloudflared.SHA256SUMS). Missing files
and owned regular files with a bad digest, mode or link count get a verified
atomic replacement from Cloudflare's official HTTPS release (96 MiB limit).
Unsafe paths and foreign owners stop the attempt. An absolute, unaliased
`BRIDGE_CLOUDFLARED_EXECUTABLE` must match the same pin before private staging.

The compiled pin inherits the trust of the running bridge. The installer
checks the bridge tarball checksum and skips Sigstore when cosign is absent.
The updater always verifies the signature. A second manifest check could
catch a misbuilt pin, but a tampered bridge could skip that check too.
Older bridges still need the pins in signed release manifests. Current
tunnel startup requires neither a published Build release nor cosign.

- `bridge/src/update/`: `UpdateService` (`service.rs`) checks the public releases
  repo (`release.rs`) and verifies the signed `SHA256SUMS`. `installer.rs` runs a
  detached helper (via `systemd-run` on Linux) that swaps the binary, watches the
  new one on probation, and rolls back if it fails. On Linux the helper reads
  the managed process executable from `/proc`. On macOS each production-channel
  daemon hashes its executable at startup. It binds that digest and its PID to
  the job at launch, including for a previously staged download. The helper
  copy and rollback bytes must match that digest. A missing digest requires a
  restart before a new install. Recovery retires an unstarted legacy attempt
  and preserves rollback for one that already started. The helper checks the live
  and backup task trees against the device vault. When a vault format floor is
  present it verifies the selected binaries' support and the database edit
  generation. Rollback verifies the database it will serve, using the retained
  backup when present. It rechecks admission after stopping the service and before
  copying or restoring state. Edits cannot advance the floor during a pending
  update. The SPA reads the status
  through the `bridge.update_status` push and the verbs in
  `bridge/src/api/v1/updates.rs`.
- A release build checks once a day. A development build (`provenance.rs`:
  no marker matching the running binary and the service) never checks on its
  own; it checks when asked and nothing in the SPA marks it as having an
  update. If the bridge service runs that exact binary
  (`replaceable_development_binary`), an install with
  `replace_development_build: true` replaces it in place through the same
  verified download and helper, which saves the marker as it was (none is an
  empty backup) and restores it on rollback; the release then carries the
  marker and updates as a release build. A bridge started by hand, or a
  service that runs another executable, is never replaced; the panel shows
  the install script command. The SPA sends the flag only from the warning
  that names the release and the restart. A queued install saves the flag
  with its attempt (`replaces_development_build`); a development build
  stages nothing without it, and at startup drops a schedule it may not run
  and forgets an earlier run's check result and check error, so an older
  SPA has nothing stale to badge. `running_from_cargo_target` (a cargo
  `CACHEDIR.TAG` above the running binary) adds to the warning that the next
  `cargo build` overwrites the release. Controls:
  `planning/v2/Bridge Update Security Checklist.md`.
- `last_error` is a check's or an install's (`last_error_kind`, saved beside
  the status, not sent). A successful check clears a check's; an install's
  lasts until an install succeeds, and only it makes the state `failed`. An
  error saved before kinds were kept counts as an install's only on a
  release build with a saved attempt or a helper result on disk.
- `bridge/src/service/`: `install-service` writes the `build-bridge.service`
  systemd user unit (`systemd.rs`) or a LaunchAgent (`launchd.rs`). Dev selects
  `build-bridge-dev.service` / `ing.getbuild.bridge.dev`; production keeps
  `build-bridge.service` / `ing.getbuild.bridge`. Both use their resolved log root.
  Set `BRIDGE_CHANNEL=dev` in the invoking shell for both `install-service`
  and `uninstall-service` to select the dev service; an absent channel selects
  production. On Linux, once the unit is active, `install-service` checks
  lingering for the installing UID and enables it if off. The check, change
  and verification share a five-second deadline. A failure only warns.
  `--skip-linger` (or `BUILD_BRIDGE_SKIP_LINGER=1` with `install.sh`) leaves
  this per-user setting alone, as does uninstall. The in-app updater restarts
  the existing unit. Managed deploys and rollbacks via `buildctl` reinstall it
  with `--skip-linger`.
  Service installation persists the selected channel in its environment.
  It copies the shell's other `BRIDGE_*` settings too, but never the device's
  keys or an agent session's `BRIDGE_SECRET_*` and `BRIDGE_MCP_*` values;
  `BRIDGE_MCP_SOCKET` comes from the resolved configuration.
- `scripts/install.sh` is the public installer. It verifies and installs the
  binary, then runs `build-bridge pair` and `build-bridge install-service`.

### Bridge tests

The busy lock fixture includes MCP permit admission, blocking-pool scheduling
and all app guards in each frame, and separately times callers through replies
or completed status observation. Its cohort includes 168 MCP calls, 40 encrypted
RPC calls and 24 actual private `StatusPump` observations. All callers and
queued deliveries must finish before assertions. The five-second maximum
applies to all frame and caller totals, alongside the hold percentile and
maximum gates. Status timing covers observation work, not watch-notification
delivery latency.

The nightly timing workflow also runs 40 writers with status observations,
encrypted client requests, and a reconnect on the same execution service.
It compares one `entity.seen` with eight of those calls in a 40-request burst
across five methods. It reports writer permit, client queue, reservation,
AppState mutex, and client reply waits separately. The `entity.seen` comparison
uses the shared foreground dispatch queue. `user.present` uses its own
presence queue, and `session.hello` and `changes.subscribe` use the session
control queue. `sync.snapshot` uses the SQL read path. Each method reports
phase totals and the largest part of a frame outside the measured top-level
phases.
The test sums all AppState mutex holds, including internal service guards,
and reports the longest individual acquisition per frame method.
Diff-refresh settlement has a separate count, total and longest hold.
The trial limits live with the workload so the report and checks use the
same values.

An opt-in test trace joins dispatcher timestamps with reservation tickets by
an opaque request ID. Action and delivery admission have separate phases,
and the delivery worker carries the ID of the request that started its
drain. Each conflict names the holder or older waiter by ticket, family, and
opaque scope key. Grant and release times share the dispatcher clock's epoch.

Four MCP timing cases reuse that fixture's 200 saved conversations, 190 Git
worktrees, 700 initial tasks and 12 simulated running agents. They cover the
read cohort alone, with writers/status/RPCs, and with that same busy cohort
plus concurrent task pages. The fourth case adds synchronized bursts of
`get_task`, `read_conversation`, and `get_review` alongside `list_tasks` and
measures all 15 independent MCP reads. The tests capture at least 24 decoded
socket replies per measured MCP tool and require caller p99 and max at most
100 ms for each MCP tool and read RPC. Per-tool counters check overlap with
writers and, in the two task-page cases, with task lists. The release timing
workflow also checks the 100 ms ceiling with seven readers, the app mutex,
and both writer turns held. The default saturation test proves that fast
replies finish before any of those holds are released and that queued heavy
reads finish after release. The default assertions also verify tool routing
and saved response contents.

The test-only `timing/phase_samples.rs` collector reports exact p50, p95, p99
and maximum durations. MCP read samples separate blocking-pool scheduling
(`frame.pool_wait`), per-type admission (`read.class_wait`) and SQL connection
acquisition (`read.sql_wait`). Synchronous `read.admission`, `read.query`,
`read.run` and `read.finish` spans are exclusive of nested phases; their
`.total` counterparts include nested work and record one sample per stage.
`reply.serialization` measures the socket reply encoding, while `client.total`
includes socket submission through the parsed reply. These diagnostic fields
compile only in tests.

The focused `busy_mcp_lists_finish_within_100ms` release regression reuses the
main busy fixture with 700 tasks, 200 conversations and 190 worktrees. Twelve
readers request both MCP lists alongside the normal writers and status
observations. It measures through socket transfer and reply parsing, enforcing
the 100 ms maximum and p99 for each page. Test-only phase tracing separates SQL
methods (including record decoding), row construction, snapshot projection and
reply serialization. The release timing workflow runs this regression alongside
the existing busy lock test. Normal tests cover bounded page work and keyset
continuation independently of machine timing.

Each timing job builds before its serial timed runs, nightly and by hand.
Git child cost, daemon under PTY flood and the mounted terminal witnesses
run in debug. Terminal timing covers the SPA's lost-Close retry,
trickling TLS readers, a near-limit TLS snapshot at 100 KiB/s, an unread
terminal socket, and two bare TCP pacing controls. The corresponding
real-browser lost-Close and maximal-snapshot witnesses remain manual.
The contended maintenance guard drop timing and the shared and private
owner-commit native snapshot scale cases at 16 and 32 agents per run also run
in debug. The default suite keeps the shared and private owner-commit cases at
one and four agents per run and the virtual-clock pending-admission join bound.
Busy app-lock holds, MCP reads, retained task history, long task open, SSE push
latency beside a stalled stream and task carrier latency run in release.
Default tests still verify progress with locks held, task history, protocol,
reporting and byte bounds. Each carrier scenario executes two requests by
default and 100 in the nightly latency run. See the
[timing workflow](.github/workflows/timing.yml) and
[qualification runner](scripts/bridge-http-qualification/README.md).

Unit tests sit beside the code (`#[cfg(test)]` modules, and directories such as
`bridge/src/app/tests/` and `bridge/src/store/tests/`). Integration tests are in
`bridge/tests/`: the wire contract (`api_contract.rs`), relay (`relay_*.rs`),
WebRTC (`rtc_peer.rs`), presence (`presence.rs`, `device_presence.rs`), E2EE
interop (`interop_python.rs`, using the required in-tree `transport/python`
reference through frozen uv resolution), compatibility vectors (`transport_vectors.rs`),
store migration and the complexity ratchet (`complexity_ratchet.rs`). The
complexity threshold is in `bridge/clippy.toml`. Missing uv or reference files
fail the actual Rust/Python round trip; the test does not silently skip. JS/Python
interop and Python/JS vectors run in the dedicated transport CI job. These
are JS/Python and Rust/Python checks, not a direct JS/Rust runtime exchange.

Git fixtures initialize repositories in process and set a local test identity
and `commit.gpgsign=false`. Product commits in the repository and its linked
worktrees use that identity. Use `git_fixture::configure_repo` for clones and
unborn fixtures. Tests that call product code which creates and commits a
repository in one step use `git_fixture::environment::isolated_git_test!`: it
re-runs that exact test in a child with a cleared environment, temporary HOME
and identity file, and private Git config. Success requires the child's
execution marker as well as its exit status, so selecting zero tests fails.
The fake-signer regression checks
that fixture commits stay unsigned and that the product still honors explicit
signing config. None of this changes Git configuration for `cargo run`.

---

## The SPA

Vanilla JavaScript ES modules with no framework, bundled by Vite
(`spa/vite.config.js`, `base: "/app/static/"`). The build output goes to
`skriftapp/buildapp/static/`, which skriftapp serves at `/app/`. Every
dependency is self-hosted. `@build/secure-transport` is a `file:../transport/js`
dependency within this checkout (`spa/package.json`). SPA and web commit their
portable npm locks; install `transport/js` from its own lock before either
consumer, using Node 22.23.4/npm 12.0.2 and the install sequence in
[AGENTS.md](AGENTS.md#working-rules). App and QA images build the binding from
this same checkout; the Build commit pins the shipped transport. The Vite libsodium shim uses SPA-local libsodium 0.7.16, matching the
transport lock; Node resolves the binding's dependencies from `transport/js`.

### Module layout

| Path | What it holds |
| --- | --- |
| `spa/src/main.js` | entry: fonts, CSS, theme, the bridge's approve link (`spa/src/core/pairLink.js`, before the router), router, device picker, then `boot()` from `spa/src/views/gate.js` |
| `spa/src/app.js` | re-exports `App`, route handling (`go`, `initRouter`), the `VIEWS` table, `render` |
| `spa/src/appState.js` | shared account and route state (`App`, re-exported by `app.js`); device contexts, feed and cache sync import this without loading the app shell or connection layer |
| `spa/src/connection.js` | per-device session lifecycle |
| `spa/src/api.js` | the product API calls to skriftapp (`/api/devices`, `/api/gateway-token`, `/api/rtc/ice-servers`, push); the served-version check in `spa/src/core/version.js` is the other plain-HTTP read |
| `spa/src/devices.js` | device list, presence poll, device picker |
| `spa/src/core/` | the logic and renderers. Pure logic lives in `*Model.js`, painting in `*Render.js`, next to their mount controllers |
| `spa/src/core/bridgeApi/` | adapter selection and the v1 adapter |
| `spa/src/views/` | route surfaces, plus `gate.js` (boot) and `versionGate.js` |
| `spa/src/sheets/` | modal sheets (add device, repo browser, project/workspace settings, …) |
| `spa/src/terminal/` | ghostty-web terminal panes; `manager.js` owns the terminal session |
| `spa/src/styles.css`, `spa/src/styles/*.css` | tokens and styles. Below a `:has()`, a rule names what it styles by class, id or attribute: `.card:has(input) svg` slows every page (`hasSelectorSubject.test.js`) |
| `spa/public/` | `theme-boot.js`, service worker, manifest, icons |

### One icon per thing

`core/icons.js` names each kind of thing the app shows for the thing, not for
its glyph: `ICON_PROJECT`, `ICON_WORKSPACE`, `ICON_AGENT`, `ICON_TASK`,
`ICON_REVIEW`, `ICON_SECRET` and the rest of its first section. Every surface
that lists, opens or creates one uses that name. A button that creates one wears
`newIcon(ICON_…)` (`core/newIcon.js`), the same icon with a small plus. The Git
branch icon is for branches only, the folder for files, and the padlock for what
is locked or private. Provider logos and task status marks are not in the set.
A task's progress rows wear `ICON_STOP_SIGN` for what it waits on, `ICON_TASK`
for its sub-tasks and `ICON_FLAG_CHECKERED` for what it blocks. The checkered
flag is our own drawing, `assets/flag-checkered.svg`: three by two squares,
because Lucide has none and more squares blur at 14px.

### Project and agent icons

The Project Builder, identified by `core/projectPin.js`, inherits the project
badge. Other agents default to their current provider. With no custom choice,
the Agents menu and search keep their robot, the strip keeps its initials
or patterns, and an unknown provider keeps the neutral mark. The Project
Builder's badge tooltip identifies its provider. Letter badges stay at least
16px. Creation controls and the provider picker still use generic icons.

`agentIconHtml` in `core/harnessIcon.js` resolves each agent's choice, including
live inheritance after a project edit or provider reset. The project badge in
`core/environmentIdentity.js` uses the device and project IDs for overrides.
Only the colour of the default letters is shared by sibling projects through
their environment key. `test/thingIcons.test.js` checks the shared renderers.

`icons.v1` is optional on both WebRTC and HTTPS. The app reads choices and
opaque revisions with `icon.list` and requests missing image bytes separately
by owner and revision with `icon.read`. Both read on the shared SQL lane.
IndexedDB stores the directory and its matching images together per device.
The app loads them before the first cached paint and revokes page-local image
URLs when a revision disappears. A successful `icon.set` invalidates the
list with `icons.changed`. Neither the list nor the event carries image bytes.
No task, message or activity changes. A missing capability hides editing.
The bridge holds one SQLite row per override, including the PNG if present.
Replacing the choice, clearing it and retiring its owner discard those bytes.
The browser crops local PNG, JPEG or WebP input (10 MiB, 25 megapixels) to a
128px square. The bridge accepts a static 128 × 128 PNG of at most 96 KiB and
stores a new encoding from pixels only. See the [security checks](<planning/v2/Identity Icons Security Checklist.md>)
and the [emoji data review](fixtures/icons/README.md).

`core/identityIcons.js` reads the device's cached choices and matching
image revisions before the shell paints. The mirror follows IndexedDB writes
between tabs. Rendering uses only this local projection. Missing bytes use
the owner's default. Neither a stale request nor a provider or project
change can turn a live choice into a copy.

### Header navigation

`#view-head` in `spa/index.html` holds the breadcrumb toolbar and
`nav#dir-rail`, the faces of the project or workspace on screen with its
Settings. `spa/src/core/directoryRail.js` paints the navigation once, as one set
of buttons, and the sheets choose its shape by container queries on the head's
own width, so a docked panel counts and no script measures anything:

| head width | navigation | breadcrumbs |
| --- | --- | --- |
| 760px and up | icons with labels | project and workspace names |
| 560 to 760px | icons, named by tooltip and accessible name | the same |
| under 560px | one trigger (`[data-rail-menu]`) opening `.dirmenu`, icons with labels | the project's name, or its icon beside the workspace's name |

The Agents button is an icon and caret at every width, named "Agents in
{project}". The project crumb stays a link at every width, named "Open project
{name} · {machine}"; under 560px an open workspace hides the machine's chip with
the project's name, and that name and the tooltip still say it. A phone's branch
row with a split button hides the chip the same way. The desktop voice controls
are not in this row. They stand in `#status-tools`, in `#voice-desktop` left of
the connection indicator (#674). `layout.css` shortens the console's head by
`--status-room`, which holds their width while they show, so the terminal tabs
scroll beside them. On a short bar the source picker narrows first, and the "Was
that for voice?" question stands over the controls instead of beside them.
`directoryRailMenu.js` owns the menu:
opening, closing on a choice, Escape, an outside press or a wider head, and
where focus goes. The list column's toggle stands at the navigation's end and
hides where that column is a drawer. The shapes and widths are held by
`spa/test/browser/headerNavigationLayout.test.js`.

### Phone bottom bar

Phones through 520 px have one `#phone-bottom-bar` outside `#shell` (#2148).
`core/phoneBottomBar.js` moves the existing console region and status tools at
the phone breakpoint. The page, Inbox, agent chat, task discussion and
settings keep those same elements as the reader moves between them. Device
status stays at the right edge with its menu above the current surface.
Add folder and waiting-screen Transport use the app's focus trap while
keeping device status and live voice controls reachable by pointer. Notices
stack below open menus.

The initial stylesheet reserves space in the shell for the bar's 44 px
controls and the bottom safe area. The empty conversation card sizes to
that shell too, so it can open while a chat is still loading. Where only
the visual viewport resizes, the footer also reserves the keyboard inset so
the reading pane and composer fit above it. The phone chat lets the composer
clearance scroll with the transcript. On a short scrollport the speaker line
scrolls with its message to keep that last line in view.

The console on the left still follows the page's cached project or workspace
records. `core/phoneConsoleMenu.js` compares the console head's intrinsic width
with the actual space left by voice and device status. The overflow menu shows
the selected terminal and calls the same open, close, create and size actions
as the inline controls. When the Inbox or a conversation is visible on a phone,
the console menu closes and the controls in the bar hide. A half-height console
takes space above the bar. A full-height console covers the chat and Inbox and
keeps its controls available. Shrinking or closing it reveals the same conversation
and its draft. When the console controls hide, focus moves from those controls to
the visible panel itself. Closing the panel brings the controls back with the same
terminal selected. The terminal keeps keyboard focus across the breakpoint even
when the browser lacks `moveBefore`.

On phones, `mountVoiceControls` places Start in the bar and gives a running
session its shared wave, microphone and Stop controls. The wave opens one panel
with the input mode, hold controls, the offer to answer what voice heard and a
link to Voice settings. Voice approvals open over the conversation.
Both presentations bind to the one voice controller. Of the bar's controls,
only device status renders from the connection state machine.
Mute takes effect during startup before microphone capture can begin.
Mute and Stop stay available over app confirmations on either layout.
Push to talk shows a plain microphone while waiting for a hold, and a
shortcut hold ends when the viewport crosses the phone breakpoint.

### Project workspace surfaces

The project view (`spa/src/views/projectView.js`) has Tasks, Changes and Files
faces on one kept shell, then one face for each page its agents published
([Project pages and assets](#project-pages-and-assets)). Tasks remains project-wide and is the canonical project
URL's default. The project's workspaces are managed in Project settings →
Workspaces (`spa/src/views/projectWorkspaces.js`, mounted by
`projectSettingsPage.js`), which lists named child workspaces only; its
lifecycle, size, filtering, Done and Reclaim controls do not describe the
original sources. `projectWorkspacesRoute` in `projectSettingsRoute.js` names
that section for every caller, including Manage workspaces in the Agents menu, and
`router.js` reads an old `/project/<id>/workspaces` link as the same place.
Moving between workspaces stays in the Agents menu. The project has no synthetic workspace record. `projectRailState.js`
remembers local returns by device/project, including the Changes source and
commit. Explicit links take precedence. The toolbar shows the project and workspace,
and the task heading supplies the Tasks parent from the URL. The project breadcrumb
restores the saved project face, and the workspace name links to the workspace.
**Agents** follows them on every project route. Its menu lists the project's own
agents, then under **Workspaces**, whose + creates one, every workspace with the
agents working in it branched below it and a chevron that opens it.
The current workspace comes first. The others sort by their agents' newest
chat turn. When those dates tie or both are missing, the most recently
visited workspace comes first, then the newest workspace, then the key
breaks any remaining tie. Within each roster pinned agents come first, then
agents sort by the same message date and key. `agentMenuModel.js` holds the
order while the menu is open. Live updates change rows in place and new rows
are appended. Agents nobody
follows (`watched` is false) are listed only under Show background agents, which
is unchecked each time the menu opens. Their messages still count, and
hiding them never hides their workspace. Choosing an agent opens both its chat
and the workspace or project that owns it. Finished workspaces stay folded, and creation and
management stay with that project. A new agent starts from the agent icon with a
+: beside the search it opens the Inbox's new-agent form (`inboxCreate.js`) on
the project, which also offers a workspace, and on a workspace's row it opens a
new chat there. At the end of each workspace's row, before its buttons, are its
agent counts, foreground then background, which neither a search nor the
checkbox changes. An agent's robot is its status: `agentStanding.js` reads
it from the roster record, and the row says it in words only in its accessible
name and tooltip.
`agentMenuView.js` draws the rows, read from the cached rosters through
`everyAgentRow`. The workspace actions menu
targets the actual workspace in the route using its cached review capabilities.
`navigationModel.js` and `navigationRoutes.js` share cached destinations and
return behavior. Named children use their given workspace names.

One search (`globalSearch.js`) finds agents, tasks, projects and workspaces on
every device, under All or a tab for each. The Inbox's search icon opens it
over the Inbox. Ctrl+K or ⌘K (`searchShortcut.js`) opens it centered on any
route, with the Inbox hidden too, and moves an open inline search there with its
query and tab. The shortcut works in chat and task composers. It leaves
terminals, code editors, IME composition, handled keys and other open dialogs
alone. Escape puts focus and the caret back.
`globalSearchSources.js` reads the cached rosters, task lists and navigation
catalog and ignores the Inbox filters. Agents don't have to be watched. Tasks
come from the lists this browser has cached, matched by title or `#number`, and
the results say when some projects have no cached list. `globalSearchModel.js`
ranks and tabs the rows. After match quality and finished status, agents
sort by chat turn and tasks by comment. Projects and workspaces keep their
navigation recency. `globalSearchRows.js` and `globalSearchView.js` draw
them, and `toolbar.js` opens the chosen row on its own device.

A workspace the bridge reports as `recovery_blocked` reads "Needs manual
recovery" in every list, in place of its work summary (`workspaceTroubleText` in
`workspaceModel.js`). No RPC puts it back and the bridge refuses changes to it,
so the SPA withholds lock, rename, directories, Reclaim, delete, Git
initialization and new reviews, and does not offer it to new agents. A review
it already has stays readable. `workspaceRecoveryNotice.js` stands above every
face of the workspace, naming where its files were kept and opening Files. All
of it follows the cached status and goes when that status does.

`spa/src/views/projectChanges.js` mounts the shared kept directory panes from
`workspaceChanges.js`, one per configured source. Each Git pane works on that
source's actual checkout HEAD, with ordinary history and commit-all actions,
without isolated-workspace review semantics. The context names the shared
checkout, configured base and cached sync outcome separately from HEAD. Plain
folders remain visible with an honest no-Git explanation and no initialization
action. A Changes diff opens Files with the same source, path and line.

Project list cache writes reconcile added, relabelled, removed and moved sources
in place. Surviving panes keep their drafts, selected commits and scroll; moving
a source gives it a new location namespace. Face changes retain the shell's
conversation and console. The project-worker rail is described below.

The project and its project-hosted task pages share `console: {kind: "project"}`
in `shell.js`. The bottom Console tray opens the existing console and never
creates a shell; the header navigation has no separate Terminal entry.
`projectConsole.js` paints source-labelled tabs from each
source's `terminals` cache record at device/project/source/captured-path addresses.
Every source in the routed project requests realtime terminal delivery at
foreground priority. WebRTC also requests every off-route source. On HTTPS,
the sync tier requests at most two off-route sources per device at background
priority. The logical subscription budget admits routed terminal watches
before off-route terminal watches and gives both groups lower admission
priority than the core subscriptions. Roster reads still cover every source.
`projectConsole.js` re-reads only its project/support/source-terminal cache records;
create and close commit and read back independently of background collectors,
guarded by an applied generation.
A remembered source picker chooses only the next new shell. It stays visible
even with one cached source, with the Files folder glyph inside the control
before its name. Its fixed width avoids layout shifts as sources change.
Changing it or changing faces leaves the selected shell and pane standing.
Explicit tab close uses the tab's captured source assertion and updates only that roster. Collapse
and navigation detach client screens without closing server shells.
Opening and collapsing slide the tray, which can carry a button out from under a
held press. `movedButtonPress.js` gives that click back to the button when the
pointer stayed still; both consoles mount it and stop it when disposed.

`projectTerminalSupport.js` remembers `term.projectSources` for cold rendering.
`projectTerminalRpc.js` checks the current compatible greeting and exact cached
source membership before list/create/attach/close, including reconnect attach.
Unsupported bridges retain cached tabs and an update notice, receiving no new
terminal selectors. The shared terminal manager fences requests and pane input
against device changes. Pane cancellation crosses connection waits, source/greeting
validation and attach replies; detach releases only the requesting registration.
Failed or cancelled pane setup releases every acquired terminal resource. Channel
recovery stays in the terminal lifecycle; the project console neither reads
connection status nor changes its presentation on disconnect/reconnect.
`cacheSync.js` keeps up to two original-source terminal subscriptions per device
when `changes.projectSources` is present, preferring sources in the routed
project. The existing wire names one exact original source per subscription.
The SPA yields these optional subscriptions first when the HTTPS budget fills.
On sync/reconnect, `syncPhases.js`
reads all source terminal rosters after the foreground and inbox, through the
same two background streams as checkout warming. Their exact terminal record
identities share the planner's completion and visibility promotion, so an
unrelated source reply never blocks a newly selected foreground. Source push
and list writes check membership/location transactionally and keep equal IDs on
other devices and paths separate. When navigation brings a source into coverage
or the bridge accepts deferred coverage, the cache reads the affected rosters.

Commit drafts keep device and account-epoch ownership in the in-memory stash
as well as their device-scoped `build-ui` records. Old account panes cannot
publish or clear a replacement account's draft after reset. Account reset
retires live UI writers and clears the page-exit journal before wiping `build-ui`,
so a remount cannot replay the previous account's pending text. A moved or removed
source's saved commit message remains under its old project/source/location
address. `projectChangesDrafts.js` exposes those messages in read-only recovery
fields labelled with the old path, for explicit copying; it never attaches them
to a replacement source's commit action. Recovery listens to UI-store writes so
a draft flushed during reconciliation becomes visible, and a restored exact
source/location resumes normal draft ownership. Source/location namespaces are
independent of bridge capabilities. Older project-only drafts appear as read-only
recovery fields with an unknown source location, for explicit copying rather than
assignment to today's primary source. Changes deep links keep their requested
source and commit until the source location resolves from the project cache;
commit-only links wait for the default source.
If a requested source is absent from a populated cached roster, surviving
sources still mount alongside a visible missing-source warning. The URL and
requested commit remain pending until that exact source resolves or the user
chooses a surviving source; the missing source's commit is never applied to it.

Source Git records use `directoryCacheId`'s project/source/captured-location
entity inside the device cache scope; status keys alone never select a source.
`cacheSync.js` verifies the source against cached project membership
before writing pushed records and keeps legacy project records separate.
Source-qualified subscriptions match device, project, source and captured path.
Git panes select event coverage separately from their stable storage/RPC scope:
bridges without `changes.projectSources` retain board/state subscriptions, while
source-capable sessions use exact source/Git subscriptions. Greetings reconcile
that coverage without moving draft addresses or weakening captured-path guards.
The mounted pane writes read results to the cache before painting; disposal and
conditional writes fence obsolete reads. Source moves cannot apply an old reply
to the replacement namespace. `projectChangesRpc.js` captures the opened source
and rechecks membership/location and current capabilities at dispatch, including
after a queued greeting. Stale source writes refuse instead of following a move.

### Project Builders and rosters

The Inbox action strip and the conversation menu open the same **Edit
agent** dialog. They read `agent.rename` from the device's cached methods.
Saving checks the current greeting and sends the roster owner, agent ID
and normalized name. A reply updates the captured roster only if nothing
else has written it meanwhile. A push updates the same cache, including
on other clients. A rename leaves message dates, unread markers and
the harness session alone.

A user name overrides the previous automatic name on the agent record.
It survives restart, reset and provider changes. The agent's `set_name`
cannot replace it. Clearing it with an empty name allows self-naming again
and restores the previous automatic name when available. Older records
have no attribution, so saving an existing name also establishes ownership.

A Project Builder is the pinned coordinator and uses its chosen name when
present. Otherwise the bridge derives the full project name plus ` Builder` at read time
(`project_roster::coordinator_name`). It collapses whitespace, keeps an
existing final word “Builder” in any case, and uses “Project Builder” for an empty
project name. The 24-character limit applies only to chosen names. The
roster and durable task identities retain only chosen names, so a project
rename changes the default and reading a new coordinator leaves it untouched.
Outgoing messages capture the sender's name at send time.

The SPA uses `projectAgentName` in `agentName.js` for older cached rows.
The Inbox, rail, task actors, mentions and voice directory identify the pin
separately from its workers. Voice accepts “project builder” and “Trailhead
builder” for Trailhead Builder, along with the older “project agent”,
“Trailhead agent” and “Trailhead bot”. A role shared by multiple agents still
requires disambiguation. Settings search accepts both “project builder” and
“project agent”.

The Agents menu lists the Project Builder and its workers, with
unwatched workers under Show background agents. Choosing an agent that goes with
the open page only changes the chat: the page is not left, so its scroll, tabs
and unsaved edits stay and Back has no new step. A Project Builder or worker goes
with every page of its project, a workspace agent with its workspace's pages and
its project's task list and tasks. Any other agent brings its own page along
(`agentPick.js`, also behind the menu on the shade over a chat). The Inbox lists watched
conversations. There is no separate roster view: the router ignores the
`agentView=overview` that older links carry, so they open the page they name.
The pin's identity comes from `pinned_agent_id`, independently of roster
ordering. The assignee picker includes workers
from that exact project's complete cached roster, with new-worker assignment
separately gated by `tasks.assignProjectAgent`.

`projectAgentsCache.js` stores complete rosters at
`deviceId|entityId|project-agents` separately from legacy pinned-only rows.
The per-device `project-agents-support` record holds the greeting's
`agents.projectWorkers` and `tasks.assignProjectAgent` support. Rendering reads
support and roster together; a valid roster must name that exact owner and a
pin present in its agents. Without cached support it paints only the legacy
pin. Current greetings additionally gate worker creation and new-worker task
assignment, including a retained picker caller after a capability downgrade.
A board read can supply a full digest for the pin alone. In that case
`scopedDeviceRuntime.js` clears any obsolete message date omitted from
the pin's digest and preserves workers absent from the board row. Partial
activity updates leave missing message dates alone.

An agent conversation uses the topic as its title, with the agent icon and
name below it. The rail shows “Starting” while an agent sets its topic.
Without a heading, the name serves as the title and the icon stays below.
Only the topic changes during title animation. In a hosted chat, `chatHeader.js`
links the folders icon and project name together in the action bar.
Workspace agents also link their workspace below the title. A rail on its
own page has no action bar, so it keeps the project or workspace link below
the title.

When the Inbox list and chat share a panel, the action bar also carries Back
and the Layout button (Close on a phone). In two columns the list stays
visible beside the chat. The compact heading keeps the project breadcrumb
(including the number for a task) and hides Back and Layout.

An explicit cached
`projectWorkers: false` shows “Update this device to use project workers.”
on a project host; unknown support and workspace pins keep
that notice absent. Rendering the notice does not replace the mounted
composer or thread, and never waits for connection state.

`cachedFeedView()` projects complete rosters onto `projects[].projectRoster`;
`projectRosterRows()` supplies complete owner rows to lineage, task activity,
attention and sync without replacing pinned-only inbox summaries. Lineage and
the task feed hear both roster and support invalidations; task activity follows canonical
conversation addresses, and watched-task running state follows the exact
worker or persisted pin. Route discovery keeps its separate legacy owner-list
path, so reading every worker roster never delays finding the selected
conversation. The rail's `railWorkItem.js` reads the same complete
record on project hosts and filters it to the exact pin on a workspace host.

A device journal can discover a newly created worker before its roster has
runtime observations. When the cached digest omits `has_terminal`, the rail
uses the known headless provider to keep chat visible. The open chat retains
its body and composer as the provisional worker gains its thread ID, and its
visible reader follows the created conversation for live updates.

A scoped `board.list` pull refreshes runtime fields on matching cached rows and
conversation generations. Unwatched workspaces can appear only in `runs`.
Where both collections contain the owner, `items` supplies the detailed agent
digest. Entity state pushes supersede older pulls. A stopped agent, or an agent
missing from a complete roster, loses its cached working flag and clock.
A project's board row and ordinary state push carry only its pin, even when
the wire calls the row a branch. When the current device greeting advertises
`agents.projectWorkerSurfaces`, project chat opts into `include_surfaces` on
its `agent.list` roster to read live and finished activity for workers. An
older bridge receives the compact request, and a zero running count there
clears cached worker activity after downgrade. The journal continues to own
membership. MCP agent lists carry compact activity, and `workspace.get`
supplies workspace detail.

Agent digests carry compact `surface_activity` with the running harness-agent
count, background-work flag, and earliest observed start. A zero summary clears
old activity after recovery even when the lean digest omits surface details.
Older bridges can still supply activity through detailed surfaces. The rail
and its descendant summaries redraw when the cache publishes these observations.

The inbox derives project activity from the same complete roster and cached
lineage as chat, including workers absent from pinned-only board rows. Lineage
deduplicates canonical conversations within their owner before building child
lists or computing descendant totals, and resolves creator aliases to the same
canonical member. Both chat's Agents entries and inbox counts therefore list a
spawned conversation once, even when its roster repeats it. Derived
rollups decorate feed copies of both board agents and complete project agents;
they never rewrite cache records. A complete project's running count sums each
independent roster agent's own running loop and running panel rows, counting
roster descendants on their ancestor's panel only once. An idle pin with three
running workers says “3 running”; its own running loop adds one. Independent
project workers also contribute, while workspace and legacy roster counts keep
their existing per-member meaning. Rows with running activity or conversation
history omit the empty “Getting started” fallback, retaining any Git or
pending-operation facts. History comes from the conversation's own session,
with legacy activity timestamps used only when that session is not explicitly
empty; project-wide activity and creation anchors do not establish history.
Topic and ordering still come from the pinned identity and the project
conversation's own session.

Roster pulls use the sync planner and its two shared background wire slots.
The selected project's roster has foreground authority; unrelated held roster
replies cannot delay selected thread, Git or task recovery. Landing a complete
roster extends that pass's conversation jobs before it reads worker histories.
Account selection and Recent expiry run once per pass; each roster completion
updates only its owner's selection and diagnostic counts. The roster's cache
write still publishes immediately, independently of other owners' roster reads.
State and thread invalidations refresh the complete record through the same
scheduler. Roster admission captures every named thread generation and checks
the roster write and those generation records in one transaction; a late
pre-reset reply cannot restore a retired worker conversation. Removal and
reset target the exact worker, preserving sibling and pin drafts.

When a project/workspace host changes while the route explicitly selects
the same canonical pin, the shell retargets the mounted rail instead of
disposing it. The composer, thread and focus remain mounted throughout
navigation; the viewing
workspace and host-specific console change with the host. A different
agent, device or repository still selects its own controller.

`projectActor.js` supplies shared purpose checks for task rows, comments,
avatars and thread notices. Durable `TaskAgentIdentity.project_role` survives
removal; older stored identities are backfilled from a persisted roster role
when one is available. A recovered project purpose clears synthetic workspace
identity fields, including fields retained by older snapshots: the owner's
scratch directory is not a named workspace. A named worker keeps its own name
and harness mark. An unnamed worker uses its captured ordinal and harness;
an older captured
identity with unknown purpose uses the same generic presentation unless exact
cached membership confirms the pin. Deleted identities retain their label and
have no conversation link.

### Files

Workspace directory edits publish their completed workspace result to the
shared `workspaces` cache list as well as the settings sheet's detail record.
The mounted workspace view listens to that list: Files reconciles its roots
in place, and Changes reconciles its tabs and kept directory surfaces. A
pending directory is listed immediately and loads its tree or Git surface
when the cache says it is ready. Removing a directory disposes its readers;
other roots, the open file, the selected surviving tab and the console retain
their state.

The Files explorer shares directory upload and New folder actions across
workspace sources, project sources and checkouts. `spa/src/core/filesUploads.js`
mounts them from cached upload capabilities; `fileUploadRpc.js` checks the
current greeting when starting a write. Their SVG actions appear on hover or
keyboard focus; right-click, Context Menu / Shift+F10, or a stationary touch hold opens
`fileContextMenu.js`, reusing `longPress.js` and the shared menu chrome. File
rows offer a binary-safe download through `fileDownload.js`; directory rows
reuse the scoped upload picker and inline New directory flow. Downloads use one
stream where the connection offers it, otherwise version-checked body pages.
Older bridges refuse incomplete results. Folder downloads are not offered.
Ordinary taps retain their navigation behavior.
`fileUploads.js` owns an in-memory
queue per device, streams at most two files with sequential acknowledged chunks,
and keeps completed metadata in `ui-uploads` for 30 minutes. Directory drops
create each parent before uploading its files. Successful writes invalidate
their parent listing even after navigation; a mounted tree relists and reveals
the entry rather than depending on a files push, which can omit ignored paths.
`fileUploadTray.js` paints progress, cancellation, retry and explicit replacement
from that queue in a collapsible card inside the preview pane. Account reset
and device retirement cancel and clear the queue; a reload restores only recent
metadata, never file bytes or live upload sessions.

`fileTransfer.js` sends one slice at a time per transfer at background priority.
Slices start at 1 MiB, shrink to as little as 64 KiB on slow connections and
grow again as acknowledgments speed up. The same loop drives chat and task attachments above 5 MiB. Older
bridges keep their 5 MiB attachment and 256 MiB Files limits. While uploads
are pending, task forms disable Submit. Chat explains the wait when Send or
Enter is pressed and keeps the draft intact. Completion
requires another explicit Send. On reconnect the page repeats begin and
continues at the bridge's offset. Cancel and Retry remain local to the file.

`streamDownload.js` saves files above the 5 MiB body threshold through a
writable file handle or a single-use service worker response under
`/app/.download/`. The browser pulls one page at a time. The tab must stay
open. If neither mechanism is available the page explains why it cannot save
the file. Drawing a message never fetches an oversized attachment body.

`assetSave.js` saves a file from one stream when its caller passes an opener.
It checks the length, holds the last bytes back until the stream ends cleanly
and discards the output if the stream fails, the file changed or the owner has
let go. The owner's and the session's signals end a save while it is queued,
reading or writing, and a chosen file is replaced only if both are still live
after the last write. Closing a preview does not end its save. A refused stream is never retried as pages. Files, chat and task saves
use a stream whenever the connection offers one, and pages otherwise. Bytes the
page already holds, and a task file's stored copy, are saved without a request,
but only when they are the length on record. An answer of another length is
refused, not saved.

### References and diff links

`markdownRefs.js` parses Build references; `markdownLinks.js` resolves them
through the account-wide cached reference index and uses `hashFromRoute` for
all destinations. Unresolved references remain readable text. Existing task
(`#42`, `#42/c/<id>`), file (`[[<workspace>:<path>#L10]]`) and whole-commit
(`[[<workspace>:commit:<sha>]]`) forms retain their meaning.

Every form is also an address for a link with words: `[words](#42/c/<id>)`,
`[words](@agent:<id>)`, `[words]([[<workspace>:<path>]])`. `markdownWebLinks.js`
reads the link and offers its address to `wordedReference` in
`markdownLinks.js`, which resolves it like the bare form and keeps the author's
words. A missing target marks the words as missing; while nothing can answer
yet, the words stand alone. `[words](#42)` is the task unless the same document
has a heading whose anchor is `42`. Plain previews show only the words.

`[[<workspace>:commit:<sha>:<path>#L42]]` opens Changes with
`?commit=<sha>&path=<path>&side=new&line=42`. `#old-L42` selects the old side;
without an anchor it selects the file. SHA prefixes keep the existing 4–40 hex
rule. Directory-qualified workspace names retain their usual source resolution.
The Changes pane uses `git.show` with `paths` only when `git.showPaths` is
advertised, otherwise it reads the whole commit. Filtered patch records have
separate cache identities so they cannot replace a whole-commit patch. Cached
patches paint and reveal their file and line before any live refresh settles.

`[[#<task>:r<N>:<range>:<dir>:<path>#L42]]` opens a saved review comparison.
`<range>` is `all`, `since`, or `commit/<sha>`; `<dir>` is the saved directory
id, copied exactly from `get_review`/`read_review`. Review links always pass their selection through `reviewRoutePath` via the
router. An omitted directory (`[[#969:r3:all:src/file.js]]`) resolves only when
that revision has one directory. Without cached revision metadata the link
retains its raw file reference in `?fileRef=…`; opening the review resolves it
when the record arrives and canonicalizes to the normal directory/path URL. An
unknown directory opens that revision’s All changes view with a short file-not-found
notice. The reference index observes saved review metadata changes; known tasks
retain clickable review references before that metadata arrives.
Abbreviated review commit SHAs resolve against the selected revision and
directory's cached commit list before reading a diff or selecting a patch cache
key. A unique match from a complete list becomes the full OID in the canonical
URL through `markRoute`; the message text remains unchanged. Missing metadata
or a partial commit list keeps resolution pending. Ambiguous or missing matches
open All changes with a notice.
Both side anchors work in review links. References to the mounted task review
select and reveal in place through `markRoute`, keeping the task page mounted.

The review prefix `#<digits>:r<N>:<range>` is reserved inside brackets; a
workspace whose name collides uses its id. The resolver prefers the longest cached directory id
prefix, because saved directory ids normally contain colons themselves. A single
remaining field is an omitted-directory path; otherwise the first field is the
directory token and remaining colons stay in the path. A directory token may
percent-encode delimiters; paths remain literal. A review path containing a colon
therefore names its directory explicitly. Commit-file paths keep colons after the SHA delimiter.
The bridge has no wiki-reference parser; its shared MCP descriptions, link
markup note and conversation protocol document these shapes. Explicit agent
mention extraction and typed thread references retain their existing scope.

### Render from cache

**The rule.** All new SPA code follows it:

> Everything draws from the cache. A corollary is that nothing draws based on
> the status of a connection. All rendering assumes the local cache is up to
> date and is never aware of the connection state machine's status unless a
> render state showing that status is deemed necessary (generally never). If
> the device is connecting, everything renders from the local cache as if it
> is connected.

In practice:

- Pulls and pushes write to the cache, and the views holding those records
  redraw.
- No view waits on the wire to show what is already known.
- No view branches on whether a device is connected, connecting or away.

The cached alert record also says whether the device supports snoozing a
single alert. `alertStore.js` previews the choice on its current revision in
memory. The reply updates the cache, a refusal removes the preview and a
newer push wins either way. `snoozeClock.js` redraws at the earliest deadline
and checks the clock on resume, including when the device is offline.

File-change hints mark matching cached file bodies stale, including inactive
tabs. The selected reader refreshes through the cache. An open preview keeps
its current paint while the read is pending. Reopening a stale file paints the
cached body immediately and refreshes it through the cache. Each hint advances
the file record's write stamp, including when the selected file's first read is
pending. Background refreshes coalesce per file. Original project sources hold
their own file subscriptions when the bridge supports them because board
subscriptions do not cover those paths.

Automated task deliveries render from cached messages as cards with an
action and the linked task number and title. Comment and verdict cards
open the original comment when its ID is available. Older comment notices
without an ID open the task. Assignment messages with an authored note
retain the full text in chat, and the bridge delivers and stores the full
body for every message.

The conversation menu's **Detail** group has independent **Activity** and
**Messages with other agents** switches. Both default off for Project Builders
and on elsewhere. `conversationDetail.js` reads the thread filter in
`build-ui` and applies it to cached items at paint time. Old `all`, `messages`
and `agent` choices map to both on, messages only and both off. Writes retain
a compatible `level` alongside the two flags. With only Activity on, an
older client sees `all`.

When Activity alone is on, messages to and from other agents appear as
expandable activity lines. Opening one shows the original message. A jump
opens the enclosing group and the line. A closed line counts toward read
progress. Alerts and option prompts keep their ordinary presentation.
Task notices, Build notices and task actions still group together under all
four settings. With Activity on they fold alongside calls and lifecycle
events between full messages. The bridge cuts a digest at every stored
message and lifecycle event, so one group
can span several digests, and opening it loads each one. The group's line names
its newest status line or tool call, after a red count of the blockers and
failures inside ("1 blocked, 2 failed"): `trouble` in `EVENT_META`, and notices
of a failed delivery or agent. A failed tool call is not counted. On a narrow
line the preview text goes first, then the date. Turning Activity off also
drops digests from the view, so groups count only the rows still shown. The
conversation reads the trailing run from the thread and activity caches. It
shows all actions through six. A longer run shows its newest five rows and a disclosure counting the hidden actions. A mixed run
holds the individual bridge digest spans for opening and for navigation into
a span that lean paging omitted. Live changes to the preview ease its height
and fade its rows while keeping the conversation at the reader's position.
Opening a thread, toggling a fold by hand and using reduced motion draw the
resulting preview immediately.

Voice agent settings paint each paired computer's last successful service inventory. The
inventory is scoped by account and device. A refresh needs a current greeting with
`voice.services.list` and `voice.services.v1`, plus the operation on HTTPS. Failed refreshes keep
the last observations. A complete empty list removes them. A refresh while voice is off reads
only the registrations and observations. A visible Voice agent panel can request readiness
checks while voice is enabled.

The local voice settings store keeps policies by account, device, service ID and binding. The
saved name is for display. The bridge supplies the binding and rechecks it at Start. The
matching legacy offer can migrate an existing policy once. A replacement binding requires
explicit selection and starts with its own default policy. Settings edits commit individually
in IndexedDB and a scoped edit checks the selection again inside its write transaction.
Changing the selected service ends the session. Start rechecks the current transport and policy
before it can send audio or context.

Environment lists live in per-device `environments` records, independently of
device-journal projections. `environmentCache.js` reserves an
`environment-list-order` token before each pull or carried board push; only
the newest admission may replace the list. A failed or missing list preserves
the last good rows; an explicit empty array clears them. Both sync paths pull
`environment.list` only with the current capability. Wizard targets and
navigation paint cached lists and `environment-support`; wizard drafts live in
`build-ui`, while progress paints the retained write-operation record. Closing
progress detaches the view and does not cancel or consume the attempt.

Review pages follow this rule for both legacy and pull-request storage modes.
Metadata is held in `task-review`; `taskReviewReads.js` adds
`task-review-commits`, `task-review-commit-changes` and
`task-review-since-changes` beside the existing `task-review-changes` listing.
Per-comparison patch records use `task-review-commit-patch` and
`task-review-since-patch`, while whole-range patches keep `task-review-patch`.
Every identity includes the task, saved revision and directory, with the
commit or since baseline added for those comparisons; Files keeps its saved
head tree and body records. Mounts paint successful saved comparisons, trees
and bodies directly, fetching missing or failed reads; non-Git live directories
retain their refresh behavior.
`refreshCachedReviews` refreshes metadata and previously visited commit and
comparison listings on reconnect, using the current capability check, read
ordering and removal fences. Refresh failures retain cached content, and
refreshing a read never replays a lifecycle or Git mutation.

Animated agent canvases share a frame loop and retain their measured CSS box
between frames (`agentCanvas.js`, `canvasGeometry.js`). A ResizeObserver
invalidates the measurement and repaints even an idle canvas when its size
changes. Animation therefore does not force layout after every cache paint.
Engines without that observer retain the per-paint measurement fallback.

Thread attachment tiles use cached message descriptors and held media bodies
for user messages, agent replies and expanded outgoing agent messages (#696).
The shared attachment loader fills missing bodies; the same image lightbox and
download controls serve all three. The task and thread readers validate each
base64 range and count its bytes from the encoded text. `mediaBlob.js` decodes
cached pages with `base64.js`, builds one Blob and releases the in-memory pages
once that Blob is ready. Large previews yield between batches of pages so the
browser can handle input during preparation. Message role and connection status do not
gate attachment display. Until a picture or video is here, and whenever it will
not be, one placeholder card stands for it (`mediaPlaceholder.js`): loading,
waiting for the computer, or failed with a reason and a Retry, which a file that
is gone leaves out. The phase comes from what the fetch answered, never from the
connection, and each surface keeps it (`attachmentStates.js`) so a repaint draws
the same card; held bytes show no card. `threadAttachments.js` wires the tiles,
and `taskAttachmentTiles.js` owns a task's. The lightbox, Files, reviews and
Markdown web images use the same card through `mediaCover.js`, which lays it
over an `<img>` or `<video>` as its next sibling. `attachmentDownload.js` saves attachments: a chip that
opens nothing in one press, and a posted file from the lightbox's Download, which always
means the item showing and drops a press the reader has moved on from. The
lightbox offers Download only where its opener passes `downloadable`; a
composer's draft preview passes `onRemove` instead.

The lightbox (`threadAttachmentLightbox.js`) is the dialog round every kind of
file: the steps, Download, focus, the placeholder card and Back, which closes it
(`overlayHistory.js` gives it a history entry at the same address). Opening
another chat closes it too (`conversationHost.js`), and since a chat writes over
the current entry's address, the entry is then kept, not gone back past. What a kind
looks like in it is a view in `attachmentViews.js`, which `open`s a body and
answers an element and how to dispose of it. The dialog fades in at its
final size. Pictures, videos and placeholder cards float on the scrim
(`styles/attachmentPreview.css`). Empty space passes presses through to the
scrim, so `lightboxInput.js` listens there for swipes, excluding controls
and content that scrolls sideways. Only a mounted reading view gets a window.
Its title shares a grid row with the gallery actions. Pictures and videos
keep the filename extension visible in the toolbar. On phones the preview
keeps its labelled actions and chevrons below the top safe area. When the
bottom bar is visible, the scrim supplies the height for the preview and its
media, and the bar reserves the bottom safe area.
`attachmentPreviewKinds.js` chooses
the kind. The bridge sends HTML and anything it cannot vouch for as
`application/octet-stream`, so the name decides where the type says nothing, and
null means the chip downloads. That covers `.env` files, an SVG not typed as a
picture, and every binary format without a view.

The lightbox, Files and review file previews use `videoPlayer.js` (#846).
It binds to a mounted video with the existing Blob source. It makes no file
requests. Thumbnails stay still, and audio keeps native controls. Unless
reduced motion is set, the player tries to start with sound, retries muted
on a policy refusal and offers Play if that also fails. Only the Loop
preference is saved locally. Arrow keys seek inside the player (the volume
slider keeps its own arrows) and step between attachments outside it. A drag
on a control stays with the player. Escape still belongs to the dialog.
The inset controls overlay the video. Pointer focus keeps shortcuts active
without a ring, and keyboard focus reveals the controls. While playing, an
animation frame reads the media clock for the seek thumb and fill. Labels
change only on whole seconds. A pointer drag owns the scrubber until release.
Buffering, seeking, pause, end, a hidden page or a faded bar stop the frame
loop. Reduced motion keeps media-event updates only. The bar blurs the image
beneath it, and the scrim skips the full-page blur during video playback.
`mediaBlob.js` releases the player with the URL on replacement or removal.
The lightbox disposes the current view as soon as dismissal starts, before
the closing animation finishes.

Markdown, HTML, code and text share `documentPreview.js` (#582). It decodes the
bytes as strict UTF-8, and a file that is not text gets the failed card and
Download, whatever its name says. Rendering is what Files and reviews use:
`markdownHtml`, `sourceRowsHtml`, and for HTML the sandboxed shell through
`htmlPreviewHtml` and `bindHtmlPreviews`. `documentFrame.js` is the header, the
notice and the part that scrolls, for any document view. Source is drawn and
highlighted a part at a time as the reader nears it (`progressiveSource.js`). A
file over `PREVIEW_MAX_BYTES` (1 MiB) is asked for with `firstPart`, which reads
one range; its start is shown as source with a notice, and is kept apart from
the whole file, which only Download then reads. Markdown over
`MARKDOWN_MAX_BYTES` (256 KiB) opens as source, because rendering it would hold
a phone up.

PDFs are drawn by PDF.js in `pdfPreview.js` (#583), which `attachmentViews.js`
imports when one is opened; the library, its worker, fonts, character maps and
picture decoders are files of our own build and no part of the first load
(`planning/v2/PDF.js Dependency Review.md`). A PDF is untrusted, so
`pdfLibrary.js` starts the worker itself: where PDF.js would fall back to reading
the file on the page, the preview says the viewer could not be loaded and offers
Retry. `loadChunk.js` makes Retry ask again for a script or stylesheet of the
viewer that never arrived, which some browsers and the build's own loader
otherwise refuse until the page is reloaded. It cannot do that for a file the
viewer imports, so the viewer imports only files the app has already loaded.
Pages are pictures only. Links, forms and text have no layer, so nothing
in the file can be pressed, run or submitted, and nothing can be selected or
searched either. `pdfPages.js` gives every page its place at once and a canvas
only while it is near the view, one drawn at a time, at most 2^23 pixels each.
`pdfZoom.js` zooms by button, pinch and Ctrl with the wheel; the lightbox leaves
a touch with two fingers to it. A view can set `largest`, over which a file is
not read at all, and can answer `{ refusal }`, the card that says why: too large
(`PDF_MAX_BYTES`, 32 MiB), password-protected, or damaged. Past `PDF_MAX_PAGES`
(1000) a notice says how many are shown. `signal` tells a view still opening
that the reader has left.

User thread posts are ordered per conversation. Existing conversations save
the post and its captured destination in the thread cache before transport.
A device-local index of conversation addresses lets a fresh greeting find
pending posts without loading every transcript. A transaction claims the exact
text for transport and arbitrates concurrent edits or deletion. After a lost
reply the sender checks `thread.operation` and may retry the same operation ID
when the bridge reports it missing. A post that cannot be settled shows an
actionable delivery state. The local stand-in reads Sending before acceptance,
Queued after the bridge accepts it, and Sent when a receipt or canonical row
reports delivery. If transport claims a message while its editor is open, the
rail preserves the edit in the composer draft or offers it for copying beside
the original. Older stand-ins without a complete saved intent can be
checked against the bridge but cannot be replayed automatically.

Automatic conversation repair orders different thread IDs by their
generation revisions. A higher authoritative revision can replace a held
generation. Two different IDs with equal revisions have no ordering evidence,
as can happen after restoring or replacing a bridge store. The browser keeps
its generation checks until the bridge supplies ordered evidence.

When repair advances a conversation, the open composer carries its unsent
words to the current generation. Files and secrets retain their names and need
attaching to the new thread before Send; a secret staged for the old thread is
never sent to the new one. A deliberate clear discards the draft in every tab
of that browser: a marker saved before the request stops any tab carrying it,
and only a refused clear removes the marker. Another device cannot tell a clear
from a repair, so unsent words typed there move to its composer for the new
thread. Unacknowledged posts from the old generation stay visible as
failed or uncertain, with Edit and Dismiss and no transport retry.

An uncertain or failed post is headed by an alert icon and its delivery issue
in place of the avatar, name and time (`core/undeliveredPost.js`). It offers
Edit and Dismiss, and Retry when its saved intent can be sent again. Retry
takes its place in the ordered send queue on the press, under the same
operation ID, and rewrites the cached row as a fresh `sending` message at the
end of the conversation. The queued send waits for that write, so a message
sent meanwhile follows it; a write that fails gives up the place.
Repeat presses join nothing, and another failure returns to the same row. Edit
first saves the message text, attachment descriptors and viewing context in an
empty composer draft, then removes the row and focuses the composer. An
occupied draft leaves both the draft and the post in place. Dismiss leaves the
draft alone. Some interrupted posts also resume on reconnect when their saved
state allows it.
An unacknowledged post is removed from the thread cache immediately. If the
bridge had taken it after all, it arrives later as ordinary history. An
uncertain post the bridge has already numbered is history and has no actions,
except that one with a voice message offers Copy to draft. It warns that the
agent may already have the recording, needs an empty draft, leaves the row in
place and sends nothing.
Accepted failures use the versioned bridge dismissal marker so other clients
can remove cached copies. The timeline hides those markers. A forward read
with a truncated dismissal delta discards the stale window and reloads
the latest page while preserving the local outbox.

Secret attachments follow the same cache rule without sharing the file path.
`secretComposer.js` owns the shared attachment dialog, including one scope
selection and up to ten rows. A value can be revealed while its field has focus.
Submit validates all rows, wipes the fields, and stages rows in order. After a
partial upload, confirmed rows stay staged and the remaining values must be
re-entered. A retry of the same row keeps the request ID so the staging service
can recover a lost response. `secretExpiry.js` links the local date and time
preview to the exact duration in seconds. The duration starts when the secret
is attached or the message is sent. Dismissal wipes the live fields and any
values still waiting to stage.
`secretDrafts.js` stages and revokes descriptors, while `secretMetadataCache.js`
stores metadata-only environment, project and conversation-generation records.
Environment metadata has its own cache key even when names overlap; inherited
project reads explicitly opt in, and refusals retain the last cached rows.
Environment settings lists, revokes and audits those records. Add secret
navigates to an active member project's coordinator composer with environment
scope preselected (one: direct; several: choose; none: unavailable). Settings
never uploads or sends a message; the user's own send activates a grant.
Available project grants with a live inherited name show “overrides environment”. The composer
menu reads cached support, and current-greeting capability checks authorize
the actual create/revoke/post calls. Sent chips paint from the public references
on the cached message. Pending posts project those same fields from the draft,
keeping them separate from the secret IDs used for dispatch. The bridge echo
replaces them with its frozen references. A matching inventory ID supplies
current metadata and status. Without it, the frozen name, scope, lifetime and
expiry still render. `secrets.changed` only invalidates a scope and causes an
authoritative `secrets.list` refresh. No value enters IndexedDB, thread history,
push content or chip markup.

Task filing, body editing and task comments use the project-only mode of
`secretComposer.js`. `taskSecretForm.js` journals pending forms under account,
device, project, target and existing task ID, and keeps the draft UUID with
each attempt. The view reads pending text and staged chip descriptors from
that cache. `taskSecretSubmission.js` publishes canonical results and retires
the matching pending operation in one cache transaction. A body edit uses
its captured original body hash and ordered secret IDs. After a timeout or
reload the form replays its exact task receipt UUID and parameters under a
capable greeting. An exact stage lookup on the original opening can recover
metadata. Releasing an empty stage reservation waits for a later greeting.

`taskCommentSecrets.js` joins that form to a comment box: the attach option, the
chips, status and Discard, the pending row and the send. The task page and the
task chat both mount it, so a secret staged in one is on the draft in the other,
and each is addressed by its own task. The chat closes an open secret modal when
it leaves the screen or its task changes, which wipes a value still being typed.
Words written beside a staged secret are never sent without it.

**How it is built:**

- **The cache** is `spa/src/core/localCache.js`: one IndexedDB database
  (`build-cache`) whose record keys are addresses of the form
  `deviceId|entityId|kind|sub`. It has `readCached`, `writeCached`,
  `writeCachedIfNewer`, `mergeCached`, `evictEntity` and friends.
  `subscribeCache(prefix, listener)` announces every write to listeners on a
  matching prefix, and a `BroadcastChannel` carries the announcements to other
  tabs.
- **Pending writes** (#740, wire 3.24.0). `writeOperations.js` persists each
  normalized intent before transport in separate versioned operation/lease
  stores inside `build-cache`. The authenticated app shell supplies only the
  account UUID; operations are keyed by account, paired device, user principal
  and operation UUID. Without that identity the pending service is unavailable.
  Boot activates the account's projections before mounting cache readers.
  `readCached`/`readCachedMany` compose ordered local layers over canonical
  records; mutation helpers read the canonical records separately. Replica
  eviction never deletes pending intent. Explicit account reset clears it.
  BroadcastChannel announces committed operation changes, and an IndexedDB
  per-device tab lease suppresses duplicate transport. A single worker polls
  status in batches of at most 128 with jittered 1/2/5/10/30-second backoff.
  Each subscription replaces the whole set with the oldest 128 outstanding
  submissions; overflow stays on status polling, and terminal outcomes refill
  the set. Subscribe pagination continues through status with the same IDs.
  Subscriptions belong to the opening and carrier, so even a same-epoch carrier
  change re-establishes status and subscription coverage.
  Durable ack resolves the action successfully; a receipt does not. Loss,
  timeout and restart retain the same operation identity and accepted layers.
  A confirmation invalidation retains its layer until a fresh, guarded canonical
  read covers the publication's owner kind, ID, generation and sequence.
  Failed/unapplied removes only its layer; partial/unknown retains evidence.
  Named refresh obligations survive reload independently of overlays. This
  foundation consumes inline results; an unknown result reference remains
  unresolved and cannot become success or authorize retransmission.
  Expired-result tombstones retain their outcome and effect. Proven
  failed/unapplied tombstones remove only their layer and restore the draft;
  the expired operation ID never resolves successfully or executes again.
  Task comments and thread posts display cached operation errors beside the
  composer, retain the draft, and distinguish a new-action Retry from same-ID
  Check again. The method allowlist is empty until bridge execution slices enable
  methods; typed domain effects are extended together with those slices.
- **Compaction observations** (`compactionCache.js`, wire 3.22.0) refresh from
  authoritative scope reads and `agent.list` after `compaction.changed` or
  subscription acceptance. The invalidation names no replicated values.
  Because held ownership lists can be partial, the service refreshes all held
  compaction dependencies on that device and the invalidated settings scope
  even when cold. A burst shares one pass and one trailing pass; a new session
  bypasses an old stalled pass. Ordinary push fences and atomic record-write
  comparisons protect newer cache data, and greeting authority is rechecked
  inside the transaction. Agent updates merge only compaction observations,
  retaining unrelated roster fields and clearing removed overrides. Rendering
  support is the per-device `compaction-support` record from
  `compactionSupport.js`; dispatch requires the current greeting separately.
- **Project and environment settings** (#1306). Cache readers render into the
  mounted sheet body. The keyed patch compares successive renderings, retains
  source cards and secret actions by ID, and writes only changed markup.
  Embedded editors and remote or folder pickers own their live controls.
  Unsubmitted text and selection remain on the same inputs, and sheet
  scroll positions survive content updates.
- **Compaction editors** (#661). `scopedCompactionEditor.js` mounts the same five
  harness rows in device, project and workspace settings. It reads the scope's
  settings record and `compaction-support`; existing readers and invalidations
  own network refreshes. Drafts stay in the mounted editor, and project settings
  keeps its section mounted across surrounding sheet paints. Positive safe integers
  set an override; Inherit sends null. Setters use the current adapter, and replies
  publish only while the captured record and push fence still hold. No compaction
  preferences are stored in localStorage. The conversation menu uses the digest's
  inherited observation and preserves its existing scalar override. Legacy numeric
  observations remain read-only and can be cleared separately; absent observations
  show the older-bridge update copy without start/resume timing claims. The menu
  labels applied-at-start evidence and pending settings separately. The composer
  shows no context usage (#261); the reading is still recorded and still drives
  compaction.
- **Waiting-on capability history** (#564). `taskWaitingOnSupport.js` keeps
  the per-device `task-waiting-on-support` cache record beside other capability
  flags. `waitingOn` describes the latest greeting for rendering Waiting on /
  Blocks controls; `everWaitingOn` records that this device has advertised
  `tasks.waitingOn` at least once. Every authenticated capable greeting for the
  original account/device sets history, even if a newer greeting has already
  superseded its hello or overtakes its storage transaction. Incapable
  greetings never clear it. Evidence updates in memory before persistence;
  a refused write cannot erase it within that page's lifetime. Every
  authenticated capable greeting retries persistence. The existing `build-cache`
  BroadcastChannel shares monotonic evidence with open tabs that are listening,
  so those informed tabs also retain it in memory if persistence fails. Admission
  distinguishes a committed absent record from an unavailable/error read;
  unknown or malformed history refuses
  new-workspace assignment under an incapable greeting with the update message
  and a retry/refresh hint. Account reset retires pending evidence and its
  in-memory history. Existing cached `waitingOn: true` records count as
  history without a schema bump. Task lists, detail and reverse pages remain
  the sources of displayed dependency facts; assignment admission does not
  arbitrate task replicas or maintain per-task dependency knowledge.
  **Accepted residual risk:** history belongs to the paired device UUID.
  Re-pairing the same machine creates a fresh UUID, so its previous capability
  history does not follow it. Downgrading the bridge and then re-pairing it are
  two deliberate actions on an unsupported downgrade path; the old bridge
  cannot enforce waiting-on prerequisites whatever the client does. This
  limitation is accepted; the client does not link identities across pairings.
  **Accepted residual risk:** evidence that could never be written to storage
  lasts only for that page's lifetime.
  Open listening tabs can retain shared evidence for their own lifetimes, but
  new or uninformed tabs cannot recover it, nor can a reload after all informed
  page lifetimes end. The residual requires refused storage, a reload or
  uninformed tab, and a bridge downgrade. The client cannot retain across reload
  what the browser will not persist. Retrying on every authenticated capable
  greeting and sharing over the existing channel mitigate this limitation;
  there is no new channel or durable fallback.
- **Tasks dashboard and search** (#739). Both project and workspace Tasks
  mount `trackerTasksPane.js`. The workspace restricts the rows to tasks its
  agents hold and links to All project tasks. The router ignores former layout
  parameters. The pane ignores old UI records with a layout choice. It stores
  the dashboard tab, term, filters and result count in a separate local UI
  record for each project or workspace. Opening a result adds a history entry
  so Back can restore this search.
  `trackerPaneChrome.js` mounts the field, three filter menus and New task
  once. Either a nonblank term or a filter replaces the dashboard with keyed
  search results. Clearing both restores the selected dashboard tab. Status,
  Assignee and Labels use the existing query cache and supported list selectors.
  `trackerFilters.js` applies the term and Later locally. Typing never changes
  the tracked scope or requests bodies. Search matches a task number with or
  without `#`, or text in the title, labels or an already cached body. Results
  include children. The default and explicit Open selections exclude Later,
  Done and Closed. Each has a separate Status choice.
- **Dashboard families** (#1224). `taskSubtaskSupport.js` stores the latest
  greeting's `subtasks` and `listSubtasks` flags per device. With `listSubtasks`,
  `trackerDashboardModel.js` uses the whole cached project list to resolve
  selected children to their highest cached ancestor. A child whose parent
  is missing stays visible. The Dashboard counts each ancestor once per tab.
  A parent takes the highest placement among its own activity and that of
  its open descendants, in the order Working, Assigned, Blocked, Backlog.
  Placement uses selected open descendants first and falls back to the
  project's cached open descendants.
  A parent appears in Done only when its own Done move is in the time window
  and its required descendants are finished. Later children do not drive
  active placement or child asks. Needs you links directly to each child
  that needs attention. Each link in Needs you shows its own task's cached unread count. In the other Dashboard tabs,
  parent rows sum the selected family's cached unread. Progress comes from
  the parent's `subtasks` summary.
  Without scoped sub-task support the dashboard shows individual tasks.
  The Sub-tasks panel in chat follows its parent's cached children through
  `createTaskChildrenFeed` in `trackerSubtaskPaneFeed.js`.
- **Task progress rows.** Dashboard rows draw up to three rows
  from the cached `progress`, in this order: Waiting on (`blockers`), Tasks
  (`subtasks`) and Blocking (`dependents`). `trackerTaskProgressRender.js`
  writes each as icon, counter, dashes and label. Those short labels belong to
  these rows only; elsewhere the names stay Prerequisites and Sub-tasks. Dashes
  run done, under way, not started, then unknown. Done is green everywhere.
  Under way pulses red for a prerequisite and amber in the other rows, not
  started is red or grey, and a status the cache does not know is a dim grey.
  With reduced motion an under-way dash is hollow instead of pulsing, and
  `taskProgressPulse.js` keeps every dash in step. A Tasks row too long for one
  line takes one each for done, under way and waiting (#1069); the other rows
  stay on one. The renderer writes those groups with exact totals, whatever the
  width: done comes from the count, and an unfinished task the states leave out
  waits as unknown. The layout is all in `styles/taskProgress.css`: a grid lines
  the columns up down the rows, the label never shrinks, and arithmetic on the
  container's width decides whether the groups share a line, how many 4px dashes
  each shows and what its `+N` counts. Nothing is measured in script.
- **Sub-tasks on the task page and the Later section** (#1228, #1433). The
  task page holds one Sub-tasks strip (`taskSubtasksPage.js`, markup in
  `taskSubtaskSectionRender.js`). Its first line shows progress and Show all.
  On devices without alerts, up to three asks follow, with the count of
  remaining asks on the first line. A task without children has no strip.
  More task actions offers Sub-tasks so a reader can add the first child.
  Both controls open the same `taskSubtaskSheet.js` dialog using `modal.js`.
  It uses a full-width bottom sheet up to 640px and a centered dialog capped
  at 880px above that. The list scrolls inside the dialog. Open is the initial
  tab, followed by Done and Later, each with a cached count. Finished or
  closed required children are in Done. Children marked for later stay in
  Later. Linked reviews and the workspace review request appear in the work
  task's header and in the sheet. The sheet also offers Add sub-task and
  per-row actions. The sheet and strip patch rows by task ID. Repaints retain
  the open dialog, active filter, scroll position, focused controls and Add
  draft. Children come from the parent's `parent_task_id` scoped list once
  it lands and the project's whole cached list before it. Review children are
  linked separately from the three task filters. Progress uses required
  children when present and later children on a later-only task. With child
  rows available, the progress numerator includes completed and closed
  children, as the Done tab does. The strip uses cached parent counts until
  the scoped list arrives, or the project's list
  on a bridge without scoped sub-task lists. Mark later / Promote / Detach
  (`taskSubtaskActions.js`) write the
  child's row in every list this device holds and in the summary before
  `tasks.update`. On a refusal they re-read the lists and the summary and put
  back only the placed field, only on a row still holding the placed value, so
  a pull or a later accepted placement stands. Detach and
  Promote keep the row and change its fields, because a positive-only write
  does not own list membership; the views filter. Add sub-task
  (`tasks.create`) is not optimistic: the bridge's answer is written into the
  lists at once. A sub-task's header shows a breadcrumb to its parent from the
  detail's cached `parent` digest. The timeline names `placed`,
  `subtask_added` and `subtask_finished` (`trackerSubtaskWords.js`), linking
  the child, or the parent when the detail knows it. An addition reads "#4
  added as subtask" with no actor. On the task page and in the task chat,
  additions within two minutes of the first draw as one line
  (`subtaskAdditionGroups.js`, `subtaskAdditionRender.js`) under the last one's
  time, each number a link. A comment, another event, a different `later`, a new
  day, the Unread line or a revision divider ends the group. Only the drawing is
  grouped: the timeline's rows stay one per event, and the drawn line names
  every row it stands for so read marks cover them all.
  The project's Backlog panel ends with Later when the cached bridge supports
  sub-tasks and the current task list contains open Later items. These rows
  are separate from Backlog. `trackerLaterRender.js` shows number and title,
  then the immediate parent link when known and a right-aligned Queue button.
  `trackerLaterView.js` calls the same optimistic Promote action. It disables
  Queue while pending and shows a refusal after rollback. The action covers
  both the whole list and the dashboard's unfiltered query, plus the parent
  list when available. No separate Later subscription is needed.
- **Task header and Task info** (#1432). `trackerTaskPage.js` mounts the
  shared header (`trackerTaskHeader.js`) on task and review pages. The
  issue number and status share a row with the level menu (Watch on a device
  [without levels](#alerts-and-levels-in-the-app)) and More task actions.
  Request review joins those controls when eligible and appears in the menu
  on phones. A downward scroll past the header collapses it to the title,
  actions and a compact breadcrumb. The breadcrumb shows the current number
  and links to the immediate parent when its cached digest is available.
  The parent title truncates before the current number. A short upward
  scroll reveals the full header over the timeline.
  The kept action controls retain focus across both layouts. Status opens an
  anchored menu and assignee opens the shared picker. `trackerTaskLinks.js` adds a line only when cached task links
  or dependencies exist. `trackerTaskInfo.js` keeps a mounted dialog while
  open and updates its metadata from cached task records. The header and
  dialog use the same task actions, and cache paints preserve open controls
  and the dialog's scroll, input text, focus and selection. Label suggestions
  come from the project's cached tasks. `taskMetadataEdits.js` writes each
  edit into a tab-owned cache projection before sending it. The task reader
  applies pending edits over the canonical record. Writes for the same task
  run in order and keep their mutation fences through the trailing read.
  A refusal removes only its own edit, and queued label changes use the
  latest canonical labels when they send.
- **Task-page watch presses** (#1264), on a device without
  [levels](#alerts-and-levels-in-the-app). Each press toggles the held task
  detail, normalized summary and list rows in a cache transaction. The
  button paints the cached value and stays available through pending presses.
  The transaction allocates the action order with the watch write. A tab
  waits for its previous watch call to settle or time out before sending
  another for the same account, device and task. Every press commits before
  entering that queue. At dispatch only the current cache owner can send.
  The transport bounds sent requests, and a call-wide deadline also covers
  greeting and refresh waits. The queue is local to each tab. The bridge can
  still apply an older watch after a newer unwatch when the requests come
  from different tabs or the older call times out after delivery. Cache
  authority rejects the older reply, and a fresh list read can reconcile the
  held row to the bridge's value. Each task has one page owner slot, so a press
  can replace a stamp left by a closed tab.
  Ordinary reads and full read acknowledgments can advance their fields while
  the current owner protects the pending value. A successful reply keeps the
  requested value when newer task fields already landed. If a later press is
  pending, the earlier success only updates its rollback baseline. A refusal
  restores the baseline on replicas still stamped with the refused owner.
- **Sub-task asks** (#1229, #829, #840). On devices with
  [alerts](#alerts-and-levels-in-the-app), the parent's panel shows the
  questions and updates. The folded Sub-tasks strip lists each source task
  counted by its bubble once, in task number order (`taskSubtaskAlerts.js`).
  It uses the sheet's rows without actions or alert text. Until a task is
  cached, its alert supplies the number and title. Show all replaces these
  links with the full sheet and its alert details. Closing the sheet restores
  the current alerting rows. In task chat the expanded Sub-tasks list shows
  each child's bubble, including alerts below that child. The collapsed
  control shows only the number of children.
  A sub-task's inbox row reads "#parent › #child"
  (`inbox.js` `taskRowName`). Watched rows (`watchedTaskRows.js`) resolve the
  parent from the cache only (`trackerAttentionModel.js` `askParentOf`): the
  cached detail's `parent` digest when it matches `links.parent_task_id`, else
  the parent's row in the same cached list; neither cached, no prefix. Feed
  `tracker_task` rows use the bridge's own `parent` digest. Without alerts,
  a parent's task or review page shows asking children in the Sub-tasks strip.
  Review task pages show ask links and offer an ask-only sheet when more than three
  children are asking. `taskSubtaskAsks.js` reads the scoped
  `{parent_task_id, attention_rule: "asked"}` list while the cached capability
  and parent's `subtasks.asks_open` count call for it. The strip shows the
  count alone until the list arrives. The Dashboard and task page share
  `taskSubtaskAskRender.js` for child numbers, titles and reasons. Cached child
  timelines supply the latest unread ask preview. Mentions with missing or
  older details use the existing bounded task-detail feed, including
  when project sync carries summary rows. Paints keep using the cache.
- **Inbox task rows** (#201). A watched task row says its numbers, then its
  board column, then its facts ("#900 › #901 · In review · Assigned"). The
  column name comes from the project's cached columns
  (`projectColumnsCache.js`), and `watchedTaskFollower.js` follows that
  address too, so a renamed column repaints. Without a cached name the slug is
  shown. A word the facts repeat is said once. Grouped by project
  (`inboxGroups.js` `projectInboxGroups`), the Inbox keeps agent rows and
  active task rows only: a Done or Closed task leaves its project group and
  its count, selected or not, and stays in the status grouping's Done and
  Closed groups. An unpinned snoozed task or agent leaves its project group and count
  the same way (#420): the status grouping's Snoozed group and the project's own
  pages still list it, and it returns when the snooze ends or is lifted. No Inbox row
  shows a last-activity time. Unpinned rows keep their recency order, and a row without
  a badge or working mark gives the title that space.
- **Drafts and UI state are not replicas** (#206). `spa/src/core/localUiState.js`
  keeps unsent drafts, folds, menus and the other `ui-*` records in their own
  database, `build-ui` (`spa/src/core/localUiStore.js`), versioned apart from
  `build-cache`. A replica schema bump, the lifetime sweeps, `evictEntity`,
  and an older tab deleting `build-cache` on a `VersionError` never reach it;
  only the account reset (`resetApplication`) wipes it. Builds before the
  split kept `ui-*` records in `build-cache`: they are carried across,
  newer-only, at a page's first UI-store use (mount reads wait for that pass,
  bounded) and whenever another tab announces a `ui-*` write on the replica
  channel, then removed from `build-cache` if unchanged. The replica upgrade
  keeps `ui-*` records until they are carried. Both databases share the
  connection handling in `spa/src/core/idbDatabase.js` and the key, stamp and
  announcement helpers in `spa/src/core/idbRecords.js`.
- **Create agent drafts in two tabs** (#283). Every tab's create modal opens on
  one saved draft, the slot. A form that is behind it never writes over it:
  `spa/src/core/inboxDraftStore.js` compares the two drafts in the transaction
  that writes, for an autosave, a page-exit replay, a draft put back after a
  failed create, and a clear. A refused edit goes on a shelf record under its
  form's id. An edit to a draft shown from the shelf replaces its entry, so
  undoing that edit saves the draft again. The modal lists the drafts it is not showing
  (`spa/src/core/inboxOtherDrafts.js`), each with Show and Discard, and never
  changes the form on its own. Both edits keep the draft's creation id, so they
  still make one agent. A changed project alone is not a conflict. The slot
  passes its own `store` to `watchUiState`; other records keep newest-wins.
- **Draft ownership cleanup** (#209). `spa/src/core/uiDraftLifetime.js`
  runs after an ordinary sync pass or push delivery finishes writing,
  detached from the path that paints the cache. Each list's write transaction
  captures the ownership it replaces; cleanup then captures draft writes.
  A possible deletion triggers fresh workspace, project and board reads
  before any draft can go. Their complete
  conversation rosters and positive ownership evidence retire drafts for
  deleted owners. Workspace settings and directory addresses identify their
  workspace directly; other
  workspace drafts use previously cached ownership. A present conversation
  anywhere wins, including on unwatched runs. Unknown, provisional and legacy
  owners remain when the lists cannot establish deletion; no age cap touches
  a live owner's draft. Cleanup does not prune project-keyed task composers
  (`task-composer:`), provisional chats (`chat:draft:*`), project settings
  (`project-settings:`), task comments (`tracker-task:*`), bare-project Git
  and changes drafts, or global `compose:` and `new-project:` drafts. Those
  need their own ownership rules.
  Pushed owner lists start cleanup only when they remove a previously cached
  owner ID; unchanged membership, including git-flush lists, adds no reads.
  Ordinary sync confirms only when its lists suggest a captured draft is
  obsolete; a push confirms only when recognized drafts exist. A list may
  predate a newly created owner, so its own response cannot authorize cleanup
  of drafts captured afterwards. Neither UI-store recovery nor a
  cleanup rejection delays ordinary list writes or later pushed items.
  Failed/incomplete reads, intervening ownership writes
  and stopped sync leave drafts alone. Conditional deletion checks each
  captured write inside the UI-store transaction, so another tab's newer
  edit survives even at the same timestamp. Replica eviction still never
  reaches drafts.
- **A lost connection is weather, not a verdict** (#169). iOS drops a suspended
  page's IndexedDB connection, and the first opens after a resume fail with
  `UnknownError: Connection to Indexed Database server lost`. The cache reopens
  on a backoff (`reopenDelaysMs`, about eight seconds) whose retries wait for
  the page to be shown, then rests until the next wake (page shown, `pageshow`,
  `online`, or 10 s) and tries again. The backoff lives in the one shared
  reopen, not in each operation, so writes retried through it keep the order
  they were asked in. Each open is given five seconds, which bounds one attempt
  but cannot rescue a hung one: later opens queue behind it. A read is never
  answered "nothing" because the database was away: it waits until a read
  really answers, so a surface keeps what it painted and a merge never takes
  "unreadable" for "empty". A write waits the same way, and one that keeps
  failing while the database answers fails alone, as does one that does not fit
  a full quota. Only an error no reopen can fix (a private window refusing
  IndexedDB, a schema error) stands the cache down for the session — and so
  does a failure that outlasts the weather: a round of failed opens before the
  database has ever opened in this page (a store Safari cannot open, with the
  boot paint waiting on it), a minute of failing while the page is shown, or
  ten seconds of an upgrade blocked by a tab on an older build. A hidden page
  waits on. `cacheHealth()` answers the state now (Settings shows it as the
  "Local cache" line, the console as `buildCacheHealth()`), and every loss,
  rest, recovery and stand-down is recorded in the connection diagnostics under
  `local-cache`.
- **The sync layer** is `spa/src/core/cacheSync.js`, the main reader of the
  wire. On a greeting, a reconnect or a tab return, `syncDevice()` makes one
  ordered pass per device. When the first device answers, the gate keeps the
  feed and sync readers that started before dialing, including in-flight
  snapshots and the Web Lock. A gate screen, account change or recovery
  from a hold starts fresh readers. A return includes a visible window regaining focus
  after at least five seconds away, even if the browser never hid it.
  `visibility.js` consumes the blur on a visibility change so the accompanying
  focus event cannot start a second pass. Short window switches leave ongoing
  reads and pushes alone. `subscribeConnectionSync(listener)` immediately reports
  a boolean and returns an unsubscribe function. Only the connection status
  ring consumes this signal. A connect/reconnect pass starts the active period;
  each device captures its pending/running push jobs and catch-up rounds after
  its final chained pass. The period ends when every connected device's own
  snapshot drains, including deferred work spawned by captured body jobs.
  Captured payloads and catch-up goals are fixed; later arrivals coalesce in a
  separate trailing job/round and cannot extend the snapshot. No extra sync is
  requested for the signal. Queues from retired sessions, restored paths or
  stopped lifetimes do not hold it active, even if an abandoned RPC never
  answers. Connection-pass requests release their own ownership token on every
  exit, including exits that start no pass. Queue and pass mutations notify
  directly, without polling or delaying sync. Retained
  historical repair debt (`repairThrough`) is excluded; later pushes and tab
  return passes do not restart an idle ring. Standing down the sync layer clears
  the signal. The three ownership lists are requested together
  and written independently as they land. `syncPhases.js` then reads the open
  conversation, the open checkout and project's first task page, the inbox's
  other conversations and remaining task pages/review metadata, and finally
  source terminal rosters, then background checkout records and bodies.
  `syncBackgroundStreams.js` drains that final phase through two streams per
  device, retaining each checkout's
  read/write order and letting a free stream advance past a slow checkout.
  Inbox and push-triggered background RPCs share those two wire slots per
  device/session/restored path. A failed first task page still waits for its
  parallel columns read before the inbox phase ends. Foreground reads use no
  background slot; queued reads carry the record identity that the foreground
  jobs name and recheck promotion when they wake. All reads needed to finish
  that record share its scope, including lean thread activity repairs, so a
  selected record never waits through its own foreground barrier. Push readers
  follow the active planner's priorities for their captured
  device/session/path/lifetime. Only pass readers await their owning pass's
  barrier; a serialized push can itself be the work that foreground joins.
  Stop or path/session replacement discards queued
  reads and abandons the old slots. Only the visible scope is promoted;
  mounted panes describe their shown trees, Changes and remembered conversation
  through `syncVisibleScopes.js`. Mounted source directories supply their own
  fenced cache readers where no board entity addresses those records. Route
  changes interrupt the pending order,
  including while an unrelated background reply is still out. Task pages
  resume the same cursor and removal spans across phases (`syncTaskPhases.js`),
  sharing a session-fenced queue with coalesced push reads. Same-session refresh
  requests join reads still ahead in the pass. Requests after dispatch share a
  successor: late inbox coverage repairs observed lists/rosters/threads/tasks,
  and late background coverage
  repairs checkout/file/terminal reads. Newly discovered owners, conversations,
  projects and checkout identities receive their own additional reads. Coverage
  history survives partial successors. Mutations after dispatch retain a full
  refresh; connection requests join the existing session baseline. The current
  pass finishes before its successor starts, with continuous ring ownership.
  Read-state repair (`readStateRepair.js`) runs outside the pass and its ring:
  accepted read reports write and announce the exact cached row immediately,
  then repair feed badge fields and complete project-owner rosters separately.
  Background repairs coalesce without delaying another report or mutation.
  They never rerun ownership lists, selection or cleanup. Read-state repair
  uses upcoming roster reads only when their dispatch follows the read-state
  acknowledgement; already dispatched reads retain a targeted repair. Read-only
  badge writes share their original record's lineage and merge comparable
  cursors monotonically, so an older repair cannot fence out a newer accepted
  mark. Any ordinary record write ends that lineage and retains its full fence.
  Selection itself waits on cache work, with no RPCs. Recent expiry intersects one bulk stale
  index-key read with bounded per-entity primary-key reads, then deletes all
  selected expired data in the same readwrite transaction. The surviving keys
  answer which Recent owners still hold data; cached bodies are never cloned
  for expiry. The activity predicate runs inside that transaction on every
  retry, and only committed deletions announce changes.
  Snapshot cleanup retains unnamed owners touched by any newer cache change
  and rechecks that fence after its cache reads. A sync-lifetime cache listener
  observes the actual changed owner, including thread/log merges and delayed
  task/file invalidation reads; no applier-specific marking is required for
  cleanup. Record-level push/response fences remain independent. A later
  authoritative snapshot can collect an owner still absent. Both whole-owner
  and task-exempt cleanup evaluate their predicate after a request executes
  inside the deletion transaction; an earlier queued writer can finish before
  this check, and no writer interleaves between the check and the deletes.
  Stopping sync or replacing the session discards queued
  work and prevents the old pass from sending remaining reads; replies already
  in flight stay fenced from writing. Coordinated diff reads replace inactive
  pending loaders so a restarted pass or foreground reader cannot share a
  stopped pass's cancelled answer. Tabs share the Web Lock `build.cacheSync`,
  and the holder syncs for all of them. It holds three change subscriptions
  per device: `s-inbox`
  (realtime), `s-background` (git, files and shells on a 30 s cooldown) and
  `s-active` (the routed workspace, realtime).
  The two all-scope watches can start together after mounted-thread
  admission and stale watch removal. HTTP waits for both replies before
  releasing the runtime lists. If an unremoved watch could occupy a needed slot,
  admission stays serial. A late acknowledgement still covers only its
  own watch and triggers the corresponding catch-up.
  On open, return and reconnect with all three scope families, Inbox,
  alerts, the mounted chat and the open task or dashboard read independently
  as soon as the greeting permits. They publish through their own cache
  checks. The chat follows visit changes even while lists are pending.
  An Inbox acknowledgement after an early read triggers a trailing scoped
  recovery. A chat acknowledgement starts a new page coverage interval.
  The planner reuses a successful forward page only within its visit,
  session opening and conversation. Failed pages retain the roster fallback.
  `visibleReadPriority.js` tracks pending reads per adapter. Runtime lists
  wait behind visible recovery on that device. Background jobs check again
  at admission when a new pane opens. A different device or replacement
  greeting has independent admission.
  Automatic viewport reports with a thread and both sequence bounds can
  invalidate all pending task and device captures. Let the visible reads
  already running on that adapter settle first, for at most 500 ms. Hide,
  pagehide, freeze and browser offline release the wait immediately. If the
  carrier already disappeared, only a never-sent report can wait in memory
  for a compatible greeting on the same device context, account and bridge
  epoch. Keep the exact thread and sequence pair. Never replay uncertain
  delivery. Focused-reader badge suppression and explicit read actions stay
  immediate. All dispatched reports still take the device mutation fence.
  Unpushed metadata reads send `if_diff_key` only when the held record has the
  complete diff shape; the lighter pushed summary requires a full shape read.
  Commit patches exceeding the warming cap leave only a `patch-over-cap`
  marker per entity/hash. Later passes and pushes skip those hashes; explicit
  review reads still fetch uncapped patches and pages. Markers follow the
  newest twenty unpushed hashes and the workspace's eviction and expiry rules;
  failed reads without size evidence remain retryable.
- **An open conversation's tasks.** Scoped sync keeps a project's whole task
  list current only while a view of it is mounted, so a conversation follows
  its own agent instead. `trackerAgentTasksEntry.js` supplies the rows behind
  the Tasks pill, and `trackerAgentTaskLists.js` registers two scopes for the
  agent in focus: the tasks assigned to it and the tasks it tracks (finishing a
  task removes its trackers). They move with the focus and go with the rail.
  Rows paint from the cached whole list until both small lists are at least as
  new; from then on those two decide. Bridges without `sync.projectTasks` and
  browsers without Web Locks keep the whole list.
- **Durable scope recovery.** `scopedSyncRegistry.js` describes mounted
  project task queries and task details, sharing presence with the lock holder
  across tabs and limiting each device to sixteen active scopes. Importing
  the registry starts no timer or presence channel. Mounted registrations and
  active runtime observers open the channel and keep presence and remote-lease
  expiry running. Remote presence lasts ninety seconds so minute-spaced
  heartbeats from throttled hidden tabs retain their scope slots; explicit
  release remains immediate. The final release or unsubscribe stops that interval and
  closes the owned channel; activation recreates it and requests peer presence.
  Failed mount acquisition rolls back its presence and newly started resources,
  retaining the prior registration when a query replacement fails.
  Followers relay named wake requests to the holder. Definitions
  use canonical filters and order; cursors never cross definitions. Current
  greetings independently gate `sync.projectTasks` and `sync.task`.
  `scopedSyncRuntime.js` starts `scopedSyncEngine.js` after a Web Lock grant
  or the bounded lock-wait timeout. A timeout worker remains safe beside a
  resumed holder because cursor comparisons and publication share the same
  transaction. Browsers without Web Locks retain legacy task reads.
  For large groups of sibling sync and task keys, IndexedDB reads a bounded
  key range and its values within the same transaction. Results are matched
  by full key, preserving holes and duplicates. Sparse ranges and task detail
  ranges containing unrequested bodies fall back to individual reads. Each
  publication still validates all its guards before writing the cursor.
  The engine stages snapshot pages before publication, then drains changes
  from the snapshot's opaque cursor through each fixed-head continuation.
  Device and project task snapshots request up to 500 rows from page one,
  under the same server byte limits and snapshot leases.
  An expired lease can retry even before any cursor has been committed.
  `scopedSnapshotStage.js` holds those unpublished pages. A timeout, lost
  carrier or transient refusal keeps them, and the next attempt asks for the
  page that failed instead of page one. They resume only within the same
  request opening, against the same stored cursor and within five minutes of
  asking for the first page, so never past the lease. Expiry, any other resync,
  a mismatched page or a nontransient refusal drops them and starts from page
  one. A resumed snapshot still publishes once, whole, against the capture taken
  before its first page, so a push or local write since then refuses it.
  Each page that lands restarts that page's backoff; refused whole snapshots
  back off on the scope's own count.
  If a newer local write invalidates a single-page capture, the scope
  can retry after 100, 200 and 400 ms before the normal backoff. These
  retries recapture and check the cursor again. Multipage snapshots,
  continuations, transport failures and bridge refusals retain their
  ordinary retry schedule. Recaptures and ordinary retries advance separate
  counters. Committing a snapshot or changes page resets both, even if the
  next read fails before catch-up finishes.
  Every changes continuation keeps that run's original request cursor; the latest
  committed cursor supplies only the transaction's comparison baseline.
  Historical upserts carry the current entity projection, so a null current
  row is applied as a tombstone even on an older upsert event. Invalidations
  retain shared task bytes, mark them stale and remove membership only from
  the affected scope when the task is no longer a member.
  `scopedTaskSyncCache.js` commits rows, query membership, invalidations and
  the cursor in one IndexedDB transaction, using task-content lifetime,
  mutation and row-revision fences. Cursor resets affect one scope. The seen
  head is separate from the fully applied head so an interrupted continuation
  remains repairable. Invalidation records require a fresh snapshot on open,
  including when the applied head matches. Cursors share their owning project's
  eviction namespace. Live-keyset membership can publish while retaining newer
  cached entity revisions, then replay repairs post-watermark membership.
  New replica kinds use the existing records store and
  preserve cached content without a schema upgrade.
  Continuity belongs to the running lock holder's engine. A scope key that
  stays in the live, lease-pruned tracked set keeps its engine entry even if
  different tabs or mount identities present it. A key leaving that set is
  untracked. New tracks, lock/tab handovers and reloads snapshot. A reconnect
  or re-greet under the same runtime and lock tenure retains entries only while
  context, cache scope and bridge identity remain unchanged. The next request
  opening resumes only from this engine's own last committed cursor; an
  opening ending after commit does not discard that committed position. An
  older opening's late completion cannot replace a newer opening's position. An
  externally replaced position fails closed to a snapshot. A bridge-requested
  resync still snapshots that scope. Request openings separately fence replies,
  staged pages and publication/reset transactions to the current session and
  greeting, including a re-greet on the same session. Stored cursors continue
  fencing atomic publication through expectedCursor. Tabs neither adopt nor
  reuse cross-tab opening tokens, and wall clocks never prove continuity.
  Pane query cache keys share the scope's canonical label/status spelling,
  while RPCs keep the selected representative spelling. Equivalent filters
  read one query record even after the first presenter closes. Query records
  from older builds remain readable through equivalent raw query addresses
  when no canonical record exists, preserving their original read order and
  content origin without migrating or overwriting newer canonical data.
  Each fallback scans at most thirty-two keys and reads at most eight matching
  legacy records sequentially, choosing the newest valid record inside that
  window. Records outside the window wait for the ordinary canonical fetch.
  Page records retain their originating wire params. UI-only saves retain the scope's
  registration and cache subscription; a
  real query change acquires its next registration before releasing the old.
  Pushes wake this reader; reconnect, foreground return and a thirty-second
  `sync.head` interval repair missed notifications. Connection passes capture
  finite open-scope recovery, while later pushes form separate trailing work.
  Legacy task writers yield only the exact tracked query/detail. A filtered
  task query leaves the legacy whole-project replica current; an unfiltered
  default-order scope owns that replica itself. Named recovery triggers also
  refresh project columns without advancing the task rows' read order. The
  project-scoped `tracker-columns-order` record holds columns and their shared
  ordering clock independently of task membership. Column refresh never writes
  the task list or enters its queue, so a filter switch cannot wait on its own
  task phase and a second tab cannot retire an in-flight list's baseline.
  List readers overlay canonical columns onto real task lists in one cache
  transaction; columns alone never manufacture an empty task list. List and
  page publication merge current columns inside their publication transaction.
  Column painters use an independent metadata reader and subscription, without
  changing task catalogues; existing embedded list columns remain a fallback.
  Metadata chrome can update during retained-unread hydration, while task
  frames wait for the unread owner's latest read, including its note-change
  refreshes. Settlement reports failures and notifies painters; pane cache
  paths continue their details/catalogue publication after a handled failure.
  Hydration rejections retain the original cause and identify superseded reads,
  so an obsolete read cannot raise a user notice after a newer view has painted.
  The owner rejects recordings during hydration or from an obsolete watch
  snapshot, so a consumer's older frame cannot restore retired display history.
  One paint is one save: every row whose number changed shares a transaction,
  which loads the task list twice however long it is. A save runs alone, and a
  number drawn meanwhile goes into the next. The owner hears its own save and
  reads those notes back, but asks for a draw only when a note says something
  new about a task or a number drawn here is still unsaved.
  Legacy column helpers share that reader to avoid refetching cold metadata.
  Task
  heads contain summary and timeline data; an engine-owned detail reader
  supplies body fields through their own task-content authority.
  With `sync.device` and wire 3.34 or later, the paired device also occupies
  one bounded registry slot. `scopedDeviceSyncCache.js` atomically publishes
  its cursor and the ordinary inbox, directory, roster and session caches;
  views continue to read those caches. Legacy readers yield only for that
  exact tracked device scope, including mounted directory and roster refreshes.
  Wire 3.33 and older retain the legacy pass. Runtime observations and policy
  refreshes update only fields excluded from the durable projection.
  `board.list` remains live for pending lifecycle operations, external
  worktrees, legacy plans and run bodies. After visible recovery, scoped
  worker reads share two background slots alongside the runtime board.
  A complete roster only lands after the board succeeds. Membership and
  thread generations are checked again at publication. A newer push or its
  completed roster repair wins over the early reply. Newly mounted reads
  also take priority before pending runtime replies enter the cache.
  Full reads replace these runtime
  collections; partial board pushes replace only fields they carry. Device
  snapshots preserve them. Runtime run bodies exclude roster, read-state and
  session authority, so they cannot override device-owned inbox facts.
  Managed branch lookups join the observed run branch by exact device,
  project and owner; project Git capability comes from its primary source.
  The explicit owner pin comes from `owner_session`; roles come from
  `identity`. Missing pins never promote a worker by roster position. Live
  owner and project session fields match the bridge list snapshots, including
  unwatched activity. Device publication retains accepted read marks, checks
  pending mutations and shared task generations, and rejects captures whose
  cache records changed. Historical events use current membership when
  applying tombstones, so an old delete cannot remove a recreated record.
  On an empty cache, runtime board fields that land during the first snapshot
  do not refuse it; a write of `items`, `projects` or `workspaces` does.
  A device's cached records are read through one reader, paced by `updatePace.js`,
  and handed to subscribers only when they say something new (#2033). Compared
  are the records' contents, whether each list is present, the order of the
  devices, and which of two rosters is the fresher. When a list or row was last
  observed is kept for that comparison but is no news by itself. The first read
  after `startFeed` always delivers. Until a device has listed its board nothing
  is held back, because a page opened there may be standing empty.
  Until a chosen device's `feed` record holds an `items` list, empty or not,
  empty Inbox groups say "No conversations synced yet". With several devices
  chosen, one list is enough for the ordinary empty wording. This reads the
  cache alone, never the connection.
  A completed device snapshot, including an empty one, replaces owned
  membership and removes rows known only to the legacy writer. Change pages
  remain incremental. Snapshot cleanup preserves independent archive history
  and task bodies, and uses the same mutation and generation fences as updates.
  A concurrent task detail or summary read can coexist with the snapshot
  only when both versions explicitly name the same unwatched task and project,
  with no previous device record, incoming membership or tombstone for it.
  The first summary may use that proof from the captured detail. The
  transaction leaves that independent task untouched. Watch changes,
  pushes, generation changes and device mutations still invalidate the capture.
  Pending lifecycle placeholders are a scoped display overlay, including while
  a workspace is being created; their keys and matching stay device/project
  scoped without adding inbox membership or unread authority.
  Thread tips retain generation repair but yield pooled session writes and
  push marks to an owned device scope. A declined publication retries with
  bounded backoff outside the captured recovery instead of awaiting a head check.
  Retryable `sync_reconciling` refusals retain cached paint without a notice
  and retry with bounded backoff outside captured connection recovery. A
  persistent ordinary failure reaches the existing error callback.
- **Legacy reconnect catch-up.** The bridge starts a subscription empty and records a
  change only for the subscriptions it holds when the change happens. So a pass
  takes its subscriptions out before it reads anything, and where the cache has
  something to show it waits (bounded) for the bridge to answer them. A device
  with nothing cached reads at once. Either way, a subscription the bridge
  takes on after a pass's reads were asked (`onSubscriptionHeld` in
  `spa/src/core/changeEvents.js`) is followed by another pass. A push can
  overtake a read, so a read never writes over a record a push wrote after the
  read was asked, nor under an entity a push took off the board since
  (`spa/src/core/pushFence.js`). A board read leaves a row a push wrote since
  unobserved in the `feed`, so the row's own record paints. Board admission
  reads its canonical row and thread guards inside the same feed write
  transaction that checks reset generations and stamps row observations. It
  does not capture each guard in a separate transaction or retry the whole
  board when a concurrent thread tip changes one record. Stopping sync
  permanently invalidates that lifetime's passes and push appliers, even on
  the same session. The first recovery pass refreshes file bodies still cached
  under live workspaces (at most `RECENT_FILES`, five per workspace), after
  reading their threads. Its completion is remembered per device, session and
  restored path until sync stops: ordinary feed refreshes and visible-tab
  passes add no body reads. Recovery remembers each file separately: successful
  reads stay settled while unknown failures get one retry on a later pass.
  A definitive missing-file refusal, or a second failure, leaves the last cached
  body in place and stops retrying until a matching files push or a new recovery.
  A push renews only the named paths (all held paths if truncated), including
  their retry budget; a pass cannot complete debt that a newer push reopened.
  Late background subscription coverage starts a new recovery that the earlier
  pass cannot complete. A subsequent pass still waiting for coverage takes
  over that recovery before it reads. This repairs abandoned file refreshes
  and changes missed while away or across a reload. Only the newest read of each
  file may write its answer; removing an entity still invalidates all its readers.
  A new session or restored path also validates held working diffs for the
  routed entity and every shown Changes pane on that device in the foreground.
  These conditional shape reads reuse the held diff key and leave accepted
  bodies intact when unchanged. Their cache writes retain the session, push and
  atomic record-write fences; ordinary file recovery debt does not re-arm them.
  Late background subscription coverage re-arms this validation to close the
  gap between a recovery read and the bridge holding its subscription.
  Conversation catch-up (`syncThreadWindow` in `spa/src/core/threadSync.js`)
  asks `thread.page` for the oldest items after the cache's `deliveredSequence`.
  A cold chat with unread messages starts after the greater of the read and
  watch cursors, including zero. Without a known boundary it gets the latest
  page. If another device has read more than a page beyond the local window,
  sync starts a replacement window at that read boundary and keeps provisional
  sends, user marks and retention limits. Smaller gaps append to the held rows.
  A confirmed zero count allows one newest page, replacing the window only
  across an actual gap. Unknown counts and unfinished walks keep paging forward.
  Forward requests omit `newest` regardless of activity projection.
  Each page commits to the cache before the next request. A partial page only
  advances coverage through the last creation it proves. The final page also
  covers the snapshot counter. Neither a later edit nor a repair can skip
  intervening creations. `forwardFrom` records the starting cursor even when
  edits leave no creation at the next sequence. `catchingUpThrough` records
  the outstanding snapshot so a disconnect leaves a resumable prefix and
  Mark all read waits for coverage. A push checks adjacency again at commit.
  When the counter advances past a value none of the items accounts for,
  an item under the cursor may have changed in place. The record then owes
  a repair (`repairThrough`, written with the cursor) until the newest
  `REPAIRED_THREAD_ITEMS` (50) held items have been read again at or past
  that counter.
  Empty in-place-only forward pages commit that coverage together with repair
  debt. Capped sparse repairs fetch omitted held representatives through exact
  one-item, unprojected pages (at most 50); failed or mismatched copies leave
  debt for the next bounded attempt or recovery pass.
  Sync and load-older pages request `activity: "newest"` only when the device
  advertises `threads.leanActivity`. Cold sync and conversation-open reads
  then request 23 messages, measured to fill the phone conversation even at
  the dense task-notice row height, plus one newest activity item per run.
  Legacy cold reads and warm catch-up retain 100; repairs retain 50.
  A detail filter hiding the entire held window still renders Earlier when
  the cached window says older items remain, so older dialogue stays reachable.
  Pages count messages and the panel draws rows, so a page can fold into the
  leading run, or be filtered out, and show nothing new. One ask for earlier
  messages is therefore a walk (`core/olderPageWalk.js`): it reads on until a
  row stands wholly above the old floor, and a higher count on a folded run is
  not one. It ends early when history is exhausted, the floor does not move, a
  read fails, or it has read `OLDER_PAGES_PER_ASK` (10) pages; while older items
  remain, Earlier stays for another ask. A timeline too short to scroll makes
  the same walk once per visit, until it fills the panel (#327). One walk
  runs at a time per rail: an opening that finds another under way, even the
  previous conversation's, waits for its end and has not spent its fill.
  With nothing above, `core/historyStart.js` reads the record for why the chat
  starts there. A start at sequence 1 draws nothing. A start at the bridge's
  retained floor says older messages were removed. Any later start nothing
  explains offers a check: the same walk, made only on a press and never on
  open or scroll. An empty answer with `has_more: false` is kept as
  `historyCheckedFrom` for that floor and generation, so the offer is not
  repeated; without a retained floor it says only that none are stored (#368).
  The markers at a chat's right edge cover every message the user sent, loaded
  or not (#462). The loaded window speaks for itself; `userMarks` in the same
  record says where the user's messages above it are, from
  `thread.user_messages` (`core/userMessageMarks.js`). It is read only while
  history the window does not hold is not covered, and only from where the last
  read ended. Every page is written at once, so the markers appear together.
  Messages sent or received later join through the window, with no list read.
  A reset, the history floor and dismissals trim the list with the window. The
  lit marker is matched by message, never by position. Pressing a marker above
  the window reads full pages into the record without drawing them, then goes
  there once (`core/userMarkJump.js`). An alert's button shares that jump
  (`core/messageJump.js`), so one of them runs at a time and the last press
  wins. Without the capability the markers cover
  the loaded messages only.
  A leading folded run on a newest page
  means `has_more` describes omitted activity, so held message context survives;
  load-older seeks above that run's digest start. A lean repair refreshes any
  omitted recent held activity through exact one-item `thread.activity` reads
  before clearing its debt. A closed run is complete only when distinct held
  activity covers its digest span and census; sparse warm catch-up fetches the
  missing interior even when the first row is held. Without an exact row census,
  historical runs are fetched conservatively. Closed runs open asynchronously
  with the existing throbber until their cached rows paint, and offer inline retry on failure;
  the live tail continues opening from the conversation window. Tail detection
  compares creation sequences: in-place updates advance delivery without
  closing a run. Fetched bodies merge newer window copies by update sequence
  before rendering, including folded descendants; their creation span can
  cross other runs, so window membership follows owned rows and fetched keys.
- **Pushes**: `watchChanges()` in `spa/src/core/changeEvents.js` registers
  subscriptions and routes each `changes` flush to the appliers (`APPLIERS` in
  `spa/src/core/cacheSync.js`). Most fields carry bodies that are written
  straight into the cache: `state`, `thread`, git `status`/`log`/`unpushed`/
  `diff`, the files root listing, and `terminals`.
  `pushQueue.js` bounds each device/session/path to one body applier and two
  deferred enrichment appliers. Compatible pending entity snapshots and thread
  spans coalesce. Numeric revision-only board hints share a high-water job and
  allow mounted priority across intervening hints. Board list replacements,
  removals, unknown board payloads, roster generation changes and resets retain
  their order. Unknown empty spans never become delivered coverage when folded.
  The body lane writes conversations before state and session summaries, and
  also writes terminal rosters without waiting for enrichment RPCs. The shown
  conversation's entity has priority, with an ordinary turn after four promoted
  jobs. Within an entity, its mounted conversation's carried tips land first. A carried
  thread page publishes its items and retention floor in one transaction. An
  empty or gapped tip publishes an advancing floor before its deferred repair,
  so a held RPC cannot keep deleted history visible. Roster/review reads run behind bodies with one pending refresh per key;
  a key never has two enrichment appliers running together.
  `threadCatchups.js` separately coordinates pushed catch-up/repair reads:
  one active round and one coalesced trailing high-water per conversation and
  generation. It rechecks canonical coverage before dispatch, skips already
  covered goals, and allows two attempts per goal and cache lifetime. Repeated
  unchanged tips do not renew that budget. An untagged post-reset hint probes
  held coverage without borrowing its ambiguous counter. New evidence, eviction, reset or a
  new session can. Ordinary recovery passes can retry retained repair debt.
  Catch-up work does not acquire a roster/review enrichment worker. A mounted
  conversation's page and activity reads bypass background wire admission even
  between passes; mounting it or changing routes wakes queued readers. Stop
  and generation replacement settle abandoned round waiters immediately.
  `threadCatchupsInFlight()` reports these active/trailing rounds separately.
  Finished-state eviction invalidates the entity data lifetime without removing
  its feed row. Deferred reads retain that fence through cache commits; a
  conversation reset also cancels its queued old-generation catch-up. Final
  review metadata belongs to the project and still refreshes after workspace
  eviction; the evicted entity's complete roster stays cold.
  User actions bypass these queues; neither their RPCs nor their cache writes
  acquire a push slot or wait for a batching timer. Awaiting a push still waits
  for its own deferred fields, without holding a body slot during those reads.
  `pushWorkInFlight()` counts pending applier jobs before IndexedDB admission.
  Feed and route consumers share an address index (`feedCacheRecords.js`) and
  stable projections (`feedCacheReader.js`, `cachedRows.js`). Concurrent readers
  share the initial row/owner read; auxiliary feed and support roots refresh
  independently, so route discovery never waits for those background reads.
  Mounted lineage takes rows and maker support from the same snapshot and
  responds to prefix invalidations, without a separate support read per hint.
  Later announcements reread only named records, in batches of at most 64.
  Unrelated writes reuse the held snapshot. An entity-prefix eviction removes
  only that owner's rows and rosters. Active reads and owner/auxiliary joins
  retain a departure fence so a captured response cannot restore the old owner;
  a fresh reader can observe its recreation. Device-wide and global-root resets
  rebuild the index and fence combined snapshots across the reset. Reads still
  include pending-write overlays and cross-tab changes; a failed read leaves
  the projection invalid for retry.
- **Chat read marks** (#473) report the viewport sequence and window floor
  only while the reader is present. A known cursor can establish read progress
  even if the cached unread count is zero. `chatReadReporter.js` confirms
  read/floor pairs only when the cached roster cursor covers them. Accepted
  reports that did not advance the cursor are suppressed at that cursor and
  reconsidered after cursor progress. It suppresses covered reports in flight
  and backs off refusals
  from one second to a thirty-second cap; later paint, scroll and return events
  drive retries. `entity.seen` emits the owner's updated `state` row after
  storing the cursor. A save refusal leaves the same position eligible for
  retry and counts as a failed row in Mark all read. For older bridges,
  `inboxSeen.js` follows a successful
  mark with `board.list` when that owner has a cached row, including owners in
  `runs` outside inbox `items`. It serializes refreshes per owner and merges only attention/unread fields
  into an unchanged row with the same roster generation, preserving Detail
  fields. Identical results cause no cache write; cache announcements redraw
  badges. Passive clients on
  other devices need the bridge's state push.
  Inbox uses the same mounted-thread visibility and focused-reader predicate
  as `agentRail.reportRead` (`syncVisibleScopes.js`). While that conversation
  is being read, a newly cached count is suppressed on every feed paint,
  including before `entity.seen` answers. Presence changes synchronously
  rederive the held feed; hidden, collapsed, TUI and absent-reader
  states restore normal cached unread. This is a display-only symbol on
  derived agent digests, keyed by device, owner, canonical conversation and
  thread generation. Raw counts remain unchanged for history landing and read
  reports, and local presence is never written to the replicated cache.
  The bridge's read-window guard uses the same watch-scoped cursor and full
  conversation history as its unread count (#704). Pre-watch messages below
  the window do not block reading current news, while unread messages outside
  the resident tail after restart still block skipping over them. The published
  history index supplies that check; before publication, the store supplies
  omitted history. An unavailable history read preserves the cursor.
- **Optimistic writes** also go into the cache first, and the push that follows
  confirms them.
  A task comment (#417) is drawn sooner still. `taskCommentOutbox.js` holds one
  in-memory entry per operation, shared by the task page and the task chat, and
  both draw it as a pending row and empty their reply boxes in the same turn as
  Send. The saved draft keeps the words until the write queue has admitted the
  operation, and sends leave in the order they were made. When a cached task
  opens before its device has a session, the outbox holds ordinary replies
  until the same device adopts its first session. That session handles the
  greeting. A failed opening returns the draft, and a replacement session
  never replays the send. Rows are matched to comments by the comment ID the
  operation reserved. A push that arrives before the answer is matched to a
  comment that was not there at Send with the same words and number of files.
  The row keeps its element when the comment lands.
  The task chat keeps a reader who is at its end there while the reply box or a
  phone keyboard takes height from it (`keepEndInView.js`), so their send shows.
  After a reload the write queue's journal restores the entries. A send that
  never reached the queue returns its words to the box; one the queue could not
  land goes to the recovery notice.
  Edit body and checklist ticks share `spa/src/core/taskBodyWrites.js`. Ticks
  rewrite only the checked character of a marker identified by the markdown
  renderer. Both save through `tasks.update` with the original cached body's
  SHA-256 digest as `expected_body_hash`. The editor keeps the draft on refusal
  and asks the user to choose the new cached base after a conflict.
  The bridge checks the exact saved bytes under its app lock and refuses a
  changed body with `stale_body`, preserving edits from other devices and agents.
  The editor and body checkboxes use the greeting capability cached by
  `taskChecklistSupport.js`. The device caller also checks the current greeting
  at dispatch. A per-task Web Lock orders saves and the brief pre-read cache
  snapshot across tabs. A shared queue orders same-tab mounts when Locks are
  unavailable. A refusal conditionally restores the prior body and retains
  newer fields and timeline entries. Each read checks authority and its pre-read
  body inside the cache transaction to protect pending edits. A read after the
  save or refusal confirms the current server body. After a refusal, another save
  requires user action. Checkboxes elsewhere are disabled.
- **A reconnect keeps the route** (#170). The gate (`spa/src/views/gate.js`)
  hands the app back through `renderUnlessStanding()` in `spa/src/app.js`,
  which leaves the page in `#root` as it is (nodes, scroll, focus) when it was
  built for this route over the device context that is still the registry's.
  The sessions and subscriptions re-attach under it, and it repaints when a
  cache write announces. It is built again only when nothing stands there:
  a gate screen took `#root` (the version gates, the waiting and onboarding
  screens unmount the view as they take it), the account changed, or the
  route's machine was retired since (`deviceContextIdentity`).
- **Route surfaces** (branch, task, tracker task, project, workspace) and the
  shell's rail and console stand on `surfaceContext(route)`
  (`spa/src/core/surfaceContext.js`): the device's context, or a session-less
  one when only its records are on disk (a cold reload). They never ask whether
  the machine can answer. `mountDeviceNotice` (`spa/src/core/deviceNotice.js`)
  stands in only for a machine nothing here has ever held.
- Entity-specific caches sit beside it: `taskCache.js`, `trackerCache.js`,
  `conversationCache.js`, `surfacesCache.js` in `spa/src/core/`.
- **Bodies in pages** (#95). A file, diff or commit patch over its cache cap
  (`FILE_MAX_BYTES`, `FILE_DIFF_MAX_BYTES`, `CHANGESET_DIFF_MAX_BYTES`,
  `COMMIT_PATCH_MAX_BYTES`, `WORKING_DIFF_MAX_BYTES`, `ATTACHMENT_BODY_MAX_BYTES`)
  is never painted from the answer. Its usual record becomes a head (the
  body's metadata, `paged: true`, no text) and the text is kept as page
  records (`spa/src/core/bodyPages.js`, kind `page`): one per page, chained by
  byte offsets from 0, each naming the body it was cut from (the bridge's
  `range.version`: a file's version, a digest of the whole patch; or
  `whole` for an answer split here) so two versions are never joined, and a
  page of another version reads the body again from the top. From a bridge
  announcing `bodies.pages` the pages are read with `range` as the reader
  reaches the end of what is painted (`createPagedBody`, the `pages` option
  of `createCachedBodies`, `spa/src/core/pagedFileView.js` for the Files tab,
  the diff viewport's `onNeedMore`): a commit's by the rows of the file its
  pages end inside, and a line longer than a page as the reader goes along
  it, painted as far as it has come; media is read whole into
  pages, since a picture cannot be shown half loaded. An older bridge's whole
  or cut answer is split into pages here and painted the same way, with the
  truncation notice where it was cut. A page read is a wire call: what it
  brings is kept only while the head is still the write it started from, and
  pages joined under a head are read on from only under that same write —
  both told by the record's write name (`recordWriteOf`, `record.write`),
  never its `at`, which two writes on one millisecond share. Pages live and
  die with their head: the five recent files per workspace, the workspace's
  data TTL. An oversized aggregate diff is kept without its patch and
  painted file by file.
- **Paged task lists.** From a bridge announcing `tasks.listPaged`, the sync
  pass and the Tasks tab pull `tasks.list` a page at a time
  (`spa/src/core/trackerPages.js`): each page read is written under its own
  address (its filter, cursor, limit and read number) with that read number
  in its body. The page is read back and laid over the list using its own read
  number and cursor. A completed walk removes only older pages of its filter,
  leaving newer reads alone even when they are still awaiting readback. Each
  page updates the list record for exactly the numbers it answers for, so the
  tab fills in page by page. A page can be short or empty and still name the
  next (under a label or assignee the bridge reads a bounded stretch per page);
  the pull walks on until no next is named. Every read takes a number, as it
  is asked, from a count shared by all tabs in the cache. Allocation waits
  through transient cache recovery; a refused counter write stops the read
  instead of inventing a tab-local number while shared storage is usable.
  Each page notes the stretch of task numbers it had the say on beside the
  list record, written in the same transaction as that list record
  (`spa/src/core/taskReadOrder.js`,
  `mergeCachedTogether`). That joint write waits through transient cache
  recovery before the walk advances; a refused fold stops the walk without
  advancing its cursor. A page yields every row a read asked after it had
  the say on, in any tab, present or absent, so an older page neither brings
  back a task a newer read took off the list nor overwrites a newer copy
  with the same `updated_at`. A page answers for its own rows
  and below with its own read; the numbers between the last row the walk laid
  and a page's first keep the older read of the pages that read past them,
  since the cursor does not say how far the page before read. For writers
  that are not page reads (a whole list from an older bridge, a task filed
  here) the timestamps stand in: a held row written after the page's copy of
  it, or one the page does not name that was written after the page was
  read, keeps its place. An older bridge is read whole, as before.

Durable tracked task scopes check `sync.head` every thirty seconds while
connected. Other data timers are the device presence poll against skriftapp
and the served-version check. The presence poll runs
every 15 s in the app and every 3 s on the waiting screen, and every second
after this page approves a device, until the cached list calls it online or
90 s pass (`spa/src/core/pendingPairing.js`, #321). The inbox redraws when
the committed account device listing is read back. Only a device listed
offline greys its project heads and rows. Action refusals still check the
session at the time of the press. The transport has its own:
the reconnect backoff (`spa/src/core/deviceRecovery.js`) and the peer's open
timeout and TURN-to-direct upgrade (`spa/src/core/peerLink.js`). Two more
touch data without polling for it: the persistence debounce in
`spa/src/core/localUiState.js`, which holds a UI-state edit for `debounceMs`
before writing it to IndexedDB, and the `run.adopt` re-asks in
`spa/src/core/adoption.js`, which ask again every `ADOPT_REASK_MS` (2 s), at
most `ADOPT_REASK_LIMIT` (30) times, while the bridge is still adopting a
checkout. The cross-tab sync-lock fallback (`LOCK_WAIT_MS` in
`spa/src/core/cacheSync.js`) is another, listed under Current exceptions below.
Others include the boot retry and cosmetic clocks.

**Current exceptions.** These describe today's code, not the rule. Don't copy
them into new code; each is a candidate to bring under the rule.

- **Surface-owned reads.** A few surfaces read on demand, for data the sync
  pass does not hold:
  - the Files tab lists a directory the reader expands with `fs.tree`
    (`spa/src/core/fileTree.js`);
  - the archive reads `archived.list` (`spa/src/views/archive.js`);
  - the agent rail reads `settings.get` (`spa/src/core/agentRail.js`);
  - workspace sources and project directories paint their held Git records,
    then check `git.status` with `if_status_key` on mount. Workspace review
    also checks `git.unpushed` with `if_diff_key`: a published base can change
    without moving the status key. An unchanged warm workspace remount makes
    at most these two requests, without reading refs, history or diff bodies.
    Changed answers invalidate only that directory's dependent records.
    Board notifications trigger the same checks for visible panes; hidden
    panes defer them, and hidden ref pickers defer reads until shown. Explicit
    refresh still reads through. Ref checkout drops mutable Git records before
    remounting; immutable commit patches stay cached.
- **Invalidation pushes.** Some push fields only say what moved, and the
  applier reads again:
  - `tasks` carries only ids, so the project's task list is re-read;
  - changed `files` paths re-list the directories the reader opened and
    re-read open file bodies with `fs.read` (a paged body from its first
    page, keeping the rest when the file's version has not moved);
  - a git item that could not carry its diff pulls it for the routed
    workspace, or marks it stale.
- **Cross-tab fallback.** A tab not granted the sync lock within
  `LOCK_WAIT_MS` (4 s) syncs anyway, in case the holder is frozen, and a
  browser without the Locks API syncs every tab. The cost is duplicate reads.
- **Connection-aware rendering.** Some surfaces still show device state:
  - the strip over a surface whose machine is away and not being dialled,
    worded by `spa/src/core/deviceAway.js`;
  - the notice a link to a machine with no records here shows ("Connecting
    to …" or away), `spa/src/core/deviceNotice.js`;
  - the connection icon (`spa/src/connectionStatus.js`);
  - the compose box's "… is away" note, painted before anything is queued
    (`spa/src/core/composeView.js`, #137).
  - **pending, not accepted:** the account's offline mark
    (`accountSaysAway`, written by `markWhatTheAccountNoLongerLists` in
    `spa/src/devices.js`) lands only on contexts that exist at the presence
    read. A surface stood up on a machine's records after that read shows no
    strip until the next one.

Agent and project chats, task chats and task timelines share a visit's
opening position (`spa/src/core/openingPosition.js`). The first paint places
Unread below the visible header and activity panel, leaving 12 pixels of
context in chat. A short last reply gets enough scroll range to land there
on opening or an explicit jump. When actions fold at the divider or in
the unread rows, a short opening instead keeps the reply above the composer
and fills the space above it with earlier history. The rail finishes forward
paging before it asks for context. Task chat uses the same landing and
its existing history cursor. Both cap automatic context reads at ten pages.
A read chat opens at the end.
A cached window missing its read boundary shows its start without a guessed
line. Once history reaches the boundary the view lands there unless the
reader took over. The read cursor can be a number or a device journal decimal
string. The rail waits for initial layout and history before reporting reads,
bounded by `OPENING_READ_WAIT_MS` (5 seconds). Read observations exclude rows
below the composer. Roster hydration rebinds the transcript subscription when
the transient reader becomes the canonical history, even at the same address.

Task history still pages backwards. While the oldest unread entry is missing,
the task description stays at the top and the divider waits for coverage.
A saved task chat position still applies when nothing new was said. A link to
one message takes precedence over the opening position.

At the end, short arrivals keep the end visible. A taller burst stops at the
divider. The visit keeps that landing through later pages, activity panel
changes and delayed media layout. Reader input releases the hold. If the
divider is below the reading area, `newMessagesPill.js` offers a counted jump
back to it. On the task page this shares the existing bottom button. Sending
returns to the end. Scroll compensation waits for touch and fling motion to
settle.

### Sync timing diagnostics (#873)

Settings → Diagnostics reads a tab-local, bounded `sync` record alongside the
existing connection events. `core/syncDiagnostics.js` retains eight ring periods,
32 detailed passes per period (with a total `passCount`), 64 stage spans per pass,
and the five slowest recorded RPCs. Unsettled detail is capped at 32 requests
per period; overflow retains aggregate counts only and ages are labeled as sampled.
The record uses monotonic offsets, fixed enums and
numeric counters only. Device summaries are unlabeled; no device/session/entity
IDs, parameters, paths, bodies or raw errors enter the timing record. Existing
connection events retain their previous schema.
Each pass also counts successor requests by an allowlisted reason: mutation,
read-state, visibility, connection, subscription-inbox or subscription-background.
These counters record requests even when their work is coalesced into the pass;
they are not a count of successor passes.
The six-value enum is retained; targeted read-state repairs no longer request
a pass and therefore do not add successor requests.

`cacheSync.js` stamps ring, pass, stage and finite queue capture/drain boundaries.
The held-body count is reserved as null until a cheap synchronous source exists;
diagnostics adds no inventory scan or storage wait. Selected
conversation counters describe active, retained Recent and project-owner rosters
(the categories may overlap). `sessionRpc.js` stamps queued/admitted/receipt/
settlement offsets and exposes aggregate SQL queued, admitted and timed-out-held
credits independently of pending reply promises. A local SQL admission timeout
(`deadline: "admission"`) records the `admission-cancel` outcome. Other transport
failures have a null outcome. SQL snapshots cover registered RPC sessions; live
device counts come from the sync context registry.
`httpSession.js` records HTTPS requests in the same bounded history, from
queue entry through dispatch and settlement. HTTPS has no separate receipt.
Both paths record only fixed method and scope labels.

Active request ages are computed only on report reads, using the mounted panel's
existing refresh. Copy and Share include the timing record; Clear resets its
history while preserving live counters and an active ring. Reload discards it.
No new timer, persistent store or connection-state UI is introduced.

**Copy sync timing** copies just the readable sync section, excluding connection
events. It includes the latest eight open or return samples. Open starts at
navigation time zero. Visibility and focus returns start at the accepted wake
event and record the next animation frame. Each sample estimates the frame after
the first Inbox draw and the first changes in aggregate unread and alert counts
over 30 seconds. Counts come from the cache-backed Inbox renderer. A redraw can
repeat cached data, local actions can move counts, and an edit that preserves
both totals is invisible to this measure. The frame callback provides an
estimate and cannot confirm display or arrival from the bridge.

### Connection state machine

On the first WebRTC dial, a cached capability prediction lets the app
request ICE servers alongside the relay handshake. The prediction is a
boolean scoped to the account, device and paired keys. Only the current
sealed session acceptance chooses the protocol. A mismatch discards the
prediction's mint and fetches again. Without a prediction the app waits
for acceptance. A peer cannot change sign-in handles or switch between
legacy and renewable credentials across restarts. A fresh dial can.
Speculative wake attempts and retries fetch after acceptance.

On a ten-minute login the app checks the selected candidate pair at
6½–7½ minutes from the request, and rechecks overdue timers on wake.
Only evidence of TURN prompts a renewal. A direct path keeps carrying.
The app reattaches sealed signaling, requests a fresh login and checks
the path again before restarting ICE. A new nomination with a fresh
relay allocation and a successful channel probe must confirm the switch.
The same peer keeps the app, terminal and voice channels. Renewal does
not send another greeting or replay work.

A transient failure before switching can retry within the current
login's lifetime. A refused TURN grant, expired login or failed switch
on a relay path goes through normal reconnect, which can dial with STUN
alone. Losing account access closes the peer. The independent bridge
check covers an app that has gone offline.

A relay restart leaves established HTTPS and WebRTC traffic alone. Presence
can still say offline until a heartbeat reaches the recovered issuer. That
hint does not retire a working peer. Removal from the account still does.

After both a minute away and a minute without peer traffic, a visible
WebRTC return checks the old carrier with a 1.5 s ping and starts a fresh
dial alongside it. An iframe taking focus inside the document counts as
staying on the page. Active voice, file uploads, in-place ICE recovery
and ordinary connection recovery keep their owners.

The old session alone delivers application pushes until the candidate
answers a strict greeting over its own encrypted app channel. The candidate
has its own attempt and lease. It rechecks the original device, pairing,
transport selection, session and silence before adoption. New traffic
keeps the old path. On adoption the new owner uses that greeting once
and runs the normal subscription and cache catch-up. A return to the
background, sign-out, supersession or 12 s race limit cancels the candidate.
Failure leaves the ordinary loss and recovery deadlines in charge.

`spa/src/connection.js` tracks the current **application** session for each
device. The WebRTC path uses the device's DataChannels. Its terminal session
mints a separate E2EE session through the device's rendezvous
(`mintTerminalSession`) and rides the `term` channel. Verified HTTPS uses
`spa/src/core/httpDeviceConnection.js` and an HTTP Opening with REST and SSE.
Terminal ownership for HTTPS devices is negotiated separately below.

`spa/src/core/deviceTransportSelection.js` projects the authenticated device
list and Add by URL settings into the Connection picker. Actions, files,
terminals, wake and voice use the resulting selection. The app renders the
list from disk before refreshing. The [pairing decision](#independent-connection-grants)
`transport.build_webrtc` takes precedence when present. If absent, the picker
uses `transport.rtc_allowed`. A saved choice remains pinned. A new independent
listing can make an already assigned Build HTTPS tunnel eligible for Automatic.
It never pins that tunnel or reserves a slot.
The device listing also includes per-address HTTPS registrations. Only an
explicit direct termination declaration on a current registration can create
a Direct HTTPS option. Unknown termination still requires tunnel consent.

The picker shows Add and Manage only when the device’s cached greeting
reports API 3.90.0 or later and advertises `connections.setup`. Reconnecting
keeps the cached controls visible. A cached greeting without setup support
shows an update hint. No hint appears while support is unknown.
The bridge’s profile list identifies which saved addresses reserve each bind,
including disabled addresses and overlapping wildcard binds. When editing
an address, only its own reservation can be reused.

**Device → Connection → Add Direct HTTPS** obtains the sealed owner
inventory. A `published_addresses: true` reply includes canonical `origins`
from each profile’s concrete leaf SANs and bind port. The picker can
correct a saved port in place. A wildcard or forwarded address uses the
manual form. Earlier bridges keep the profile form and earlier clients
ignore the extra result fields. Neither a draft nor a profile ID is a
credential or persisted in the app.

The optional `tailscale` suggestion comes from local CLI status. Listing
never issues a certificate. After the public-name warning, a separate
signed `tailscale` request binds the origin, bind, revision and explicit
`accept_public_name`. Success returns the new profile inventory. The
client tests and then adds or edits the address with a fresh sealed owner
authorization at each step. Provisioning alone starts no listener.

A first certificate can take longer than the signed approval lasts, since
Tailscale waits for a DNS record before the authority checks it. The bridge
allows three minutes and runs one request at a time. If there’s no result
within 12 seconds, it replies `{"reason":"tailscale_pending"}` and keeps
working. The app then reads the inventory every five seconds, each time
with a fresh approval. `tailscale.reason` stays `tailscale_pending` until the
request ends. The next listing reports a failure once. Ending the session
that approved the request, or restarting the bridge, stops the request and
saves nothing. The CLI returns the certificate and key over a pipe because
the sandboxed Mac app can’t write to the bridge’s folder.

For a matching manually configured address, the offer includes its
`renew_id`. The owner can sign that ID to switch an enabled, directly
terminated route to automatic renewal. The bridge verifies the same
local name, IP, port and revision before issuance. A fresh validated pair
replaces only the certificate references in the saved route and matching
profile. Original files, allowed app origins and address identity stay
intact. A managed address reports `managed: true` and cannot be enrolled
again. The daemon reconciles the changed credentials on that listener.

Older clients can opt in to local certificate reasons with
`certificate_reasons: true`. The new test option `diagnostics: true`
also distinguishes DNS, refused connections, TLS, local listener and
reachability failures for concrete published addresses. Network failures
on arbitrary manual targets retain a single result and the same four-second
failure deadline. **Save anyway** requires manual entry, a valid local
profile and an explicit warning about forwarding. No override is offered
for suggestions or another device’s registered origin.

On a successful TLS loop the sealed test returns a random single-use image
path component. The browser loads it anonymously under the existing image
policy. For up to seven seconds the staged socket serves just this image,
or the running direct listener checks the draft authority on that path
alone. This permits port correction without reconfiguring the live route.
The check requires the approved app origin, active Opening and matching
bind. No bearer, cookie, discovery or grant is involved. A browser failure
still permits saving for another device. A failed explicit HTTPS selection
keeps its last error in the picker and ring during retry, with a local
**Use Automatic** action. Other views continue rendering from cache.

Manage uses the same flow to edit or re-enable a route. Disable and remove
ask for confirmation and warn about losing the last route.

| Saved choice or first launch | Client behavior |
| --- | --- |
| Automatic | Try ready Direct HTTPS addresses first, then an existing ready Build HTTPS tunnel, then policy-allowed WebRTC. Personal HTTPS, manually added URLs and unknown termination still require a specific choice. |
| Explicit choice | Only try that option. If it disappears, fails or becomes restricted, keep the selection and offer recovery. A changed address, operator, disclosure revision or hosted assignment needs fresh confirmation. |
| Upgrade with a working HTTPS selection | The original migration imports a choice from the cached listing and URL setting. That choice lasts only while the pairing identity matches. |
| First listing with a pairing generation | Return to Automatic once, even if the device ID and keys have not changed. Choices saved before this update have no generation to verify. Choose a preferred route again to pin it for this pairing. |
| New client, new pairing or later tunnel assignment | Default to Automatic on a new pairing. A later assignment can join a future dial without replacing a live eligible winner. |

**Only use end-to-end encrypted connections** is off by default. The switch
chooses restricted Automatic in one write, including from a pin. Its distinct
stored ID `automatic-e2ee` makes the preceding reader block an unknown choice.
The switch applies to this account and device pairing on this client. Explicit
pins replace Automatic. While a choice read can still succeed, the app
withholds new dials, including delayed candidates in an Automatic race.
If IndexedDB is absent or the local UI store stops retrying for this page,
the app uses encrypted-only Automatic in memory, without overwriting any
saved choice. The same rule applies when a change notice arrives in another
tab. An eligible live WebRTC session keeps serving the same pairing and
the app closes a live HTTPS session. The picker reports failed saves.

`automaticEligible` filters the authenticated offers before looking up
history, scheduling attempts or probing a route. Turning on the switch
retires an active session that no longer qualifies. Reconnect, wake and
HTTP recovery use the same selection. An empty restricted plan blocks with a message in the picker.

WebRTC qualifies even when TURN relays the traffic. The Cloudflare tunnel
never qualifies. Today's Direct registrations declare termination but do not
carry a separate owner assurance bound to the current address and key. The
app treats them as unmarked, including Tailscale names. No URL, certificate
name or local hint supplies that assurance.

**Open before production (#968).** The dev picker and setup dialog explain
that tunnel traffic is encrypted in transit and TLS terminates at
Cloudflare’s edge. Older setup promised a separate choice and some account
grants required no setup at all. Decide how
existing users learn of the change before their first Automatic tunnel dial,
including a losing race. A ready assignment and a promotion notice prove no
consent. Add any required gate to `automaticEligible` before release.

On a fresh dial, history can move a Direct address ahead of other Direct
addresses only. A live WebRTC session can survive a new or withdrawn tunnel.
A wake must not start a speculative WebRTC replacement ahead of a ready tunnel.
On withdrawal the live HTTP endpoint must still match the current selection,
even if a retry retained an earlier WebRTC dial key.

`automaticRoutes.js` staggers starts by 100 ms and advances immediately on
ordinary failure. WebRTC can authenticate in parallel with the tunnel. If
WebRTC passes its greeting first, hold it until the tunnel succeeds, fails
or reaches 1,500 ms from its own start. On failure or expiry, a ready WebRTC
candidate can take over immediately. A slow tunnel can still win if no other
candidate is ready. Recheck authority and link health before adoption.
Cancel losing attempts before publishing the authenticated `session.hello`.
An origin excluded by the current document policy is skipped without
navigation. Run the controlled first and repeat timing
fixture from `spa` with `BUILD_ROUTE_TIMINGS=1 ../scripts/heavy-build.sh --short-test test/connectionOffline.test.js`.

`connectionChoices.js` saves a local choice under the authenticated account,
device, pairing generation, fingerprint and pinned transport key. Recreating
a pairing changes its generation even when both keys and IDs match.
For named addresses the browser and desktop bind discovery to the option,
origin, pairing generation and endpoint epoch. A new epoch retires an old
grant without changing the choice for the same address and reader.
An empty choice record also
marks migration complete. The listing carries policy and device information
in one cache commit. Choices supply no authority. The existing verified
discovery and grant renewal paths still check access on use. A switched
selection retires its attempt and session, including changes in another tab.
The account-level Cloudflare notice keeps its own acknowledgement under the
promotion revision in browser and desktop settings.

- **Rendezvous**: `createRelayRendezvous` (`spa/src/core/rendezvous.js`) opens
  the relay socket, mints the session (`session_init` / `session_accept`) and
  carries `rtc.*`. Its lifetime is managed by `spa/src/core/rendezvousLifecycle.js`.
- **Peer**: `openPeerLink` (`spa/src/core/peerLink.js`) opens the `app` and
  `term` channels and times out after 15 s. A relayed link settles for 20 s,
  then samples direct viability with a 5/10/20/40/60-second backoff, remaining
  at one minute while waiting for evidence. It permits one optional ICE restart
  for the peer link's entire lifetime when an alternate direct pair succeeds or
  a browser mDNS name resolves for the current generation. Eligible unresolved
  host-sweep evidence can also spend that existing budget when fresh browser
  checks are needed; skipped sweeps and absent browser host candidates cannot.
  Recovery restarts do not renew the optional budget. Failed or ping-exhausted
  browser pairs are not revived: every new generation starts the early sweep
  against its current-generation candidate port. Chromium namespace measurements observed
  unreplied host checks for about 15 seconds; Safari timing is inferred from
  [WebKit/libwebrtc source](https://github.com/WebKit/WebKit/blob/main/Source/ThirdParty/libwebrtc/Source/webrtc/p2p/base/basic_ice_controller.cc#L271),
  not measured on iOS. That restart holds relay candidates
  behind host candidates again and retains its rendezvous lease through gathering
  and delayed candidate signaling. A gathering timeout on a still-carried path
  reports pending because native ICE may still nominate later. After the attempt
  finishes, path observations stop within 120 s; this allows slow nomination
  without continuing stats work for the session's lifetime. Moving traffic to a
  direct pair does not close the browser's TURN allocation. Retiring that
  allocation is a follow-up: browser capabilities and ICE reconfiguration risks
  need investigation. `spa/src/core/transportPath.js` classifies the carrying path.
  The private connection trace records answer receipt/application, candidate
  acceptance and local candidate type/family, alongside gathering, ICE and
  connection transitions. Native failures use fixed exception-name categories;
  addresses, SDP and native error messages never enter these added trace lines.
- **Session**: `openSession` (`spa/src/core/session.js`) combines
  `spa/src/core/sessionRpc.js` (encryption, pending calls, receipts, pushes)
  with `spa/src/core/sessionSwitch.js`, which sends `rtc.*` over the rendezvous
  and everything else over the peer.
- **States**: a device's lifetime is `spa/src/core/deviceLifecycle.js` (`new` →
  `available`; unavailable as `away` / `blocked` / `refused`; `retired`). Each
  attempt is `spa/src/core/deviceConnectionAttempts.js` (`idle`, `connecting`,
  `succeeded`, `failed`). The backoff is `spa/src/core/deviceRecovery.js`. The UI
  shows the projection from `spa/src/core/connectionStatusModel.js`
  (`connected`, `attempting`, `waiting`, `offline`). The existing dashed ring
  rotates during the post-connect sync active period reported by
  `subscribeConnectionSync`: final chained passes plus each device's bounded
  queue snapshot, excluding later traffic. Reduced motion disables rotation. This
  connection status exception does not expose sync state to other cache-rendered views.
  HTTPS device rows use the current session's negotiated terminal carrier.
  The device menu fits the viewport and wraps transport labels.
  Per-device contexts live in
  `spa/src/core/deviceContexts.js`.

`changeEvents.js` asks for the mounted conversation before ordinary
subscriptions. For HTTPS it holds at most seven ordinary subscriptions, so the
mounted conversation fits even when talking to an older eight-slot bridge.
It releases stale coverage before adding other watches and accounts for an
uncertain subscribe until the ID is acknowledged or unsubscribed. A `busy`
or `unavailable` refusal, another refusal the bridge marks `retryable`, or an
HTTPS subscription timeout or uncoded request failure stays pending on the
current opening. Each episode retries on its own timer: 500 ms, doubling to a
10 s ceiling, ±20% jitter. A slot release or an updated spec can retry sooner.
Restored coverage triggers a catch-up read into the cache. Closing an HTTP
opening clears its retry timers.

An HTTP opening releases ordinary reads after the initial subscription diff
settles. Definitively refused watches give up their slots and report the
failure to their surfaces. Diagnostics record the subscription, error code,
scope kind, and requested kinds. Each device remembers a bounded set of
`invalid_params` specs across reconnects on the same API version, including
when a remounted pane generates a new subscription ID. A refusal naming
unsupported kinds can still be followed by a narrower request.

An HTTPS opening survives transient failures of its own upkeep
(`httpBrowserEndpoint.js`, `httpSession.js`). A renewal that is refused
`busy`/`overloaded`/`unavailable`, times out or meets a network failure retries
single-flight (1 s doubling, ±20% jitter, each PATCH capped at 5 s and at the
time left). It never extends the grant's existing deadline; when that deadline
passes the opening ends with stage `deadline`. A 401 or a permanent refusal
ends it at once. A transient `session.hello` failure retries on the same
opening, which is safe because the bridge's hello replaces that session's
producers. Readers join one episode, bounded by one budget (the caller's
deadline, else 12 s); cancellation, closing or a permanent refusal stop it, and
a failure is not cached for the next reader. When an established opening is
lost, `httpDeviceConnection.js` records an `http-lost` diagnostic with the
`stage` (`renewal`, `deadline`, `grant`, `stream`, `protocol`, `epoch`) and
`code`. On a normal
conversation switch, the mounted conversation uses its regular foreground
read and starts receiving pushes once the upsert lands. An HTTPS opening whose
event stream never delivered `hello` fails during stream startup, before the
SPA requests logical subscriptions.

An HTTPS opening sends its large calls one at a time (`httpLargeCalls.js`). A
large call is one whose route allows a request body over 1 MiB, the bridge's
own definition, so attaching several images sends them in order and the
bridge's one large call per opening is never asked for twice. A call waiting
for its turn has not started its timeout. A cancelled call fails at once and
keeps the order of those behind it. Closing the opening ends every waiting
call. Another opening or another device can still hold the bridge's bulk
pool, so a large call refused with a retryable `overloaded` is sent again:
after 500 ms, doubling to a 4 s ceiling, ±20% jitter. No resend starts more
than 30 s after the call's first refusal. The clock is read before each pause
and again when it wakes, because a throttled or busy tab wakes a timer late. A
resend that starts inside the 30 s has the call's whole timeout. The call
keeps its turn while it retries. The bridge refuses at admission, before it
reads the body, so the resend cannot repeat an executed call. A timeout, a
network failure or any other refusal is not sent again, and no small call is.

`sessionRpc.js` shares eight SQL sender credits across the opening's carriers
and priorities. Extra reads stay unsent and have no wire deadline yet.
Background SQL reads have a separate 12 s admission deadline, independent of
path timeout opt-outs. Expiry atomically removes the unsent reservation and
rejects with a retryable, definitely-unsent `deadline: "admission"` timeout;
it is no reason to probe the wire. Existing sync failure handling retains cached
content and recovery debt and releases the background stream slot. Foreground
SQL admission remains unchanged. Admission starts a fresh path deadline. Each
credit records its actual sending carrier and settles once on a final reply,
unsent cancellation, that carrier closing, authoritative restore, or opening
end. Receipts, timeouts, sent cancellation and switching carriers retain it.
Once the carrier's send is invoked, a rejection also retains the credit:
DataChannel sends can fail after writing chunks. Failures before that handoff
release the unsent reservation.
`connection.js` clears old SQL calls before restore greeting/resync, fenced by
the current lifetime. Affected promises receive retryable uncertain-delivery
errors; late replies cannot release replacement credits. Cache rendering and
read coordination remain independent of these admission waits.

`bridgeEpoch.js` accepts epoch/incarnation authority only from a current
greeting. Before the first greeting, authenticated `rtc.ice` and
`rtc.diagnostics` pushes and correlated bootstrap replies can reach the peer
negotiation: its channels must open before `session.hello` can run, and the
bridge reports resolving the browser's name only once per ICE generation,
usually before that greeting. The later retry for a direct path depends on that
report. Other pushes retain the epoch guard. Once a greeting establishes
authority, signaling also uses that guard. Application calls await the greeting, and every later
app/terminal frame is fenced before correlation or push delivery. An unexpected UUID asks
for a fresh greeting; it does not establish a newer epoch. Replacing an epoch
settles unsent calls as `scope_ended` and handed-off calls as
`uncertain_delivery`, releases reservations once, and never replays terminal
input. `sessionRpc.js` routes durable acks and late confirmations separately
from transport receipts, including after the original caller timed out.

A surface calls the bridge through its device context: `context.rpc(method,
params)` from `contextFor(deviceId)` or `routeContext(route)`. `context.rpc`
refuses when that device cannot answer.

HTTPS selection saves the canonical address for the paired device and account.
The address and optional pinned fingerprint are settings. Family and endpoint
epoch are renewal hints, and bearer tokens remain in memory. An account reset
keeps only the account-scoped address, fingerprint, and transport choice.
Desktop stores those fields under the account named by its current hosted sign-in
and clears its renderer storage on sign-out. An issuer-verified fingerprint
fills an unpinned desktop setting only if its address and selection still
match. Retiring a device frees its saved address slot.

A missed Opening deadline, closed stream or old-opening 401 retires the
exact opening. A temporary issuer failure during credential rotation leaves
the last verified bearer available only to the live endpoint. The bridge's
renewal response sets the next deadline.
Recovery first resumes the saved grant family. If hosted refuses the family, or
the bridge refuses a freshly minted bearer at opening, recovery uses Add by
URL's one-use challenge, bound to the saved device before hosted can mint a
replacement. Hosted reuses one live challenge for the same client, device, and
origin, including across tabs. Each saved device has its own challenge budget,
and Add by URL keeps a separate eight-slot budget per account. Hosted 429 pauses
the affected device for one minute, including across wake and manual Retry.
Verification checks the signed device proof, registration, origin,
account, endpoint epoch, and the saved fingerprint when present. A different
bridge cannot replace the saved address or receive a bearer from that proof.
When the current document's enforced CSP lacks the precise origin, recovery
loads a fresh authenticated document using the bound challenge. Device IDs
in the resume URL only prioritize owned registrations within the CSP budget.
Browser local-network permissions are enforced before connection. The transport
panel offers the browser's permission request and displays sign-in and
different-device failures. The shared recovery schedule applies while the
setting is selected. Reconnection opens a fresh session and refreshes cached
state without replaying uncertain actions.

### Terminal ownership and pane recovery

For a personal URL device on the default mount, `Opening.transport` keeps
`terminal: "webrtc"` and advertises
`terminal_websocket: {"version":1,"protocol":"build.term.v1"}`. The SPA
requires that v1 descriptor, `term.websocket` in a compatible greeting, and
a usable terminal endpoint. A missing descriptor, a compatible
declaration of a future protocol version, or an older native preload without
the complete terminal facade requires a bridge or desktop update for
terminals on every HTTPS choice. Older SPAs can use the legacy field.
WebRTC-selected devices continue using their E2EE terminal sessions. Once WSS is selected, ticket refusals, TLS/CSP and
socket failures stay on that path. The application keeps its REST/SSE session.

`terminalPeerLinks.js` and the terminal manager select one lazy owner per
tab and exact URL Opening, shared by shell and agent panes. WSS terminal
activity uses no RTC owner or relay negotiation. The manager retires the
old owner on device or Opening replacement and fences late frames,
including against the Opening's bridge epoch. URL roster reads
(`term.list`) stay on REST. The label reads the last negotiated mode for
the selected endpoint from the account cache, including on a cold mount. WSS pane
notices read the terminal session's retained pane failure and recovery state.

On transient loss the binding obtains a fresh ticket with jittered backoff
(nominally 250 ms up to 8 s) while panes still need it. It reattaches
eligible panes on the same selected device, restores the visible snapshot
and its cursor, accepts equal-cursor resets and then applies contiguous
output. A gap or staging overflow resnapshots just that pane. Agent panes
also handle pending birth and server-issued terminal ID changes. ACKs
follow emulator application, with later ACKs coalesced. Unmount cancels
the pane's pending ACK and releases its original attach ID with WSS detach.
Handed-off effects can have uncertain delivery. The client refreshes the
REST roster after uncertain create or close and never replays input,
create or close automatically.

A pane shows snapshot waiting at 10 seconds and has a 210-second deadline
per attach. The browser receives complete WebSocket messages, so pending
attaches extend its ordinary 24-second receive watchdog to cover the
earliest pending attach deadline, with a 24-second minimum. Detach re-arms
it from that point. On a dead path a single attach can fail at 210 seconds
and leave the socket alive for up to another 24 seconds (about 234 seconds
in all). Staggered attaches can keep it alive through the latest attach's
deadline, and a manual Retry starts a fresh deadline for that pane. Each
pane still fails by its own deadline. Idle browser sockets probe after five
seconds without wire work.

`snapshot_busy` retries only the affected pane. `snapshot_too_large`
shows “This screen is too large to display” and requires manual Retry.
A delivered 4008 or a ticket 409 for
`snapshot_write_timeout` stops automatic reconnect and keeps affected panes
in manual retry, even across Opening replacement. Every manual Retry that
needs a new ticket sends `retry: true`. Successful issuance clears that
Opening's timeout. One pane's Retry can reopen the shared socket, and each
affected sibling still needs its own Retry. If all panes timed out, the next
new pane mount makes one plain ticket POST and stops if it gets the same 409.

Workspace and agent consoles share the ghostty-web pane and its clipboard
handlers. Snapshot replay resets the emulator in place so the mouse selection
still reads the live buffer. The pane filters terminal control characters from
clipboard text before calling `Terminal.paste`, which supplies the framing in
bracketed-paste mode. Electron routes remapped paste shortcuts and platform
aliases through native Paste in the focused hosted main frame, with the same
paste event and existing clipboard permissions.

On desktop the complete preload facade uses opaque handles tied to the
trusted top-level hosted frame, account generation and exact Opening. Main
owns tickets and native WSS, with the hosted Origin, platform certificate
and hostname validation, and redirects and compression disabled. IPC
delivery receipts give main bounded, ordered delivery independently of
terminal cursor ACKs. Navigation and renderer exit retire old handles and
fence delayed replies.

Sign-out first marks the account signing out and advances the bridge
credential generation. Native revocation synchronously clears local handles,
terminates terminal sockets and aborts pending native work before awaiting
the hosted `POST /api/bridge-http/logout` for each access token it still
holds. Sign-out then destroys the window. Its
`closed` callback retires the WebContents captured at window creation
before clearing window references. If `destroyed` runs first, it retires
the same owner. Retirement deletes the owner entry before clearing its
remaining handles, so whichever event runs second finds no owner to clear.
The IPC lookup checks both the window and WebContents for destruction.
Sign-out awaits bridge revocations before clearing browser storage and the
HTTP cache.

The desktop access token lasts 15 minutes, and hosted binds each family to the
exact token that created it. A routine refresh leaves the handles alone and
keeps the replaced token in main-process memory until that token expires, one
at most (`access-tokens.mjs`). The next bridge renewal calls
`POST /api/devices/{id}/http-credentials` with the new token and sends the
replaced one as `previous_token` (`bridge-http-renewal.mjs`). Hosted checks that
both are live desktop tokens of the same account and that neither was logged
out, then moves that one family to the new token and issues the credential in
the same transaction. The family ID stays, so the bridge sees the same identity
and keeps the Opening and voice. Terminals still reconnect at each new
credential. Afterwards, revoking the replaced token alone no longer ends the
session. Revoking or logging out the new one does.

The whole renewal has eight seconds, including one more try after a 401 or a
network error. If a move still fails, that connection closes at once and the app
separately deletes the family with the replaced token (tried twice if unanswered)
and then with the new one, so a move that commits late cannot leave it running. A
hosted server without `previous_token` refuses the field, and the app then
reconnects as it did before. A refresh is not routine once hosted has rejected
the token. Hosted cannot tell two sign-ins of one account apart, so the app
decides what is routine, and it logs out every held token in all other cases.

### Capability gating

- Inbox controls use cached device method support for `inbox.pin`. A greeting
  must advertise it on 3.92 or later. `inboxPinState.js` previews changes in
  each view while `inboxPin.js` sends them in press order per device and item.
  On refusal, the views resume showing the cached state. A more recent cache
  write takes precedence over a late reply.

- The chat repository remembers `thread.replies` in the device's
  `thread-reply-support` cache entry. Only a device with that capability
  offers Reply in agent chat. Dispatch checks support again, including
  queued sends, so a downgrade cannot drop the reply silently.

- `hello()` in `spa/src/core/changeEvents.js` sends `session.hello` with the
  client's `api_range` over the authenticated bridge connection.
  `greetBridge()` then selects an adapter and arms the change subscriptions.
- The Connection picker uses the verified device policy and saved choice. The Opening descriptor and browser or native terminal support
  determine WSS compatibility, which is recorded in the device cache for
  rendering.
- `selectAdapter()` in `spa/src/core/bridgeApi/index.js` checks the bridge's
  `api_version` against `SPA_API_RANGE` (`>=3.24.0 <4.0.0`). A greeting with
  no version, or no greeting at all, reads as `PRE_ALPHA_API_VERSION`
  (`0.0.0`), which is rejected. A version outside the range returns
  `{unsupported: "bridge" | "app"}`, and `spa/src/views/versionGate.js` says
  which side needs updating.
- `bridge.epoch` and the greeting's exact `ack_confirm_methods` select the
  durable write service. Every listed semantic method uses it; there is no
  `write.mode` or separate ack-confirm negotiation. Session controls are
  excluded. The SPA and bridge ship together; #739 rolls before the #740 SPA.
- `capabilitiesOf()` in `spa/src/core/bridgeApi/v1/index.js` turns the greeting's
  `capabilities` array into feature flags. Every bridge the adapter admits sends
  one; the minor-version table that stood in for it went with 1.x. New features
  get a name.
- Surfaces read the flags with `bridgeCapabilities(deviceId)`
  (`spa/src/core/changeEvents.js`), which falls back to `NO_CAPABILITIES`.
  Wire 3.21.0's `git.projectSources` and `changes.projectSources` are
  `git.projectSources` and `changes.projectSources` there. Project Changes reads
  its rendering support from the per-device `project-changes-support` cache
  record (`projectChangesSupport.js`) on cold mounts; greetings update that
  record. RPC and subscription dispatch still require the current greeting's
  corresponding capability. Without source Git support, the first source keeps
  the legacy `project_id` scope and additional Git sources explain the update
  requirement. No new source selectors go to an older bridge. Sync base uses
  `sources.syncBase`; its captured-path precondition additionally requires
  `sources.syncBasePath`.
- Secret UI support is persisted per device in `secret-support`. The composer
  always offers Files or images and adds Secret only when cached support says
  all of `secrets.attachments`, `secrets.sealedUpload` and
  `secrets.metadataEvents` are present. Dispatch rechecks the current greeting;
  a held secret post may cross a reconnect with its unchanged `operation_id`,
  which `thread.post` deduplicates. Project and exact agent-generation metadata
  scopes are tracked for every rail, including task/branch rails that learn
  their project from the cached work item after mounting.
- Project and agent grant panels paint the last admitted inventory from the
  management cache. The per-device `secret-management-support` record comes
  from the greeting. The live adapter checks `secrets.management`, the
  complete secret capabilities and event, and both HTTP operation IDs before
  dispatch. Coverage also checks the task and environment capabilities.
  Replacing the opening can retire pending authority and close the editor.
- Wire 3.37.0's `environments` enables list and project creation support.
  `environmentSupport.js` remembers the latest greeting in per-device
  `environment-support` for rendering; dispatch still requires the current
  greeting. Without the capability the SPA omits environment pulls and target
  rows, uses the legacy workspace form for existing-project targets, and keeps
  the legacy Add project sheet for fresh setup. Read-only environment settings
  explain that the device needs an update. An unfinished or failed creation attempt can
  still reopen its progress screen after a downgrade; a queued creation known
  never to have been sent fails as unapplied if the greeting lacks support.
- Conversation requests preserve their captured generation and exact agent,
  conversation and thread selectors. App dispatch waits for the current
  greeting and adapter; there is no pre-greeting legacy-shape conversion.
  `conversation.reset` still controls whether the reset action is offered.
- The level menus and the older watch switches, task attachment buttons, and
  conversation compaction settings are available before a greeting (#182).
  Their values come from cached task and agent records. A late greeting does
  not replace the controls or their drafts, and an older bridge refusing a
  chosen command is explained in plain language (`commandRefusal.js`).
  Automatic task read marks still require watch support; a mounted task page
  resumes that housekeeping when its device greets.
- A flag that changes what a view draws is written to the cache at the
  greeting and read from there, so a cold mount draws what it will keep:
  `compaction.harnessThresholds` is persisted per device for compaction
  rendering. The adapter and cache service require the current greeting for
  provider-map writes and the new scope setters, including after downgrade;
  cached rendering support cannot authorize a request. A capable greeting
  enables a change subscription before refreshing authoritative policy and
  held agent records. Editors and menu changes belong to the next slice.
  `tasks.listSubtasks` is persisted by `taskSubtaskSupport.js` and read by the
  Tasks pane from cache. It enables dashboard family rollups. The separate
  `tasks.subtasks` flag enables Later and Queue.
  `tasks.waitingOn` is persisted by `taskWaitingOnSupport.js` for task-page
  Waiting on and Blocks controls, together with the highest support seen on
  that device. `taskWaitingOnActions.js` waits for the current greeting before
  dependency writes, reverse reads, saved-id retries and workspace assignment.
  A capable current greeting admits assignment normally: the bridge enforces
  prerequisites. An incapable greeting admits legacy workspace assignment only
  if the history confirms the device has never advertised waiting-on support.
  Failed history reads/writes and unknown records fail closed in the page that
  observes them; shared in-memory capability evidence also refuses assignment
  in informed open tabs. Refusals include a retry or refresh hint alongside the
  update message. Evidence that never persisted has the page-lifetime residual
  described under Waiting-on capability history. A previously capable
  device is downgraded: search and task-page new-workspace pickers refuse
  with an inline update message and retain note/selection without sending.
  Even a ready task is refused on that device; legacy writes can erase graph
  evidence, so task replicas cannot safely narrow the guard. Unassignment and
  established non-workspace targets retain their request shapes. New dependency
  verbs, create-time edges and saved-id retries still require current support.
  After reading cached device history, the sender rechecks the same greeting
  authority and validates/sends without another wait. Rendering stays entirely
  cached. `taskWaitingOnSupport.test.js` covers monotonic history, greeting
  races, prior cached support and reload; `taskWaitingAssignmentDowngrade.test.js`
  retains all six round-8 legacy-erasure reproductions through the real picker.
  Successful responses update tracker detail and list replicas through
  `taskWaitingOnCache.js`. Edge add/remove requests another detail through the
  task page's trailing reader. Search result assignment also requests a detail
  through `trackerTaskDetailsFeed.js`'s bounded trailing reader: a partial
  response must not leave an old timeline current at a newer task version.
  The mutation fence rejects reads begun before the response; the replacement
  read restores timeline history and unread mentions. Same-clock cache writes
  are distinguished by record identity. `trackerTaskChecklistDom.test.js` and
  `trackerAssignmentDetailRefresh.test.js` cover these respective paths.
  `alerts.v1` becomes whether the device keeps alerts and levels
  ([Alerts and levels](#alerts-and-levels-in-the-app)).
  `tasks.commentUserNotifies` becomes, on a device without them, the per-device Needs you rule in
  `spa/src/core/needsYouRule.js`, read by the Tasks tab and the inbox's
  watched tasks; `branches.finishDelete` becomes whether Done deletes the
  branch on that machine in `spa/src/core/branchDeleteSupport.js`, read by the
  branch surface's Done and the inbox row's; `agents.createdBy` becomes
  whether that machine's agents name their makers in
  `spa/src/core/agentLineageSupport.js`, read by the lineage reader with the
  rows, so the Agents panel lists Build agents only for a bridge that
  announced them; `fs.projectSources` is remembered in
  `spa/src/core/projectFilesSupport.js` for the project's Files notice.
  Project-source requests check the current greeting at dispatch through
  `spa/src/core/projectFilesRpc.js`. What the cache says draws the
  confirmation; the deletion itself is sent through `whenGreeted`, on the
  adapter the current session's greeting installed.
- A session is adopted before it is greeted, so `canAnswer` is true before the
  greeting's verdict. Each greeting, including a re-greeting on a new carrier
  or a restored path (`greetLiveBridge` in `spa/src/connection.js`), gets its
  own authority and arms `context.greeted`; the first hello claims the wait
  reserved at session adoption. A newer greeting supersedes every
  older one on that session, transferring pending waits to its promise; only
  the current authority can install an adapter or verdict and release the wait.
  `whenGreeted()` in `spa/src/core/deviceContexts.js` checks `stands()` and
  dispatches in the same turn: the context still owns the session, this is its
  latest issued greeting, and that greeting reported a compatible API. The
  model catalog and both project/workspace `ensure_conversation` requests use
  this authority, including owner creation through captured repository callers;
  an owner answer whose authority no longer stands is rejected too.
  The catalog checks it again when the answer arrives and inside the cache
  write transaction; a superseded answer is re-asked under the current greeting,
  or left unasked until a lost machine returns. Cached surfaces paint throughout.
  `user.present` likewise uses the greeting at dispatch and at its cache write,
  while retaining the arrival's freshness and focus checks.
- A machine's model catalog (`spa/src/core/modelCatalog.js`) is painted from
  the cache and asked again behind it: at each greeting once any surface has
  wanted it, since a restarted bridge may have changed its list and pushed
  nothing; on a `models.changed` push (`DEVICE_EVENTS` in
  `spa/src/core/changeEvents.js`, acted on armed or not, like
  `bridge.update_status`); and when the composer's model popover opens, at most
  once a minute per device and account across tabs (`modelRefreshClaim.js`).
  Asks made while one is in flight share it. The answer lands in the cache like
  any read, one that says the same repaints nothing, and a failed ask leaves
  the held list. A bridge older than the one-minute `models.list` refresh
  answers what it holds, and still asks its CLIs every ten minutes.
  `modelArrivals.js` keeps when each model ID first appeared, per device and
  provider, in the account's cache. The first full list is the baseline; a
  model that appears later wears a New badge in the popover for seven days.
  The model pickers offer what that
  machine's CLI runs and draw `modelNoteHtml` (`spa/src/core/modelPicker.js`)
  under the model select: "Update Claude Code to 2.1.284+ for Claude Sonnet
  5.5." A saved model the CLI is too old for stays selected, named with the
  version it needs. A bridge before 2.2.0 sends neither, and nothing is drawn.

### Spaces in a window (#1050)

A space is a display choice for a window. It does not change the account's
access, evict records, or stop sync. `core/spaceView.js` indexes each cached
project by device and project ID. `taskFeed.js` keeps its input intact and
projects every collection, including each device's copy, **before** computing
agent rollups. Inbox, search, navigation, task followers, references and voice
consume that projection. Only the legacy URL resolver and the push notification
privacy check ask for the full feed with `{ allSpaces: true }`. The resolver
locates a link's owner without rendering any results. The privacy check needs
to know about assignments that the current window cannot see. Independent
readers such as alert delivery, creation, settings, archive, device activity,
environment membership and source pickers use the same visibility rules.
A known project with no assignment belongs to Default. An assignment absent
from the settings document gets a locked icon and keeps its separate identity.
History with no owner stays visible while Default is the only space known
from either the document or assignments across all devices. An empty space
also counts. Deleting or hiding a project leaves unrelated chats, notices,
drafts and voice sessions alone.

`app.js` checks a link's owner before mounting its page. A deliberate link
opens that space in this window. On a capable device the router waits for
the project list, then treats a missing project the same as a deletion in
browser history. A pending cache read delays a miss until the feed catches
up with a newly created project. An unchanged list resumes only a waiting
link, leaving the Inbox alone.

Changing Space in either General page follows the project in the submitting
window. The feed can report the assignment before or after the save returns.
When the index first reflects the requested assignment, that window switches
in the same paint, retaining General and the project's chat. Rejection, leaving
the page or choosing another space cancels the follow. Other windows keep
their own selection. A space button or a move from elsewhere closes work
that no longer belongs here and replaces its address with Inbox. Clearing
the only visible chat returns the panel to its list so the space bar stays
reachable. A broken observer cannot stop delivery to the remaining readers.
Each switch closes overlays and starts a fresh Inbox frame synchronously.
Ordinary Inbox row transitions keep copies of departing rows, so using them
across spaces would expose the old content. The persistent bar and the project
General select follow the cached settings and project index independently.
A verified, unchanged document stays readable without its key. Save and
Delete show rejected writes in the open dialog. Retrying keeps the draft and
the opening revision so a concurrent change still triggers a stale error.
A switch stops recording immediately. Unsent audio and New task uploads
stay in memory with the originating composer in that tab. A replacement
device context cannot inherit the previous upload tray. A late transcript
rejoins its own draft. A successful reply upload that finishes after the
view closes appends its attachment to that task's draft.
Creation supplies the selected space on capable devices, both on the legacy
project sheet and in environment creation. The Inbox has no assignment action.

`test/browser/spacePrivacy.test.js` exercises cached boot, two tabs, deep links,
incoming updates, switching and reassignment at phone and desktop widths.
Set `BUILD_LAYOUT_SCREENSHOTS` to a directory to capture both themes.

### Surfaces

Routing is hash-based: `spa/src/core/router.js` parses and builds routes, and
`VIEWS` in `spa/src/app.js` maps a route kind to its renderer. App settings
(`spa/src/views/appSettingsPage.js`) and a device's settings
(`spa/src/views/deviceSettingsPage.js`) are pages in one frame,
`spa/src/views/settingsPageFrame.js`. The dropdown above its search, App and
every cached device with its status, is `settingsScopeMenu.js` beside it.

| Surface | Files |
| --- | --- |
| Inbox | `spa/src/views/inbox.js`, `spa/src/core/inboxShell.js`, `spa/src/core/inboxView.js`, `spa/src/core/inbox.js` |
| Side panel | `spa/src/core/layoutModel.js`, `layoutController.js`, `layoutMenu.js`, `conversationHost.js` and `spa/src/styles/layout.css`; the shade over a side that does not match in `mismatchShade.js` (+ `mismatchShadeModel.js`, `mismatchShadeRender.js`, `shadeCover.js`, `focusedSide.js`, `spa/src/styles/mismatchShade.css`) |
| Agent conversation | `spa/src/core/shell.js`, `spa/src/core/agentRail.js` (+ `agentRailModel.js`; `awaitedAgent.js` holds a linked or just-made agent for up to 30 seconds until the cached roster names it, so a late roster cannot move the reader to another chat; `createdAgents.js` keeps the agent `agent.add` answered with until the roster names it, so its chat is usable at once; `awaitedComposer.js` is the composer of a linked agent no roster names yet, which takes a draft for that agent and sends nothing), `spa/src/core/chatRepository.js`, `spa/src/core/thread*.js` |
| Tasks dashboard and search | `spa/src/views/projectView.js` and `spa/src/core/workspaceTasksTab.js` → `trackerTasksPane.js`, `trackerPaneChrome.js`, `trackerDashboardRender.js`, `trackerLaterRender.js`, `trackerFilters.js` and `trackerTasksBody.js` in `spa/src/core/` |
| Task page | `spa/src/views/trackerTaskView.js` → `spa/src/core/trackerTaskPage.js` |
| Alerts panel, bubbles and levels | `spa/src/core/alertPanel.js`, `attentionBubble.js`, `attentionLevel.js`; see [Alerts and levels](#alerts-and-levels-in-the-app) |
| Shared chat presentation | `spa/src/core/chatPresentation.js` formats day dividers and speaker times. Visible conversations refresh labels in place with `timeUpdates.js`. `chatArrival.js` checks which new rows follow the previous end of the conversation. Hidden panels, reduced motion, first paint, older history and batches over three rows skip the animation. `outgoingMotion.js` moves a message the reader sends from the composer to its row: `captureOutgoingMessage(box)` before the composer is cleared, then `play(row)` once after the paint. Only the row moves, by transform and opacity. In the agent chat `createOutgoingSends` holds each capture under its operation until that row is painted. Acknowledgements, retries, history and repaints have no capture, so they never play. A row being sent is keyed by its operation, and `thread.js` moves it to its sequence key when the receipt arrives, so the element survives. |
| Message composer | `spa/src/core/composer.js`; `composerExpansion.js`, `composerSettings.js`, `composerSettingsOptions.js`, `composerPopover.js`, `composerAction.js`, `composerVoice.js`, `voiceRecorder.js` in `spa/src/core/`; `spa/src/styles/composer.css`; recordings into text in `recordingText.js`, `transcriptionJob.js`, `wavRecording.js`, `transcriptionSettings.js`; live dictation in `composerDictation.js`, `dictationCapture.js`, `liveTranscription.js`; when and on which device in `chosenTranscription.js`, `transcriptionChoice.js` |
| Task discussion in chat | `spa/src/core/taskChat.js` mounts the transcript and composer. `taskChatControls.js` puts the task page's own status, priority, labels, assignee, notification level and More menu in its header (`trackerTaskHeader.js`, `trackerTaskInfo.js`), beside the branch; page and chat write through `taskMetadataActions.js`, so an edit shows from the cache at once and a refused one goes back, and both show and set the level through `taskLevelControl.js`. `taskChatMessage.js` paints the task's own message above the comments, with the page's body, fold, editor and checklist writes; a first visit opens there unless the watched task already has unread entries. `taskChatRelations.js` offers the task's sub-tasks, prerequisites and the tasks it blocks under the header; each group is a source in `taskRelationSources.js`, counted from the task record and read further only while its panel is open. `taskChatModel.js` groups only events attributed to an agent on this task. `taskChatReadMarks.js` checks the full task timeline for unread gaps. The chat and task page share `taskActionDispatch.js`, the task draft, the draft's secrets (`taskCommentSecrets.js`) and the `tasks.comment` write operation. |
| Activity bar under a conversation's header | `spa/src/core/floatingPanels.js` (+ `floatingPanelsRender.js`, `floatingPanelsMotion.js`) and `spa/src/styles/floatingPanels.css`: a full-width, opaque bar with counted categories. One panel opens below the bar and overlays the transcript. The caller supplies the categories and paints the open panel's rows. When the words no longer fit, the bar shows icons and counts and the panel title offers a category menu. |
| Agent activity and related tasks | `spa/src/core/agentActivity.js` mounts the bar in `#rail-activity` and pairs the kinds of `agentSurfacesModel.js` with the viewers of `agentSurfaces.js`. `taskChatRelations.js` uses the same bar for related tasks in task chat. |
| How long the agent has worked | `paintRuntime` in `spa/src/core/agentRail.js`. `#rail-runtime` ticks in the footer over the room the composer keeps for it, never inside the composer (#138). The status row above the composer holds only the session's starting line and the git facts, and is hidden without either. |
| Workspace navigation | linked project ancestry, the project's Agents menu in `spa/src/core/toolbar.js` (+ `agentMenuModel.js`, `agentMenuView.js`, `toolbarModel.js`, `toolbarRender.js`, `toolbarBreadcrumbs.js`, `navigationModel.js`, `navigationRoutes.js`), whose agents go through `pickAgent` in `agentPick.js`, which keeps a page the agent goes with, and otherwise, like the + links, through `openConversationPage` in `conversationHost.js` so the owner's page opens the chat as it stands (`showChatWhenStood` in `shell.js`); the global search in `spa/src/core/globalSearch.js` (+ `globalSearchSources.js`, `globalSearchModel.js`, `globalSearchRows.js`, `globalSearchView.js`, `searchShortcut.js`); the header navigation (Changes, Files, Tasks, Settings and the list column's toggle) in `spa/src/core/workspaceRail.js` over `directoryRail.js` ([Header navigation](#header-navigation)), mounted from `spa/src/views/workspaceView.js`; inside Changes, the per-directory tab row in `spa/src/views/workspaceChanges.js` |
| Project navigation | the header navigation (Tasks, Changes, Files, Settings) in `spa/src/core/projectRail.js` over `directoryRail.js` ([Header navigation](#header-navigation)), mounted from `spa/src/views/projectView.js` and `spa/src/views/trackerTaskView.js`; local return state in `spa/src/core/projectRailState.js` |
| Project settings and workspace management | `spa/src/views/projectSettingsPage.js` around the pages in `projectSettingsBody.js`, which a device's settings show too; one module per section beside it; the workspace list with its sizes, Done and Reclaim in `spa/src/views/projectWorkspaces.js` over `spa/src/core/projectPageModel.js`; `projectSettingsRoute.js` and `projectSettingsHistory.js` in `spa/src/core/` |
| Changes and git | `spa/src/core/gitPane.js`, `gitRender.js`, `changesReview.js`, `changesModel.js`, `changesRender.js`, mounted from `spa/src/views/projectChanges.js` (original configured sources), `spa/src/views/workspaceChanges.js` (named workspace directories) and `spa/src/views/branchView.js`; project and workspace directory panes are kept while another stands, and hide/show suspends owned editors, dialogs, listeners and layout work while preserving drafts, scroll and cache subscriptions |
| Files | `spa/src/views/files.js`, `spa/src/core/fileRoots.js` (a workspace's one root per directory), `spa/src/core/fileTree.js` (+ `fileTreeModel.js`), `spa/src/core/fileTabs.js` (+ `fileTabsModel.js`), `spa/src/core/fileViewer.js`, `spa/src/core/fileEditor.js` |
| Terminal | `spa/src/core/console.js`, `spa/src/terminal/` |
| App settings | `spa/src/views/appSettingsPage.js`; one module per category in `spa/src/views/appSettings/`; `appSettingsRoute.js`, `appSettingsSearch.js`, `settingsHistory.js` and `returnFocus.js` in `spa/src/core/` |
| Device settings | `deviceSettingsPage.js`, `settingsPageFrame.js`, `settingsScopeMenu.js`, `deviceSettings.js`, `deviceSettings/` and `devicePanels.js` in `spa/src/views/`; `deviceSettingsRoute.js`, `deviceSettingsSearch.js` and `projectSettingsSearch.js` in `spa/src/core/`; `spa/src/sheets/`; the device's projects in `spa/src/views/deviceProjects.js` and, open in place, `deviceSettings/openProject.js` |
| Device overview, a dialog over the page the reader is on | `dialog.js`, `page.js`, `overview.js` and `sections.js` in `spa/src/views/deviceDashboard/`; `deviceDialogHistory.js` keeps the link of the page under the dialog while the address bar names the dialog, so a page that rewrites its own link does it there (`pageHash`, `replacePage`); `deviceDashboardRoute.js`, `deviceMetrics.js`, `deviceMetricsRefresh.js`, `deviceReadings.js`, `deviceMethodSupport.js` and `deviceWork.js` in `spa/src/core/` |
| Project activity and disk usage | `projectActivity.js`, `projectWork.js`, `activityCalendar.js`, `activityDay.js`, `activityMarkup.js`, `projectDisk.js` and `diskMarkup.js` in `spa/src/views/deviceDashboard/`; `spa/src/core/projectDetails/`; `bridge/src/project_details/` |

Ordinary task pages center their content in one column, capped at about
880px. The sticky header spans the task panel up to the scrollbar while
its controls stay aligned with that column. On review pages the title
scrolls away and the full-width tab strip sticks. The diff and commit
rail remain beside the timeline at wide widths. Task info is a centered dialog
above 640px and a full-width, internally scrolling bottom sheet at smaller
widths. Its fields cover status, priority, assignee, labels, prerequisites,
dependents and linked workspace or conversation. The task's close or reopen
action is also available there. The dialog traps Tab focus, closes on Escape
or backdrop click and returns focus to its opener.

App settings holds what belongs to the account and this browser. Each category
is a link, `#/account/settings/<category>`, and one is mounted at a time.
`#/account/settings` alone is the category index on a phone and Account on a
desktop; `#/account/devices`, `/environments` and `/archive` still open their
categories. `APP_SETTINGS_SECTIONS` in `spa/src/views/appSettings/sections.js`
gives each category its scope text and its mount, and a new control also gets an
entry in `appSettingsSearch.js`. Search covers names and synonyms, never values.

The device menu links to App settings → Insights. Both read the same
account-scoped usage record. `accountUsage.js` refreshes it from `GET /api/usage`
when the menu or Insights opens, and every five minutes while visible.
App settings also checks for support so that the link and search result can
appear before the menu is opened. A server without the endpoint supplies
neither. The issuer owns the plan, allowances, UTC reset and estimates.
A missing TURN measurement leaves tunnel slots visible. The device list
supplies names, including any renames that land while Insights is open.

Opening App settings, a category from the index, or a device's settings adds one
history entry. `settingsHistory.js` keeps on it how many steps back the page
that was left is, so Back and the page's own Back link return there and restore
focus. App settings opened from a device's settings returns to that device.
Moving between devices keeps the one entry.

A device's settings use the same frame and categories as links,
`#/device/<id>/settings/<category>`; `#/device/<id>` and `/settings` alone are
the index. All categories are mounted once and moving between them only shows
another, so the page's connection and anything typed stay. An offline device
shows its last saved settings with the controls that need it disabled.

Its Projects category lists the device's projects, and a row opens that
project's settings in place: `#/device/<id>/settings/projects/<project>` is its
General page and `/<page>` after it is any other. The pages are the ones the
project's own settings show; `projectSettingsBody.js` draws a page for either
frame, and a new page goes there once. A dropdown moves between them. Going
deeper adds a history entry and moving between pages takes over the one it is
on, so Back goes page, project, list. Visited pages stay mounted, with what was
typed, until another project is opened. When the open project leaves the
device's list, the page goes back to the list and says so. The old list link,
`#/device/<id>/projects`, opens the category.

The device menu and a device's overview, `#/device/<id>/overview`, paint the
last `device.metrics` reading from the cache. While either is open and the page
is visible, `deviceMetricsRefresh.js` asks each connected device again every five
seconds and writes the answer to the cache; nothing is asked when both are shut.
`deviceReadings.js` turns a reading into words. A number that was not measured
is never shown as zero. The menu groups processor, memory and drive readings
on one line. When the newest sample is over five minutes old, only the time
without updates appears. The overview gives the age of the newest reading, and a
number says its own age only when it is over a minute older than that. Whether
a bridge serves a method comes from the methods its last greeting named, kept
per device by `deviceMethodSupport.js`.
The overview adds every drive, and the agents and workspaces counted off the cached
feed (`deviceWork.js`). `sections.js` registers what
else stands on it: a feature gets a host and `{ deviceId, …, onRangeChange }` or
`onDayChange`, and answers `{ dispose() }`. An unregistered feature has no link
and no route of its own.

App settings needs no device. The onboarding, waiting and presence-unavailable
screens in `spa/src/views/gate.js` set `App.gateScreen`, which lets
`renderOverGate` in `spa/src/app.js` draw App settings, or a device's settings,
over them. The page and anything typed in it stay when the gate hands the app
back. The version gates set no `gateScreen` and still hold every route. The
device menu always ends in App settings, and offline devices keep their settings
cog. That menu is the only standing way in: the Inbox has no settings control
and ends at its own last part. The connection button carries an amber dot while
a connected device has a bridge update waiting, and adds "bridge update
available" to its name; the ring, its number and what it announces stay the
connection's.

The welcome screen and App settings share the quiet Sign out link from
`spa/src/core/signOut.js`. In a browser it leaves the document for the server's
`/auth/logout` confirmation; Electron intercepts that exact same-origin path
in `desktop/src/security-policy.mjs` and invokes the Account menu's existing
credential and storage cleanup in `desktop/src/main.mjs`.

Add project (`spa/src/sheets/newRepo.js`) replaces its form with the quiet
source list in `newRepoProgress.js` while `project.create` runs. Creation's
internal pending row is not published and the bridge has no per-source
creation events, so all lines run and settle together. Escape and scrim
dismissal are blocked only until the request settles. Failure keeps the
source errors visible; Back restores the draft and focus to Create. Transport
loss or either RPC deadline shows an unknown outcome and Close, explaining
that the project may still be being created and will appear in the Projects
list if it succeeds. The existing transport-error predicate distinguishes
these from bridge refusals, including uncoded ones. A stable live summary is
outside the busy actions and atomic announcements exclude the source list. Success
writes and rereads the project cache before opening it. Dismissing the settled
sheet prevents a delayed cache write from navigating afterwards. An opening
or cache failure after successful creation keeps source lines Done and reports
the opening error separately without repainting the unchanged source list or
offering another creation attempt. The settled success action is Close.

Agent name badges use the family rule beside `shortModelName` in
`spa/src/core/agentChoice.js` and the shared painter in `agentModelBadge.js`.
They describe the current cached roster model (active model before the next
choice); task and message identities do not record the model at write time.
The family is dim monospace, with the short versioned name and known effort in
its native tooltip. Unknown model families leave no badge. Task headers and
agent-message attribution read the already held feed, and changes to cached
roster models or efforts also invalidate the thread paint.

Usage limits remain cached per device in `spa/src/core/usageLimits.js`. The
conversation banner filters those records by the selected agent's provider
family from `providerCatalog.js`, so Claude headless and TUI carriers share
their limits without displaying them on Codex sessions. Rail switches reread
the provider in focus; the new-agent chooser shows no session limit.

Unread counters count only watched conversations and tasks: those at the
`messages` [level](#alerts-and-levels-in-the-app), where the device keeps levels. A workspace's
count sums its watched agents. Conversation watches persist a thread sequence
baseline on the agent; task watches persist a timeline entry baseline
(`watch_started_after` on task records and wire summaries). Counts
start strictly after the later of that baseline and the user's read cursor.
Repeated watch requests retain the baseline; unwatching and rewatching starts a
new baseline. User-created conversations watched from creation start at zero.
Conversation reset returns its watch baseline to zero for the new history.
The SPA also treats cached `watched: false` as zero on older bridges, without
waiting for a greeting. Wire 3.19.0 announces `unread.watchScoped`; older
bridges cannot supply watch-start-scoped counts.
The project Tasks badge follows both cached list and detail records, using the
same unread calculation as Inbox, so an accepted task-page read clears both
before the next list refresh. The task page's New divider also starts after
the watch baseline (`watch_started_after`, or the legacy watch event).

This and the next paragraph describe what the app draws on a device that does
not offer [alerts](#alerts-and-levels-in-the-app). Explicit agent asks (#1464)
keep a task in Needs you until the user answers or dismisses the individual ask,
or its agent takes it back. A later comment and finishing the task leave it open.
Reading updates the unread counters independently. In the bridge each ask is
already an [alert](#alerts-and-levels), and `ask_pending` on the comment follows
that alert. The upgrade turns every ask still pending into one. Bridges before
that end an ask at the user's next comment or when the task finishes. The same
transactions publish the task, its timeline and the parent
task's ask count. Task rows carry `has_pending_asks` and
`has_unread_transient_mentions` separately. The latter covers read-scoped
creation mentions, notifications and review service mentions. A task's
`ask_resolution` changes when an ask ends, letting the cache refresh earlier
timeline windows. The task page draws Dismiss
from the cached comment and applies the acknowledgment to the cache.

Review service attention (wire 3.30.0, `tasks.review.verdictDelivery`) uses a
bridge-only `review_notice` field on task comments. `revision_ready`, `verdict_undelivered` and
`revision_undelivered` are the only marked Build notices that can raise Needs you
when `mentions_user` is true. Ordinary Build-authored mentions stay ignored.
Summary rows carry `unread_service_mentions`. Those notices raise Needs you on
active tasks and clear when read. For PRs in Changes requested
or Approved, the user assignment alone stops raising attention because action
is with the author. Pending agent asks and unread service asks still count.
Publishing a new Open revision restores user review attention. Ordinary task assignment keeps its
existing behavior. The cached SPA mirror in `trackerAttentionModel.js` applies the same marked-notice
and assignment rules, including compact summary `unread_service_mentions`.

The side panel (#1661) keeps the chosen conversation independent of the
current page. `layoutController.js` stores the preferred layout locally.
Workspace floats the panel. One column (the default) docks it from 901 px.
Two columns shows list and detail together from 1280 px. Narrowing falls
back to the nearest layout that fits without overwriting the preference.
On a phone (up to 520 px) the Inbox list and an open conversation each fill
the screen, clear of the safe areas, with the page and its controls inert
underneath. Their heads show an X in place of the layout button
(`panelEndHtml` in `hostedChatHead.js`). Only the empty conversation pane
keeps the floating card.
Choosing One column or Workspace from Two columns keeps an open conversation
visible. If the Inbox list had focus, the conversation panel takes focus.
The outgoing face becomes inert immediately and stops reporting reads.
Reversing a transition starts at its current position. Reduced motion
settles both faces immediately.

On reload, `layoutController.js` and `inboxPanelState.js` restore the tab's
preferred layout, panel visibility, choice of list or chat, and conversation
IDs from `sessionStorage`. A fresh tab or reopened app starts from the latest
choices in the browser's `build-ui` store. Existing tabs keep their own place.
Before showing the panel, `inboxShell.js` waits for the saved choices and
the conversation lookup in the cached rosters or task list. A missing
conversation returns the reader to the Inbox. A new conversation link or
notification takes precedence. The tab remembers which chat the page URL
already named so a reload after Back leaves the list in view.

The floating panel's opener waits for the same restore. `inboxOpener.js`
keeps the tray plain for the list and adds a small robot or checkbox for
the detail pane. It reads the name from the cached roster or the number
from the project's task list, including conversations the reader has muted.
The badge still counts attention across the whole Inbox.

`conversationHost.js` opens a task or an agent from cached records.
Back restores focus to the list and keeps the conversation mounted.
The task number links to the task in its project. At send time, `contextShare.js`
limits page context to the conversation's own project and device.

When the open chat is not of the open project or workspace, the side the reader
is not on is greyed (#470). `mismatchShadeModel.js` says what belongs with what,
from the cached feed and task lists:

- a Project Builder or project worker, with their project's pages and every workspace in it;
- a workspace agent, with its own workspace and its own project's pages;
- a task, with its project's pages and the workspace of the agent assigned to it.

Anything the records do not say yet counts as belonging. `focusedSide.js` holds
which side the reader is on: the one last clicked, typed in or tabbed into, or
the one they last asked for by opening a chat or moving the page. Hovering,
scrolling, the Inbox list, menus and dialogs leave it alone. `mismatchShade.js`
lays a shade over the other side, from the foot of its nav down. `shadeCover.js`
measures that nav (`#view-head`, or the head of the open chat or task
discussion) and follows it as it grows or is redrawn. It makes the covered
content inert without unmounting it. The nav stays usable: a press anywhere
on it turns to its side and does what the control pressed does, while focus only
passing through leaves the sides alone, so the keyboard can reach the shade. The
shade blurs what it covers, and its tint alone keeps its words readable where
blur is unsupported. Under "Jump To", its buttons bring the two sides back in
line. Over the page they are the chat's project, its workspace and a list of its
agent's unfinished tasks (`anchoredMenu.js`), or the task itself when the open
chat is a task's discussion. Over the chat they are the page's Project Builder,
its workspace's agent and the Agents menu. "Move back to …", and a press
anywhere else on the shade, turn to the greyed side as it is; a press that shuts
an open list does only that. A change of page, chat and side is answered once,
after the turn that made it. A phone, and a floating panel under 740 px, show
one side at a time and are never greyed.

An external file drag previews the side under the pointer (#860).
`panelFileDrops.js` cancels the browser’s file navigation in capture.
`mismatchShade.js` releases the cover and makes the shade transparent to
pointer events while keeping its controls mounted, so even a focused shade
button keeps focus on cancellation. Leaving restores the current cover.
Only the drop turns to that side. The open conversation takes files anywhere
on its panel, including the nav. On the page, hit testing after the cover
lifts finds the mounted composer or Files tree under the pointer. The
targets in `composer.js` and `filesUploadActions.js` own highlighting,
acceptance and the usual draft or upload queue. A drop elsewhere on the
page gives a brief notice. Text, links and internal drags leave the shade alone.

`focusedSide.js` keeps the bottom bar's voice and connection controls
usable above the shade (`SPARED`). The connection indicator and its menu
carry `data-over-shade`, as do Mute and Stop during a voice session (#1967).
Using them leaves the focused side unchanged. The open connection menu
also clears the floating panel on narrow screens.

A hosted chat's Back button (`backBadge.js`) and the top-bar Inbox button
show the same number of waiting Inbox entries, capped at 99 (#303, #749).
At zero, Back shows a chevron and the Inbox button has no badge.
`inboxGroups.js` counts each agent chat or task that belongs in Unread once,
whether it has unread messages, open alerts or both. It does this before
filters, folding and holds, so a read chat kept in place counts only while it
still has an alert. `conversationInbox.js` sends that count and the distinct
alerts on those rows through `inboxAttention.js`. Both buttons show the number on
orange for a question, blue for an update or green for messages alone.
The tooltip and accessible name give the full count and name the alerts behind
the colour. CSS transitions reverse from the current shape.

The Inbox (#1610) shows one conversation row per agent chat or task at
Messages or Alerts (on a device without levels, per watched one). `inboxConversations.js` reads individual agents from cached
project and workspace rosters. Chat rows use the agent name, with the project-based
default for an unnamed coordinator and the usual ordinal for other unnamed agents. Topic changes leave the heading stable.
`watchedTaskFollower.js` supplies the task rows, including completed tasks. In each collapsible group the latest
message from the user or the chat's own agent (`last_message_at`) or task
comment (`last_comment_at`) sorts first. Rows
without message evidence sort last. A status transition can change the group
but does not change the sort key. No row fetches history to fill in dates.

A pin adds the row to the unlabeled top of either grouping and removes it
from its ordinary group. The project stays visible. Pins sort by ascending
`inbox_pinned_at`, then by the stable device-qualified row key. Pinning and
unpinning end a reading hold. Muting and completion leave the pin in place
indefinitely. Snoozing also keeps it there, with an accessible “zzz” in place
of the bubble until the normal snooze clock restores it. Filters and the rules
for unread counts and Mark all read apply across the entire list.

With Status grouping, `inboxGroups.js` excludes Done and Closed tasks and completed agent chats
from Unread, including its counts and active-row holds. Done shows recent
completions and Closed shows recent discards, both for 72 hours. The SPA uses
the terminal timestamp, including the legacy timestamp fallback, or `ended_at`
for chats. Older or undated finishes without pins drop out. An open alert is the exception:
it puts even a finished row in Unread. Open rows with unseen
messages go to Unread before Working or Idle. Ordinary unread task comments
contribute to that count. Notifications, mentions and assignments supply task
attention reasons independently of the numeric badge in both groupings.
The selected row stays in its expanded group if it would move into a folded
group or age out, except that terminal tasks leave Unread immediately and
closed tasks leave Done immediately. Navigation starts a five-second grace period. Returning
keeps it in place. New unread activity takes precedence on open rows.
`conversationInbox.js` owns these holds and the device, project and type filters
for one mounted rail. The clock wakes on the next deadline. The filter banner
counts hidden entries.

`inboxFolds.js` reads the browser's saved status groups from `build-ui` before
the list first appears. By default only Unread is open. Each heading click
saves just that group's choice. Counts, empty groups and filters leave the
choice intact. Other tabs pick it up when they next load the Inbox.

**Mark all read** (`inboxMarkAllRead.js`) takes a snapshot of matching unread
rows and their cached thread sequences or task timeline cursors at each click.
The sync owner warms missing chat bounds after the visible pass, through
the two shared background slots. A new pass invalidates even queued requests.
Still-needed rows wait and retry behind that pass. Each unproven chat listens
to its own cache address for a matching thread and generation, including a
write from another tab. Proof, removal, replacement or disposal removes that
listener. An explicit retry can still ask directly.
Hidden rows and messages beyond those cursors stay unread. When a task lacks
a current detail, the click leaves it unread. `inboxTaskDetailDemand.js`
wakes the open task's sync or requests `tasks.get` without mounting a view.
Retry takes a new snapshot using the filters and cached details then in
effect. It can include activity received between clicks. Switching filters
clears the previous selection's retry notice.

The Inbox header (`inboxHeader.js`) shows the current grouping's icon, a
heading and a down chevron. **Inbox** groups by status and **Projects** by
project. Pressing the icon switches directly. The heading and chevron form
one menu button. `mountSplitMenu` handles keyboard navigation and dismissal,
and `openSurface.js` coordinates with the other header tools. The checked
row covers the header controls in place, with the other option over the
list. Both rows stay mounted across cache paints. The narrowest desktop
header keeps the icon and the named chevron button.

The panel's accessible name stays **Inbox**. The heading and shortcut names
follow the cached view. A local request survives intervening paints until
its view arrives. Only that change starts the reversible letter and icon
roll in `inboxTitleMotion.js`. Reduced motion applies the final state at once.
`chooseView` in `inboxShell.js` saves the choice as `inbox` (the default) or
`projects` in the existing Inbox view preference.

Filter and Search each open a full-width panel
(`inboxPanel.js`) that hangs below the header over the list, so rows and the
scroll position stay put. Opening Filter focuses Projects. The filter panel
(`inboxFilterPanel.js`) shows Projects, Type and Devices in one row where they
fit. In a narrow Inbox, Projects spans the first row with Type and Devices
below. Projects and Devices each accept multiple choices. Choosing none means
all. The filters apply in either grouping. Reset clears them and keeps the
grouping. `deviceFilter.js` stores the devices as
`{ deviceIds }` and still reads the older `{ deviceId }`. The filter leaves the
selected, home and creation devices alone, and creating from the Inbox starts
on a device only when exactly one is chosen.

Filter, Search, + and Layout also open after the pointer rests on them for one
second (`hoverOpen.js`). Hover only opens: it never chooses anything or takes
focus from a field in use. A menu opened this way closes shortly after the
pointer leaves both it and its button. `openSurface.js` keeps one panel or menu
open at a time. The icon, an outside press and Escape dismiss it.

Both groupings share the disclosure and the conversation row renderer.
The chevron follows the label. Both groupings centre heading counts on
the rows' round bubbles. Counts above 99 display as 99+ with the exact total
in the accessible name. Project headings show the name and the device chip,
without an icon, end with the number of rows they list, and stand further apart
than the rows inside them.
Status keeps folded headings in the footer. Project keeps all headings in one
scrolling stack, including folded headings, in the registration order stored
by each device, concatenated in account device order. The cached project
directory has no cross-device registration timestamp. Groups use device and
project identity, and row-only projects follow the directory in stable key order.
A collapsed project ends with one bubble, in place of the count, for everything
folded away in it. A folded status group also shows the unread messages in its
rows alongside any alert. The heading names the conversations, the highest
priority alert kind and its count, and the unread total. An expanded project keeps its
count, because its rows show their own bubbles.

In both groupings, `inboxGroupView.js` patches the real rows and counts from
the cache immediately. `patchList.js` transfers keyed controls between open
groups and identifies reorders within a group. Before a move, `inboxRowMotion.js`
takes an inert, unkeyed copy with the old text and bubble. Its height collapses
while the updated row expands at the same pace. Arrivals and departures use
just their visible half. Neighbours move with the layout. The empty hint
changes height with the rows and a reversal starts at the current heights.
`inboxGroupPlacement.js` holds the first stationary stop in view as those
heights change. A held press pauses row motion and an open menu follows its
button. First paint, initial cache listing, grouping and filter changes,
folds and in-place updates start no row motion. Folding still uses group
travel in `inboxMotion.js`. Reduced motion settles both immediately.

Both groupings start from the same watched agent conversations and tasks after
filters, including the same cutoff and navigation hold for Done and Closed.
Project groups then leave out snoozed rows and finished tasks.
Project groups sort those conversations by descending message time, retaining
input order on ties and placing undated rows last. A new chat turn or task comment
can reorder rows without moving their project. A workspace with multiple watched
agents contributes each agent's conversation. Workspaces, pending workspace
operations and captures are excluded from the Inbox rows and counts. A project
heading's buttons add an agent to the project or open the project's page as the
reader last had it, like the project's name in the toolbar.
Workspaces exposes keyboard-accessible
workspace destinations, Done, and Reclaim. The Reclaim button reserves room
for its pending label so starting the action keeps the workspace name and
status dot in place. On narrow screens, workspace actions move below the name
and size when Reclaim is available.

Inbox task rows come from cached `tasks.list` / `tasks.get` records through
`spa/src/core/watchedTaskFollower.js` and `watchedTaskRows.js`.
Project task lists refresh independently of device ownership and Needs-you
policy (`watchedTaskDependencies.js`). Row hints share a finite device pass
with at most one trailing pass queued; they do not reread every project's task
list or policy.
A follower publishes only what differs from its last publication (#2033):
`watchedTaskContent.js` gives what rows are made from, without the cache's own
notes on where a task's parts came from, because every pass moves those. After a
skipped publication the counts on screen are noted against the rewritten records,
as a redraw would have done. A project's first publication
waits for its cached task list, agent ownership and actual policy, including a
false policy. It also waits for one cache scan of its tasks' details, which some
unread counts come from. When a connection opens, a follower for the new session
replaces each project's follower. Until its own first publication it answers
with what the old one last showed, so no row or count drops out in between
(#2033). Only the task list is taken from the new session as soon as it is read,
since a change the user makes arrives there: a task that differs shows as it now
is, and the others keep their counts. Its first publication replaces that whole answer, so a task read or
finished elsewhere leaves then. Later reads retain per-dependency eviction and session fences;
user RPCs and cache writes do not acquire these background read slots.
Updates nobody asked for are taken up together (`updatePace.js`, #2033): the
feed's reads of the cache, the follower's agent passes, and the Inbox's redraws
for tasks, devices and environments. A project still waiting for its first
agent pass isn't held back. The first is taken up at once. While more
keep coming, the wait between two runs grows from 16 ms to 250 ms and no
further, counted from the last run, so an endless stream still shows four times
a second. It starts again after half a second without a run. A run at once
doesn't make it longer, or mounting the page would hold back the first rows of a
load. What the user does never waits. For a second after a press, or a key that isn't typing, every
update is taken up at once, because the user's own change arrives through the
cache like any other. A redraw for the user takes whatever was waiting with it.
The wait is a timer, since a hidden tab gets no animation frames and still
counts its title and badge from the rows.
Task and agent rows open their exact device's hosted conversation in either
grouping. Back restores list focus and scroll. A row's first line holds its
name beside its bubble or working mark. Its second line says where it lives.

In both groupings, a hovered or keyboard-focused row shows its action strip
in place of its second line (#830). The first icon lines up with the name,
and the buttons extend from below the first line to the bottom of the row.
The row keeps its height, title and marks. Pressing between or beyond the
buttons opens the row. The two lines fade in sequence, with an immediate
swap under reduced motion. A touch hold and a project heading show their
strip over the right end (`inboxRowActionStrip.js`). `inboxRowOptions.js`
decides what a row offers: Notifications (the
[level](#alerts-and-levels-in-the-app), or Watch on a device without levels),
Snooze and Done, and Close for a task. `inboxRowActions.js` carries a choice out
with the same optimistic updates and rollback as the headers.
`inboxRowReveal.js` decides which one row or heading shows its strip: the one
under the mouse, the one the keyboard is in, or the one held by a finger. It
remembers that by key, not by element, so a paint that replaces or moves a row
keeps its buttons, open list and question. A row that comes under a resting mouse
was not pointed at. Done and Close turn the strip into a question on the row
itself, and only its Confirm button acts.

Notifications and Snooze open a list of their choices, which hangs from its
button through `anchoredMenu.js`. That list and the file context menu share
`popupMenu.js`, which stands on the body so a cache redraw cannot replace it. A
scroll shuts it only when the row or button it opened from has moved or gone,
because a scroll event can arrive after the menu opened over a settled list.
Split button menus follow the same rule (`anchorWatch.js`): while a chat's ⋮ menu
is open the composer can fold after its delay, which scrolls the messages under a
header that stays put.

Hide stands in the project's settings, under Project lifecycle. It works from the
cache, so it stays available for a machine that never answers. It removes the
project from this browser only, and the project returns when its machine
reconnects.
Compose keeps queued captures and expires its settled capture
subscriptions after the routing linger period, independently of the Inbox.
Compose exposes an Unresolved captures disclosure from the account's cached
device feeds. It opens the existing capture decision page
for routing and retry. Resolving the capture removes the link on the cache
update.

The inbox and agent rail share `agentIsRunning` in
`spa/src/core/agentRunning.js`: an agent runs while its own loop or an agent
in its activity panel runs. The task feed derives those descendant rollups
from the freshest cached rosters, per device and project, using the cached
`agents.createdBy` capability for Build descendants. The agent's own
`working` flag stays separate for interruption controls.
The feed also derives descendant unread from that canonical lineage (#704).
Only watched conversations supply news; project and workspace ancestor dots
summarize it with an ephemeral `agents_unread` flag. Their own unread counts
remain unchanged, so a message contributes to the Inbox total only at its
owning row. Complete project rosters use the same lineage, including aliases,
and a cached read update clears ancestor dots without a history fetch.

### Alerts and levels in the app

An agent or Build raises an **alert** when it wants the user: an ask or an
update. A **level** (`messages`, `alerts`, `muted`) says what else an agent or
task brings them. The app calls them Messages & Alerts, Alerts Only and
Escalations Only (`attentionLevel.js` `LEVEL_LABELS`). The rules are in the
[Alerts and Levels Contract](<planning/v2/Alerts and Levels Contract.md>); this
section is the app's side of it, and [Alerts and levels](#alerts-and-levels) is
the bridge's.

**One switch.** `alertCache.js` `rememberAlertSupport` writes whether a device
keeps alerts at each greeting: `alerts.v1` in the capabilities and
`alerts.changed` in the events. Views ask `keepsAlerts(deviceId)` from
`alertStore.js`, so they draw the same with the device away. Without it, that
device keeps the earlier interface: the Watch switch, mentions, asks with
Dismiss, and `needsYouRule.js`. Nothing mixes the two on one device.

**One collection.** `alertSync.js` lists open alerts on greeting and on the
same foreground returns as cache sync. Each capable device refreshes
independently. `alertModel.js` merges lists and `alerts.changed` pushes by revision. The panel,
bubbles, Needs you and app icon are all computed from this record. The newest
200 ended alerts are kept too, so a message can say how its alert ended
(`alertOutcome.js`). A bridge that ends an alert while the app cannot hear it
says so only by leaving it out of the next list, so each complete list also drops
the open alerts it does not name. A list that fails is tried again after 2, 15 and
then every 60 seconds. When a bridge greets without `alerts.v1`, the app forgets
the alerts it held for it, since that bridge would never say they ended.

**Which alerts the user sees.** Only the ones the user holds: `alertStore.js`
leaves out an alert an agent holds, so no surface shows it and its message reads
as plain text. It appears when the holder changes. `alertStanding.js` finds the
snoozed sources and the muted places from the cached rows, rosters, task lists
and task details. It keeps what it read of each, so a change re-reads only the
record that changed, and changes heard during a read share the one read after it.
An alert snoozed on its own or through its source leaves the Inbox counts,
Needs you, app badge, document title and spoken alerts. A muted place's
alerts leave the bubbles only. Both stay in the panel. `countsInBubbles`
in `alertModel.js` is the one check of whether an alert counts, and every bubble
and the app icon go through `bubbleAlertsOn`. It asks the level of the alert's own
place (its agent, else its first task), never the source's, and drops a `detached`
alert, which no row can explain. An alert that agents passed up to the user
(`wasPassedUp`: the user holds it and `surfaced` is not empty) counts at its
source even when that is muted, and `alertCard.js` shows their notes under the
question. An alert on a place with no cached level counts,
and `alertLevelDemand.js` reads that task or agent into the cache once for each
greeting, trying a failed read again with the next read of the alerts.

| Part | Files in `spa/src/core/` |
| --- | --- |
| Panel | `alertPanel.js` (+ `alertPanelModel.js`, `alertCard.js`, `alertText.js`, `alertWanted.js`, `alertTarget.js`, `messageJump.js`, `arrivalMark.js`) |
| Bubbles | `attentionBubble.js`, painted by each row and roll-up; `appIconBadge.js` for the app icon's number |
| Needs you | `needsYouAlerts.js`, `taskSubtaskAlerts.js` for a parent's sub-tasks |
| Answers | `alertActions.js` (the voice agent's too), `alertDrafts.js`, `alertUnsent.js` (the words when one did not go through) |
| Levels | `attentionLevel.js` (names, bells and menu), `levelChanges.js` (sending), `levelBell.js` (the bell in the head of a task's page, a task's chat and an agent's chat), `deviceLevels.js` (whether the device keeps levels), `taskLevelControl.js` (a task's side of the bell; an agent's is in `agentRail.js`), `levelField.js` (the choice on create forms) |

- **Panel.** It stands above the composer in agent chats, task chats and task
  pages, finished tasks included. It shows one alert at a time and scrolls
  inside a height limit. The expanded card has no header. It keeps the text and
  answer choices above a single bottom row. A kind badge sits flush with the
  bottom-left corner, with only its top-right and bottom-left corners rounded.
  The raised card uses orange and “?” for a question or blue and “!” for an
  update. The badge gives screen readers the kind in words. Its centre line
  aligns with the source and actions. The local source uses a plain jump arrow
  with a hover background and a keyboard focus ring. A source on another task
  uses a label such as “On #812”. When several alerts are open, round
  chevrons straddle the left and right edges
  at mid-height. Both buttons refer to the same screen-reader-only position.
  Snooze, Clear and Send answer sit at the right. The footer stays compact with
  44 px action targets on touch screens. In narrow cards the send icon keeps
  its accessible name.
  A small collapse button overlays the text at the top right on hover or focus
  within. On devices without hover, it stays visible and the text wraps around
  it. It folds the card to a pill counting open questions, or updates when
  there are no questions. The pill's accessible name includes both counts when
  both are present. A press or a new active alert animates the change
  (`alertPanelMotion.js`) unless the reader prefers reduced motion. A chat
  message with an alert shows no options of its own. Snoozed alerts follow
  active ones.
  On each visit, the first open alerts decide whether the panel starts as a
  pill. It does when all are snoozed, including through a source. On a cold
  read, `alertStore.js` exposes the pending lookup of those cached rows so
  the card never flashes first. `alertPanel.js` tracks the visible Inbox
  conversation separately from the task page beside it. Back can hide a
  mounted chat and a redraw can replace its panel. A manual reopen lasts
  through replacements until the reader leaves. A link to a specific alert
  opens its card at the source, even when snoozed. Snoozing the current alert
  moves to the next active alert or folds the panel if none remain. A focused
  answer stays open. Reopening shows the saved draft, even before confirmation.
  The card and message mark turn grey and name the snooze. The pill shows
  only a symbol and count, grey when all alerts are snoozed. Its accessible
  name includes the snoozed count even in a mixed panel. Snooze beside Clear
  opens the same presets as a row. Unsnooze acts on the source
  when only the row is snoozed. Overlapping snoozes have separate actions.
- **Sub-task alerts** (#829). Task chats and pages include the same
  user-held alert in every ancestor's panel. `alertModel.js` uses
  `place.task_ids`, which starts at the source and lists its parents.
  If the alert counts on an agent instead, the bridge omits this chain.
  `alertStanding.js` supplies parent links from cached task lists and
  source details as far as they are known. Neither mute nor snooze removes
  a card. Bubbles still follow the alert's own place. The card's task
  number opens the source comment in the same surface, even several levels
  down. An answer, dismissal or snooze acts on the original alert ID.
  Only the source task's timeline gains the answer.
- **New alerts during a visit.** A folded panel expands to show a new active
  ask or update without moving focus. An expanded panel keeps its selection.
  A visit starts as soon as the cached alert record is available, even
  if the conversation has no alerts. A first live alert can then open a
  panel folded on a previous visit. The visit remembers open alert IDs,
  including snoozed alerts, through remounts and gaps in the cache.
  The last complete list's revision separates a cache refill from later
  arrivals. A folded panel checks the
  source's cached snooze before expanding. If several alerts arrive together
  it opens once on the first active arrival in panel order.
- **To its message.** The card has a button to the message or comment the alert
  was raised with (`alertTarget.js`), when that is in the chat or task on
  screen. Each surface passes its own jump as `goTo`: the markers' in a chat, the
  reply quotes' on a task. It loads what is missing, marks the row for a moment
  and says when there is none. Only the conversation moves. Build's own alerts
  have no message and no button. An alert raised elsewhere has a link instead.
  That link and a Needs you row carry the message in `data-lands-on`, because a
  chat's address names no message. The panel that mounts there takes it
  (`alertWanted.js`) for up to 20 seconds, so a link opened in a new tab opens
  the chat only. A comment's address names it, so its page needs no wish unless
  it already stands at that address.
- **Words.** An alert's line is markdown. `alertText.js` gives it to the card as
  HTML and to a row as plain words. The bridge cuts a line it takes from the
  message at 200 characters, so this file also ends a cut line at a whole word
  with "…" and closes or drops the markdown left open.
- **Answer composer.** The “Say something” prompt follows the suggested
  choices and stands alone for an ask with no suggestions. It has a muted
  pencil icon and a text cursor. Click, Enter or Space opens and focuses the
  answer field. The field shows “Say something” as its text-only placeholder.
  An empty field closes on blur or Escape. A field with a draft stays open.
  Saved drafts reopen the field without moving focus.
- **Answers.** The alert leaves every surface at once. A failure brings it back
  with the draft and says it was not sent. After a refusal the next try is a new
  operation; without a reply, a retry of the same answer reuses its operation
  id. If someone settled it first, the panel says how. Half-written
  answers are kept per alert in this browser. `alerts.changed` can end the alert
  before the reply arrives, and does not say whose operation did it, so the
  panel waits for the reply. If the reply is lost, `resumeAlertWrites` sends the
  same operation id again after the next greeting, or the next push that ends an
  alert, and takes `applied` from that.
- **Answers in history.** Agent chat, task chat and task comments draw an
  answer at the time of resolution. `alertReplies.js` merges the device's
  cached alerts with those embedded in loaded messages by id and revision.
  Pending answers appear at the end until the reply supplies a timestamp.
  The quote can land on an older page through the same history loader as the
  panel. The summary on the original message jumps back to the answer.
  Projected rows have no message sequence or comment id and do not contribute
  to unread counts, search or copied conversations.
  In the raising agent's chat, a user's task answer appears from the alert
  cache while sending. Once the notice arrives, its row shows the same answer
  with a link to the original task comment and separates activity runs. The
  alert ID suppresses the extra projection. For older notices, the quoted
  comment identifies a matching cached resolution. Without one, the original
  activity line remains. Chat never extracts the user's words from notice prose.
- **Unsent answers.** When an answer or a clear fails or loses, its draft holds
  `unsent` and the panel returns to that alert. A reader who has begun another
  answer, has focus in its field, or came to that alert from Needs you is left
  there: a notice in the panel leads back (`standOnUnsent` in
  `alertPanelModel.js`). The words are in `alertUnsent.js` and never carry the
  error's own text. `announcer.js` tells a screen reader once, from
  `alertActions.js`; the panel's own copies are not live regions. An answer the
  user spoke is told by voice instead, once. When it goes through, words they
  had half-written in the panel stay as a draft, with no `unsent`.
- **Bubbles.** `attentionBubble.js` combines two independent facts from the
  cache. An ask puts “?” on the left and turns the whole pill orange. An
  update does the same with “!” and blue when no ask is open. Unread messages
  put their number on the right, alone in mint when no alert remains. Reading
  clears only the number. The accessible name includes both parts. The agent
  rail, workspace groups in the agent menu, Tasks tab and menu trigger, and
  sub-task filter tabs use 99+ above 99. The Inbox and Back buttons use the
  alert colour with a conversation count capped at 99. All give the exact
  number in words.
- **Pill motion.** `attentionPillMotion.js` observes visibility on the row,
  including when the pill itself is empty. A stable key identifies the same
  place within a view. A replacement can reclaim the previous face and any
  running Web Animations during that redraw only. A changed face starts at
  the current width and colour. First paint, a move, a hidden row, an
  unchanged face and reduced motion need no new animation. Wrapping task
  titles have a dedicated slot for the pill on narrow screens.
- **Inbox.** Every agent and task at `messages` or `alerts` has a row, so each
  "?" and "!" on a heading has a row that explains it, unless a
  filter hides it. A row with an alert stands in Unread, finished or not, and in
  its project's group. A task at `alerts` never has an unread number. A heading shows its
  alerts only while folded. One that no row explains, because a filter hides the
  row, is therefore seen only on a folded project. Mark all
  read touches unread messages only. A muted place has a row and a bubble only
  while an alert passed up from it is open (`isPassedUpOn`); any other alert the
  user holds there is in its panel and Needs you.
- **Needs you** lists every open alert the user holds, asks first, whatever the
  task's level or status. A row opens the message or comment, and the panel there
  stands on that alert. A `detached` alert is read and answered in its row, and
  one that ends while open there stays until Done.
- **Levels.** The menu hangs from one bell beside the … in the head of a task's
  page (finished tasks too), a task's chat and an agent's chat, and is
  among an Inbox row's buttons. Each level has its own bell wherever it is shown or picked;
  the eye is for things that show or hide, and stands in the bell's place on a
  task's page and in an agent's chat when the device keeps no levels. Neither
  the bell nor the eye shows until the cache has said which one the device
  needs. Every choice is sent, even the level already shown,
  because it makes that level the user's own. Create forms start on `messages`.
  The device setting for watching tasks agents file is replaced by a note.
- **App icon.** The number is unread items plus open alerts. The app cannot see
  which unread message carried an alert, so it estimates the overlap from the
  row's newest unread messages and its newest alert's time.

### Window chrome

The desktop shell's macOS title bar overlays the app's first 44px row.
`core/windowControlsOverlay.js`, installed before boot, reflects the standard
`navigator.windowControlsOverlay` geometry into layout only; it exposes no
Electron bridge. `styles/window-controls.css` clears the native traffic lights
in the docked inbox, conversation header or main toolbar, follows the overlay
breakpoint, and marks empty headers draggable while excluding interactive
targets and menus. An absent/inactive overlay (browser, standalone PWA or native
fullscreen) keeps the ordinary shell layout. Linux/Windows retain native chrome.

Development builds (`VITE_BUILD_CHANNEL=dev`) mark the connection button with a
compact “D” corner bubble and the accessible description “Dev build”.
`core/buildChannel.js` sets the tab title before boot and decorates the button
when `connectionStatus.js` creates it; connection transitions retain that node.
Production builds have neither the bubble nor its description.

### The message composer

Conversations and task comments share one composer: `core/composer.js` for the
markup, draft and attachments, and `styles/composer.css` for the layout, which
follows the composer's own width, never the window's. Each surface keeps its
own submission rules.

It has three shapes, which `composerExpansion.js` chooses. Focusing the field
opens it (`is-expanded`): the text at its full height above a row of controls.
Collapsed with text, the field keeps one full line above the same row, showing
the start of the draft. Collapsed and empty, everything shares one row. Text
that is only white space counts as none. `is-stacked` marks the two shapes with
a row of controls, and follows the text at once however it changed: the field's
`input` event, or the controller's `fit()` where a draft is set from code.

The composer stays open while anything in it is in use: focus, a press on one of
its controls, or a hold taken by a popover or a recording. It collapses
`COLLAPSE_DELAY_MS` (15 seconds) after that ends; using it again starts the delay
over, and `dispose()` drops it. A reader who is scrolling or selecting text then
puts the collapse off until they are done (`readerActivity.js`). Safari gives a
pressed button's focus to its nearest focusable ancestor (the conversation host),
which counts as use. Pressing Send leaves
the field its focus (`keepFieldFocusOnSend`), so the keyboard stays up and Send
stays under the finger until the click. A change of shape changes only those two
classes. The same nodes are laid out differently, so focus, caret, undo and an
IME composition carry on.

The row reads runtime, message, model, paperclip, microphone, send. The runtime
is drawn over an empty room inside the box and lets a tap through to it, which
focuses the field (`focusFieldFromRuntime`); without a runtime the room has no
width. When the row is too narrow the model's name shortens before the message
goes under `--composer-field-min`.

Files and viewing context stand in a scrolling strip above the box. A file's tile shows
its picture or type, and `composerTip.js` its name. One press on a picture
opens its preview, which holds its Remove across from Close; the preview of a
posted picture has none. Any other file, and a picture whose upload failed, opens
`composerAttachmentPopover.js` with its name, state and actions.

`composerSettings.js` holds the model and its reasoning in one popover. Both are
a draft until Apply. `composerSettingsOptions.js` paints its rows, keyed, so a
catalog that changes while it is open closes up the rows that go and opens out
the ones that come. The rows that stay are the same nodes: focus and the rows
in view hold still, and a chosen model the catalog dropped keeps a row. Reduced
motion changes the rows at once. Popovers stand on `document.body`, take Escape with
`preventDefault`, and so close before anything behind them.

`composerAction.js` alone decides what the primary button does: send, or stop
the agent when there is nothing to send. While a recording is under way it is a
disabled Send, because the recording has its own Stop. Viewing context never
enables Send by itself.

`voiceRecorder.js` owns the microphone and the finished recording.
`voiceRecordings.js` keeps one per conversation or task, so a recording survives
the view being rebuilt.
Only `start()` asks for the microphone, and it is released when recording ends
for any reason. Except for live dictation, `composerVoice.js` covers the
message field and preserves the draft underneath. Discard stands at the left in every state and Stop at the right,
so a second tap on Stop cannot throw the recording away. What a recording is to the bridge is under Recordings in
[Messages to agents](#messages-to-agents).

Who may use the microphone is decided outside the SPA. The app server's
`permissions-policy` header allows it to Build's own origin only.
`desktop/src/security-policy.mjs` grants `media` only to the main frame
of the Build origin in Build's main window, and only when audio is all that is
asked for. The packaged
Mac app also needs `desktop/assets/entitlements.mac.plist` and the usage text in
`desktop/package.json`.

`voiceAvailability.js` is the one rule for a recipient a recording cannot reach:
the microphone is hidden, and a finished recording can be played or
discarded but not sent, with the reason naming the model and the connection. The
microphone also stays hidden until the cache can say, unless the machine turns
recordings into text (below), and stays in place through a recording under way
or waiting to be sent. It goes by `audio_input` on the running model, as the
machine's cached catalog lists it; on a task, the recipient is the agent that
holds it. `voiceMessage.js` holds what every composer shares: the microphone, the
recording's delivery and the primary button. `taskVoice.js` adapts it to both
task reply boxes. A recording is a comment
of its own, with the tray's files; words and secrets in the box stay a draft. It
is let go once the comment is taken or the write queue holds it. A refused one
stays in the composer and is not restored to the tray as a file as well.

A conversation sends a recording the same way, through `wireThreadComposer` and
a `standalone` submission in `chatRepository.js`. That takes the files and the
viewing context, and leaves the words and their secrets as the draft. Refused,
it is kept as a failed message beside the draft, never put over it.

For batch transcription, Stop starts the conversion to text. When they do and which
device does it is one choice in App settings › Transcription for every chat and
task, whichever device they are on (#673). `transcriptionChoice.js` keeps it per
account in this browser, and `chosenTranscription.js` turns it into the calls of
that one device. Until something is chosen, each chat goes by its own device's
`transcription` settings, cached per device by `transcriptionSettings.js`. A
chosen device that is away, too old, unpaired or not set up fails the recording
and is named; no other device is ever asked. Choosing a device that is off turns
it on there, which reaches browsers with nothing chosen, so the page says so
first and holds the choice until it has. While the choice is still being
read, nothing is decided and the recording waits. `wavRecording.js` has the browser decode its own recording, WebM or
MP4, and write 16 kHz mono WAV. `transcriptionJob.js` runs the job on the
machine. `recordingText.js` holds one recording's text per recorder, so leaving
the view loses neither. `voiceMessage.js` then puts the text after the draft, as
if typed, and gives the recording up. A failed one keeps the recording, with the
reason, Retry and Discard, and Use the sound where the recipient can hear it. Such a recording stops itself at 2:30, which the
timer shows. An older bridge has no `transcription` capability and changes
nothing. The microphone is hidden only when the recipient can neither hear a
recording nor have it made into text, and never while one is being transcribed
or has failed; the composer stays open over both. It is also offered before the
machine has listed its models, because a recording is then usable either way:
once the list arrives it is sent as sound or turned into text.

Live dictation keeps the typing layout on all four surfaces. It requires
a recording known to become text, the chosen device's cached built-in
settings and the complete live capability. Server, Command, older devices
and recordings intended for sound keep the existing flow. On the microphone
press `dictationCapture.js` resumes Web Audio during user activation, then
uses the same microphone stream as MediaRecorder. A silent AudioWorklet
in `voiceAgent/worklet.js` filters and resamples at the native input rate,
and flushes the final short block on Stop. There is no second microphone.

`liveTranscription.js` serializes calls and bounds the backlog to eight
blocks. `recordingText.js` pins the device across live recognition, fallback
and retry. If capture stalls, the connection drops or the session fails,
the browser still holds the file and uses the whole-recording path on Stop.
If the whole file produces different wording for a settled phrase, the
browser keeps that phrase and retries only the audio after the last settled
sample. If the device is still away the recording is kept for Retry.

`composerDictation.js` draws the preview after the editable draft with a
quieter dotted underline for tentative words. The waveform replaces the
microphone and stops dictation on the next press. Editing affects the draft
alone. After composition ends the final text is appended once to the latest
draft, preserving the selection. Nothing is submitted automatically.

The new task form (`taskComposer.js`) has nobody to listen, so it mounts
`voiceMessage.js` without a `deliver`: there is a microphone only where
recordings become text, and the text joins the description. The recording is never one of the task's files, and the task cannot
be filed while one is under way, being transcribed or failed. Closing the form
stops the microphone and keeps the recording in this page's memory, so its text
joins the draft's description when the form is opened again. Cancel asks first, then throws
both away.

`views/appSettings/transcription.js` is the settings category. Before it saves a
device it makes sure that device takes recordings: a switch that is off is moved
to `when_needed`, never `always`, because browsers with nothing chosen go by it,
and one already on is left alone. If that fails the choice is not saved. The
chosen device's own setup stands beneath, in `transcriptionPanel.js`, which
never sends a mode. Old `#/device/<id>/settings/transcription` links and device
settings search lead to this page. `transcriptionEngine.js` is its part for the
built-in engine: what it costs, then downloading, cancelling and removing it. Its cached
status is asked for again each second while an install runs.

### Message headers in agent and project chats

`chatSpeakerHtml` in `chatPresentation.js` wraps the header of each authored
row, including projected answers and messages sent between agents. The
message bounds its sticky `.thread-speaker` against the conversation panel.
`agentActivity.js` samples the transcript below the chat header and any
activity bar or open panel. Every speaker, including the agent named in the
chat header, pins there with the message time and row actions. A grouped
message lets its first line pass before pinning its repeated name without
moving the body. `domPatch.js` keeps the pinned mark when a message repaints.

`trackPanelEdge` reserves the closed bar's height before the first message
and measures the whole layer for sticky offsets and jump targets, including
during transitions. Task chat uses the same tracking for `.task-entry-head`
on the task description, comments, answers and action lists with a named
actor. Task detail pages keep their own header offset.

### Message replies (#693)

`copyButton.js` puts Reply beside Copy. The task page keeps the existing
review composer for review comments. Other comments use the draft shared
by task chat and the task page. Agent chat keeps the selection in the
conversation draft. `replyComposer.js` shows it above the field, with × or
Escape to clear only the selection. Sending captures it with the words
or recording for recovery and retry.

`replyQuote.js` escapes a single line of text. A known missing source has
no jump button. To visit an earlier page the reader presses the line, which
uses the agent message or task comment history loader and arrival mark.
Alert answers own the jumps inside `[data-alert-answer]`.

### Copy buttons and code wrapping (#481)

`copyButton.js` draws the copy buttons on code blocks, quotes and agents'
messages and comments, and the wrap toggle on code. They are part of the render,
so a repaint finds the same button and keeps its focus. A quote's or message's
button carries the source it copies in one escaped attribute; code is read from
its block at the press. `copyControls.js`, installed once at boot, answers every
press from one document listener. `codeWrap.js` holds the wrap choice: one per
device, in `localStorage`, mirrored on the root element for the stylesheet. A
drawn Mermaid diagram hides its source and the source's buttons with it. The
icon, not the button, lines up with the edge of what it copies: the button
reaches past it into the margin by `--copy-button-air` (`copyButtons.css`), so a
finger's 44px target costs no room. A box that folds with `overflow:hidden` has
to extend over that margin, or it cuts the target off.

### Mermaid fences (#889)

The shared markdown fence reader emits escaped source for complete `mermaid`
fences. `markdownMermaid.js`, installed once at boot, progressively enhances
cached DOM paints; ordinary code blocks and unfinished streaming fences remain
unchanged. It imports `mermaidRenderer.js` lazily, which dynamically loads the
pinned Mermaid library only after source-policy validation. No connection state
or bridge API participates. The controller follows `data-theme`, fences stale
async completions, and preserves source plus a quiet error on failure.

Mermaid uses strict security and text-only labels, but its live measurement DOM
makes final-output sanitization alone insufficient. Authored configuration,
HTML (except attribute-free `<br>`, `<br/>`, and `<br />` line breaks, case-insensitive),
entities/escapes, custom styles, links, image/icon metadata and legacy
sequence actor properties/details are rejected before rendering. An owned
measurement container is always removed. Global render/configuration calls are
serialized; up to 32 source/theme results are cached. `mermaidSvg.js` rebuilds
geometry/text into a narrow SVG vocabulary, removes CSS and resource-bearing
constructs, remaps local IDs per mounted copy and emits only fixed semantic
classes styled with application tokens. The SPA previously had no DOM sanitizer;
its synchronous markdown boundary remains escape-first. See the
[dependency review](planning/v2/Mermaid%20Dependency%20Review.md) and
[markdown security checklist](planning/v2/Markdown%20Rendering%20Security%20Checklist.md)
for deliberate syntax limits and regression evidence.

### Theming

Tokens are CSS custom properties in `spa/src/styles.css`. The light theme
lives on `:root` and the dark theme on `:root[data-theme="dark"]`.
`spa/public/theme-boot.js` sets `data-theme` before first paint.
`spa/src/core/theme.js` keeps the page and browser chrome in sync with the
saved preference. System follows OS changes while the page is open.
Identity badge colors live only in `core/theme.js`.
`applyTheme` installs the twelve `--badge-1` … `--badge-12` backgrounds and
`--badge-ink` for the resolved theme. Cached device-qualified environment keys
select a stable hue; row names supply the first two Unicode letters, each
uppercased only when the result is one code point (otherwise the original
letter is kept; `?` without letters). Badges retain the original 16px SVG slots.
Their letters are CSS-generated inside an aria-hidden SVG foreignObject, so
badges contribute no DOM text or accessible name to neighboring labels.

- `--app` fills the page and the gaps between panels. `--inbox` and `--chat`
  fill the two reading surfaces. Menus and popovers use `--raised`, and
  composers use `--input`. The older names `--bg` and `--panel` refer to
  `--app` and `--chat` respectively.
- Text and icons use `--text`, `--secondary` or `--accent`. The accent is
  `#00684f` in Light and `#5affc2` in Dark. Selected rows use `--selected`,
  `--selected-border` and `--selected-text`.
- `--mint` (`--accent-fill`) fills controls and badges with `#5affc2` in both
  themes. Pair it with `--on-mint` (`--accent-ink`) for legible text.
- An update uses `--update` (#558fff) with `--on-update` (#131313) in both
  themes. Its panel uses a tint of the same blue. An ask uses `--ask` and
  `--on-ask`. The marks distinguish the two without relying on colour.

Controls use `--motion-fast` (120 ms) and moving panels use `--motion-panel`
(190 ms). Both follow `--motion-ease`. Scripted transitions read these values
through `spa/src/core/motionTokens.js`. Reduced motion sets both durations to
zero. Apply the final state immediately when the duration is zero.

### SPA tests

Vitest is configured in the `test` block of `spa/vite.config.js`, with two
projects:

- `unit`: `spa/test/**/*.test.js` outside `spa/test/browser/`. Suites that touch
  the DOM declare `@vitest-environment jsdom`. `fake-indexeddb` stands in for the
  cache.
- `layout`: `spa/test/browser/*.test.js`, run in real Chromium through
  `spa/test/browser/layoutHarness.mjs` (`playwright-core`, Chromium on `PATH` or
  `CHROMIUM_PATH`).

`npm test` runs both; `npm run test:browser` runs only `layout`. Setup files are
in `spa/test/setup/`. `spa/eslint.config.js` has one rule for `src/`,
`complexity` max 10, whose ratchet count is pinned by
`spa/test/complexityRatchet.test.js`, and one for `test/`: no async predicate in
`page.waitForFunction`, which never waits for it (`waitForAsync` does).

---

## Where to look

| Task | Files |
| --- | --- |
| Add an RPC verb | a handler and typed params/result in `bridge/src/api/v1/<family>.rs`, listed in that file's `methods()` with `v1_method!`; a fixture `fixtures/api/v1/<verb>.json` (`bridge/tests/api_contract.rs` fails without one). The capability is announced automatically. Verbs that need the caller's session go in `session_scoped()` in `bridge/src/app/rpc.rs` and `LEGACY_METHODS` in `bridge/src/api/mod.rs` instead |
| Call a new verb from the SPA | `context.rpc("ns.verb", params)` from `spa/src/core/deviceContexts.js`; write the result into the cache (`spa/src/core/localCache.js`, or read it in `spa/src/core/cacheSync.js`) and have the view `subscribeCache`; gate it on its name in `capabilitiesOf()` (`spa/src/core/bridgeApi/v1/index.js`) and `NO_CAPABILITIES` (`spa/src/core/changeEvents.js`) |
| Add a push event | emit through `ChangeBus` (`bridge/src/changes.rs`); on the SPA side add it to `EVENT_TYPES` (`spa/src/core/bridgeApi/v1/index.js`) and its dispatcher in `spa/src/core/changeEvents.js`; example in `fixtures/api/v1/events.json` |
| Bump the wire version | `API_VERSION` in `bridge/src/api/mod.rs`, `"current"` in `fixtures/api/versions.json`, `fixtures/api/v1/session.hello.json`, and the new fixtures' `since`. A named feature goes in `FEATURE_CAPABILITIES` (same file). Then `node scripts/api-verbs-manifest.mjs` writes `fixtures/api/verbs-<previous minor>.json` (delete the old one; for a new major, pass the commit the previous release shipped from, and for a later patch of that major's first minor, the commit its `.0` shipped from): the contract tests hold every verb and capability absent from it to the new `since`, and only a new major's `.0.0` may drop one |
| Add a view | a route in `spa/src/core/router.js`; `spa/src/views/<name>.js`; register it in `VIEWS` in `spa/src/app.js`; rail or console via `spa/src/core/shell.js`; styles in `spa/src/styles/`; tests in `spa/test/` |
| Change environments or workspace creation | model/migration in `bridge/src/app/environments/`, identity and source membership in `bridge/src/app/projects/`, journal admission/executor in `bridge/src/app/creation.rs` + `creation/`, wire in `bridge/src/api/v1/environment.rs`; SPA cache/support in `spa/src/core/environmentCache.js` and `environmentSupport.js`, wizard/progress in `createWorkspaceWizard.js`, `createWorkspaceProgress.js` and `createWorkspaceTargets.js` |
| Change the Files explorer | `spa/src/views/files.js` shares previews, edits and file tabs; `spa/src/core/filesRoots.js` provides project/workspace roots; `fileRoots.js` and `fileTree.js` mount their trees; `directoryScope.js` separates directory records from layout state |
| Change what a project page can do | the app's answers in `spa/src/core/projectPages/methods.js` and `actions.js`; the page's side in `bridge/runtime/pages/runtime.js`, `preview.js` and `SKILL.md`; a change that breaks a published page needs a new `PAGE_API` ([Project pages and assets](#project-pages-and-assets)) |
| Add an MCP tool | a `BridgeAction` variant with its `tool_name()` and `surfaces()` arms and a schema in the right `*_tools()` list in `bridge/src/mcp.rs`; handle it in `bridge/src/app/mcp.rs` (or `bridge/src/app/conversations/` for thread actions) |
| Add a harness | a `Harness` impl in `bridge/src/harness/`, an `AgentProvider` variant in `bridge/src/models.rs`, and its arm in `harness_for()` |
| Change what Build says to an agent | the wording in `bridge/templates/messages/` and its `MESSAGE_*` constant in `bridge/src/templates.rs`; a new kind of message is a `MessageKind` variant every harness's `framing()` answers (`bridge/src/agent_message/`); goldens in `bridge/src/agent_message/golden/` ([Messages to agents](#messages-to-agents)) |
| Change what an agent runs under | `bridge/src/priority.rs`, `bridge/src/service/systemd.rs` |
| Render markdown, or add a reference shape | always `markdownHtml(text, { place, mode })` from `spa/src/core/markdown.js`, the one entry point (`spa/test/markdownEntry.test.js` fails anything else); blocks in `spa/src/core/markdownBlocks.js`; reference syntax in `spa/src/core/markdownRefs.js`, links and labels in `spa/src/core/markdownLinks.js`, web links (`[text](url)`, bare http(s) URLs; http/https/mailto only, new tab) in `spa/src/core/markdownWebLinks.js`, resolution against the account-wide index in `spa/src/core/referenceTargets.js`/`referenceIndex.js` (filled by `referenceIndexFeed.js`); teach agents a new shape in `bridge/templates/notes/link_markup.md`, the protocol bullet in `bridge/src/orchestrator/workspace.rs` and `reference_shapes_note!` in `bridge/src/mcp.rs`; the XSS rules are `planning/v2/Markdown Rendering Security Checklist.md` |
| Name a project anywhere in the SPA | `projectDeviceName` in `spa/src/core/projectDevice.js` answers which device follows it: every project says its own once the account has two devices, and none does with one. Draw it with `projectWithDeviceHtml` or `deviceChipHtml` (`spa/src/core/deviceChip.js`), or as "Name · Device" with `projectText` where only text fits. |
| Change how a device is paired | the bridge's printed block and approve link in `bridge/src/pairing.rs`; the installers' framing in `scripts/install.sh`; `#/pair/<code>` in `spa/src/core/pairLink.js` opens `spa/src/sheets/addDevice.js` (`openPairingLink` in `spa/src/views/gate.js`); the fragment survives sign-in through `withArrivalFragment` in `skriftapp/buildapp/landing/passkey-signin.js`; the rules are `planning/v2/Device Pairing Security Checklist.md` |
| Change a colour | tokens in `spa/src/styles.css` (both themes) |
| Change transport or ICE | `bridge/src/rtc.rs`, `bridge/src/rtc/policy.rs`, `spa/src/core/peerLink.js`, `spa/src/connection.js` |
| Trace an upload refused with `overloaded` | the bridge log line `http_admission_refused` from `bridge/src/http/runtime/admission.rs`; the limits and the large-call wait in `bridge/src/http/limits.rs`; the disconnect watch in `bridge/src/http/listener/peer_close.rs`; the SPA order and resend in `spa/src/core/httpLargeCalls.js` |
| Trace terminal WSS admission or output | `bridge/src/http/runtime/terminal_tickets.rs`, `bridge/src/http/runtime/terminal.rs` and `terminal/`, `bridge/src/http/terminal_upgrade.rs`, `bridge/src/http/listener/write_progress.rs`, `bridge/src/execution/session/snapshots.rs` and the [v1 fixture](fixtures/api/http/terminal-websocket-v1.json) |
| Measure how useful voice is, or compare two versions of it | `scripts/voice-evaluation/README.md`: requests in `cases/`, asked through the real app and bridge with a made-up account; scored in `scoring.py` |
| Trace voice in the desktop app | `spa/src/core/httpDesktopVoice.js`, `spa/src/core/voiceAgent/wss.js`, `desktop/src/preload.cjs`, `desktop/src/bridge-http-ipc.mjs` and `desktop/src/bridge-http-voice.mjs`; the real-app run is under Terminal WSS qualification in `scripts/bridge-http-qualification/README.md` |
| Trace terminal selection, pane recovery or native retirement | `spa/src/core/httpSession.js`, `spa/src/core/terminalPeerLinks.js`, `spa/src/terminal/webSocketSession.js`, `spa/src/terminal/webSocketBinding.js`, `spa/src/core/terminalWebSocket.js`, `desktop/src/bridge-http-terminal.mjs`, `desktop/src/bridge-http-ipc.mjs` and `desktop/src/main.mjs` |
