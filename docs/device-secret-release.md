# Session secret release and task staging

This is a private device-local protocol for trusted launched Build agents. It
has no MCP tool, HTTP route or browser value-read verb. Agent scope authorizes
the exact agent, canonical conversation and generation. Project scope authorizes
current agents of that canonical project, including its coordinator. A secret ID,
workspace path, CWD, task assignment or caller-supplied project selector confers
no authority.

Each agent launch receives its own purpose-limited capability in dedicated
`BRIDGE_SECRET_*` environment variables. It is separate from the MCP token and
bound to device, channel, owner, canonical project, conversation, generation and
session incarnation. Reset/removal invalidates it; a same-generation restart
receives a fresh capability and retains the grant. Descendants using that launch
context act as the parent agent. Terminal tabs and executable probes receive no
agent secret capability. Build agents are trusted with values they retrieve;
raw output can enter tool transcripts or terminal history.

The injected variables are `BRIDGE_SECRET_SOCKET` (exact local socket),
`BRIDGE_SECRET_CHANNEL` (the CLI `--env` binding), `BRIDGE_SECRET_AGENT`
(request `agent_id`), `BRIDGE_SECRET_OWNER` (informational only), and
`BRIDGE_SECRET_TOKEN` (request `capability`), plus `BRIDGE_SECRET_BRIDGE`
(the absolute executable used by the repository facade). The server derives owner, project,
device and generation from its issued record; those are never request selectors.

## Private socket protocol

The socket path is the configured MCP control path plus `.secrets`, mode 0600.
The runtime CLI slice consumes this protocol; it must use the injected socket,
never discover an agent or device from a directory or scan service state.

One connection carries one newline-terminated JSON request (at most 2,048 bytes,
including newline). Only these fields are accepted:

```json
{"agent_id":"agent-example","capability":"<launch capability>","secret_id":"sec_00000000-0000-4000-8000-000000000001","request_id":"00000000-0000-4000-8000-000000000002"}
```

Client request IDs are canonical UUIDs used only for bounded request admission;
they are never copied into durable audit. Each new audit group receives a fresh
bridge-generated UUID, independent of the client request ID.
The capability is authentication material; it
must never enter argv, diagnostics, message text, history or audit records.

Success starts with `{"ok":true,"length":N}\n`, followed by exactly N raw bytes
(up to 16 KiB), with no extra newline. Failure is one fixed JSON line:
`{"ok":false,"error":"<code>"}\n`. Codes are `unauthorized`,
`secret_unavailable`, `secret_expired`, `secret_revoked` and `secret_limit`.
Malformed or oversized requests fail as `unauthorized`. Unknown IDs, wrong
scope/project/generation and unavailable/corrupt vaults share
`secret_unavailable`. Only an authenticated, currently authorized recipient may
learn an expired/revoked status. No request or value is echoed.

There are at most four active connections/jobs, a 250-ms pre-auth frame
deadline, a five-second output budget, 64 admitted requests per second in total, and 16 per capability per
second. Excess connections close immediately. Rate counters retain only a
bounded set of capability digests for the current window, not capability text.
A disconnected consumer can have a committed release audit without receiving
all bytes; an audit records release authorization, not downstream use.

## Ordering and audit

Release checks current issued-session authority and committed membership, then
checks scope before status. Its metadata transaction serializes against removal,
reset, project retirement, revoke and expiry. Every authorized release is
FULL-committed to SQLite before any value bytes are sent. A failed audit write
refuses the release. A release already committed may finish after revocation;
a later release cannot pass its tombstone.

Audit contains resolved metadata IDs, caller/generation/session incarnation,
a bridge-generated audit request UUID, time and outcome. Denials for unknown
targets, wrong-scope targets and authenticated callers in archived projects use
the fixed `unavailable` sentinel. Audit omits the supplied secret IDs for those
denials and omits client request IDs for every attempt. Known targets and
summary keys come only from the authorized stored record. It contains no
values, value hashes, command arguments or child output. Authorized releases
remain individually attributable. Authenticated denials coalesce per resolved
caller/session, target and outcome in one-minute windows, with first/last
timestamps and a saturating attempt count. At most 4,096 denial groups are
retained; insertion evicts the oldest denial group, preserving release rows and
per-secret totals. Internal bounded keyset readers support per-secret and
indexed per-caller audit pages, including `unavailable` targets. These readers
carry metadata only and grant no retrieval authority. Invalid capability
failures are coalesced. Maintenance drops detailed events older than
90 days while retaining summaries (last release, count and status). It runs
outside the global app lock.

A same-scope edit advances the revision on the existing logical ID. A scope
move retires that ID and activates a new one with its own release authority.
Private release checks the committed selection and revision before recording
the audit, so a reset or membership change still applies to the currently
authorized recipient. See the [settings management wire](secret-wire.md#settings-management), released in 3.49.0.

## Runtime command

`buildctl --env dev secrets get --id sec_…` (or `--env prod` for that
channel) writes the exact value bytes to stdout, with no added newline. Both
the installed launcher and repository management facade exec the bridge's
`secrets get` command. The installed launcher needs only a POSIX shell and its
parent-directory bridge (`../build-bridge`); it does not need Python, Cargo, Git
or a checkout. Missing or
stale capability context and an environment mismatch fail as `unauthorized`.
Errors are fixed bounded stderr messages and never include values or envelopes.
Production deployment restrictions in the management CLI remain unchanged.

The CLI reads no device keys or daemon state and does not select an agent from
CWD. It buffers a complete size-bounded response before writing stdout, uses an
absolute socket deadline, and writes no temporary credential file. Broken pipe,
spawn failure and process termination leave no credential file to clean up.
Retrieved bytes are deliberately printed; downstream tools/transcripts can
capture them. The installer, self-update, deployment and rollback install the
launcher in the selected bridge's `.build-runtime/` subdirectory. It never
writes a global `buildctl`. A foreign runtime destination is preserved and
skipped with a warning; its directory is not added to agent PATH. Rollback,
older-ref deployment and pinned installs tolerate older bridges that lack the
launcher subcommand.

## Stage a task secret

With wire 3.46.0 or later, a local producer can pipe a value
into either runtime launcher. Supply a canonical draft UUID and a separate
canonical request UUID.

```sh
producer | buildctl --env dev secrets stage-task --stdin --target new_body \
  --draft-id "$draft_id" --request-id "$request_id" --name "Service credential"
buildctl --env dev secrets stage-status --request-id "$request_id"
```

Use `body` or `comment` with `--task-id` for an existing task. Optional
`--ttl-seconds` takes a positive integer. The CLI reads 1–16,384 UTF-8 bytes
without NUL from a pipe or redirected descriptor and keeps them in wipeable
memory. Stdin acquisition and the socket exchange each have a six-second
absolute client deadline. The client reads stdin on a blocking worker.
Status reads only the request UUID. The CLI writes no value
files and takes only stage metadata in its arguments. Producers control their
own output and should pipe bytes directly.

Supported Coding and Project launches receive `BRIDGE_SECRET_STAGE_SOCKET`
and `BRIDGE_SECRET_STAGE_TOKEN`. The socket is a separate mode-0600 sibling of
the release socket. The server checks the token's purpose and the current
agent, generation, project and session incarnation. Both commands require an
explicit `--env` matching `BRIDGE_SECRET_CHANNEL`. Shell descendants can stage
and check status as that agent, consuming its quota. Binding an ID uses the
separately authenticated MCP tracker tool. Release uses its own socket and
token. The stage token confers neither authority.

The tagged JSON header has a 2,048-byte cap and the server's pre-auth deadline
is 250 ms. After `ready`, the server allows one second for the exact declared
value and EOF on the client's write side. Stage and status share a separate
rate budget of 64 requests per second overall and 16 per capability per second.
They can use at most three of the four private connections and three of the
four vault jobs. Each canonical agent can have up to 100 live unbound
private stages across its generations. At most 800 retained agent-origin
blobs count against the device's 1,000-blob cap, preserving 200 slots for
device-user uploads. An unattached stage has the existing 24-hour lifetime.

Stdout is one validated JSON metadata line. A fresh stage returns `staged`
with exit 0. A replay with the same scoped request UUID and metadata returns
`already_staged` with exit 3 and the original metadata and ID, even when the
producer supplies different bytes. A matching duplicate can be answered before
the client sends the value. After a lost reply, `stage-status` looks up the
UUID under the current agent, generation and project. A successful lookup
returns `stage_status`, the same metadata and current `state`, with exit 0.
Use a new UUID for a different value. An unavailable or incompatible peer
fails with a fixed stderr diagnostic. Both launchers report every argument-parse
error as `invalid_arguments` on stderr and exit 2. Input validation retains
`secret_invalid` with exit 1. Legacy `get` continues to write exact value bytes
to stdout.


## Codex shell capability and on-disk exposure

Codex applies its configured shell environment policy before commands run.
Build extends the user's effective policy: inheritance and custom set values
remain, `BRIDGE_*` joins exclusions, and the six release names plus the two
stage names join any existing include allowlist when issued. Only the issued
secret launch values are restored. The MCP
token is not part of that restored set. PATH is prepended only in the harness
process environment when the private Build launcher is present; user shell
PATH policy remains authoritative. Capability bytes never
enter launch argv.

For the Codex TUI, a unique `build-secret-<uuid>.config.toml` profile in the
existing `CODEX_HOME` carries this narrow shell configuration. This is an
explicit on-disk exposure of the session capability, not a retrieved value.
Optional secret setup never blocks an ordinary Codex launch. A symlinked home
or ancestor, unavailable/legacy/unsupported config probe, timeout, registry or
profile failure logs one fixed reason without values. Build strips all dedicated
secret variables, the overlay and its injected runtime PATH, preserving the
user's ordinary launch and MCP settings. Existing user directories use normal
filesystem resolution; Build does not walk or change their ancestors. A missing
final home leaf may be created with 0700. No-follow/private permissions apply to
Build-created registry storage and profile entries.

The profile is created with exclusive 0600 permissions and selected by plain
name in argv. Build first creates an empty pending entry, writes a durable
private registry record, then writes capability bytes and publishes without
replacing an existing entry. Records contain configured home, exact final and
pending names, file/parent device and inode IDs and owner UID; never a capability
or retrieved value. The registry lives at `<harness-state>/secret-profiles`,
with at most 4,096 records of at most 16 KiB each. Serialized admission prunes
stale entries at the limit; live locks are retained. Concurrent admissions wait
behind an in-process mutex, then retry the close-on-exec file lock for up to
one second; admission release explicitly unlocks before close, including across
sibling forks. Registry exhaustion or a lock held beyond the deadline degrades
secret setup rather than agent startup.

Session end removes exact matching entries through the held directory handle
and retires the record. Its metadata lease is explicitly unlocked, so an
inherited close-on-exec duplicate cannot outlive the guard logically. A profile
or metadata descriptor can also survive briefly between a concurrent fork and
exec. Startup cleanup therefore retries whenever either lock keeps a record,
for at most one second while holding serialized admission. A metadata lock is
indistinguishable from another live bridge sharing the registry, so that case
deliberately pays the full bounded wait; a lock still held at the deadline keeps
the profile and record. Full-capacity admission uses the same bounded resweeps,
so a genuinely live full registry refuses after about one second. Cleanup's own
metadata leases unlock explicitly across every return.

Startup enumerates only the Build-private registry, opens each recorded
configured home normally (following the user's own links), checks parent dev/ino,
and uses no-follow fstatat plus exact file dev/ino before unlinkat. A missing,
replaced or moved target drops only the record. No user Codex home is enumerated
or pattern-deleted; unregistered files remain untouched.
The identity check occurs immediately before unlinkat, relative to the held
parent fd. There is a remaining check-to-unlink window: Linux provides no atomic
unlink conditioned on an inode. A same-user process replacing that exact name
inside this window may have its replacement removed. This is accepted within
the same-user trust boundary: “Securing the machine is up to the user.” Build
never follows an entry symlink, and a replacement observed before the check is
left alone. Live profiles retain advisory locks. User config, auth and history
stay in place.
Registered crash leftovers are removed on a later sweep if identities still
match. Retired session capabilities remain dead even if a user moved the file
or permissions prevent deletion.

The Codex app server receives the same narrow configuration over private stdio
at thread start and resume. It does not use a profile file. Offline qualification on Codex 0.166.0 completed real shell-tool turns against
a loopback fake Responses provider, then restarted and resumed with a rotated
capability. Rollout/session and default-log scans found no copies of either
capability. A profile-selected Codex exec turn likewise found the capability
only in the expected TUI profile, and zero copies after removing that file.
Shell commands verified that MCP auth, unrelated Bridge variables and an AWS
credential were absent. The task's ready report retains the reproducible
check drivers and scan evidence. Custom provider logging,
OS-user access and an agent deliberately printing or saving its own capability
are outside this storage boundary.
