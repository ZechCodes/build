# Device secret vault foundation

This contract covers internal storage. Upload authentication, process
authority, audit and message admission are separate layers. The raw storage
read method requires those checks, and values are never ordinary file
attachments. The updater's format probe reports support without opening
device state.

The vault is `<BridgeConfig.state_root>/secrets/`, outside project/worktree
storage. Environment configuration and new project/source admission reject
tree roots inside or containing the vault, resolving symlinks and missing
leaves. A conflicting persisted project/workspace layout disables only secret
access at startup; the bridge keeps running and retains the independent fence
against new overlapping sources. Workspace creation, directory addition and
saved retries capture that fence and recheck it immediately before filesystem
materialization, including when the secret service is disabled.
Production overrides that use the entire `~/.build` directory as a task,
project or worktree root must instead use a disjoint subdirectory. Persisted
updater jobs are checked before rollback backup/install/recovery too.
The directory is private (0700); key and encrypted files are private
regular files (0600), accessed relative to a pinned directory descriptor with
no-follow checks. The dedicated random 256-bit `vault.key` is independent of
identity, transport and MCP keys. The metadata stores the active key identifier,
so a changed 32-byte key fails closed as well as a short/corrupt key. Only
confirmed `NotFound` for the key or its directory permits `key_lost` retirement
and fresh-key creation, after all old grants are durably retired. Old contexts
remain unavailable after that missing-key recovery.

New-key initialization records its intended key identifier in SQLite with a
FULL commit before publishing `vault.key`. Registration then atomically promotes
that pending identifier to active. A crash or failure after publication leaves
enough durable intent for startup to recognize that exact key, retry file and
directory fsync, and finish registration. A pending identifier without a key
allows a fresh attempt after the retirement barrier. No key bytes are stored in
SQLite. A pre-existing key without matching active or pending identity remains
foreign and is never adopted; corrupt present keys still fail closed unchanged.

Every other fault preserves the key, blobs and grants exactly: corrupt or
substituted keys, unsafe modes/ownership, extra hard links, EIO and unknown or
malformed expected identifiers disable only secret access. Repairing the
original key/permissions and restarting can restore those existing grants.
Present keys are never unlinked or replaced by recovery. The startup diagnostic
is a tested fixed count-only format with no names or IDs. A startup sweep failure
also closes only secret access; it cannot abort the daemon.

Each `sec_<canonical UUID>` file has a versioned header, vault key identifier,
fresh random nonce, AES-256-GCM ciphertext and tag. Legacy files retain their
original domain-separated encoding of device, public ID, creator, name, TTL,
grant and stage. An edited grant selects its committed physical ID. Its format
authenticates both IDs, the material version, effective recipient and deadline,
and immutable creator and activation context. The bridge reserves the physical
ID in a FULL transaction, then writes ciphertext exclusively at that name
through the pinned private directory. It syncs the file and directory before
publishing the selection in SQLite. Values/keys have no ordinary Debug
or serialization implementation; metadata Debug redacts names and arbitrary
context fields. Narrowly scoped buffers are zeroized where
supported. This does not promise secure memory against an administrator.

Metadata alone lives in dedicated SQLite tables, using the existing writer.
A create accepts at most 16 KiB with no NUL, at most 100 staged values per
creator/device. The 1,000-file device limit includes reserved candidates and
superseded files, and the 800-file agent limit counts private agent stages
until physical cleanup. Discovered legacy orphans without allocation metadata
count conservatively as agent allocations until cleanup. A device-user edit
uses the shared device headroom.
Four vault jobs can be admitted concurrently, with at most three private agent
stage jobs. A failed metadata commit leaves the charged candidate inaccessible
until cleanup. Upload UUID and
ciphertext digest are reconciliation metadata, never a hash of plaintext.

A stage lasts at most 24 hours. Attaching starts the optional TTL at durable
message acceptance. A null expiry means no expiry; reads remain repeatable.
Every read checks its tombstone, device, absolute expiry (`now >= expires_at`)
and the process monotonic deadline. A persistent wall-clock high-water mark
survives restart; clock rollback denies TTL-bearing reads until wall time
catches up, and detected monotonic expiry is durably retired before denial, so restart or
clock recovery cannot reopen it. Expired grants use reason `expired`; explicit
revocation uses `revoked`, and existing tombstones are preserved. No-expiry
attached values remain usable during rollback. Restoring the entire disk and
clock against an administrator is out of scope.

The periodic sweep advances the stored wall clock even on an empty vault
because a later secret admission checks that floor. An unchanged or backward
clock adds no clock write on an idle sweep. The sweep appends an advancing
sample on the ordinary SQLite writer, then confirms durability with a PASSIVE
WAL checkpoint on a separate connection. SQLite can still sync the WAL header
when an ordinary append starts a new WAL cycle. Before pruning or unlinking,
the sweep confirms durability for any existing tombstones in its cleanup snapshot. If the
checkpoint cannot confirm the commit, the sweep retries every 100 ms for one
second before logging and attempting a FULL commit. The limit bounds retry
delay. The disk's sync can take longer. Release, expiry and revocation still
commit their own records durably before success.

Keeping an expiry preserves its process monotonic deadline through an edit,
including a move that gives the successor a new public ID. Changing an expiry
uses the earlier deadline derived from the current clock observation and the
source's existing clock calibration. Rollback prevents setting, clearing, or
changing an expiry.

`prepare_secret_version(source_id, expected_revision, …)` captures the source
and checks its expiry before writing the candidate. Publication rechecks the
same source and expiry inside the FULL SQLite transaction and durably retires
an expired source. Before committing a new selection, the transaction checks
update admission and advances the durable vault format floor. Release audits
and returns a value only when the transaction still sees the exact selection
and revision that were decrypted and authenticated. Both release and sweep can retire an expired grant even if
the selected file fails authentication. Sweep then releases the allocation
once the file's absence is durable.

Agent grants bind an agent, canonical conversation and generation. Reset or
removal retires them. Project grants bind canonical project identity, survive
originating conversation reset/removal, and retire on project deletion. A
changed device identity cannot reopen old grants. The authorization slice must
also validate current committed agent membership on every release.
Each newly retired grant records one lifecycle `revoked` audit fact atomically
and publishes a metadata-only invalidation after commit. Lifecycle facts remain
with the retained tombstone and are deleted atomically if that secret record is
ever pruned.

A scope move commits the old ID's tombstone and a new ID's selection in the
same transaction. A later retirement selects the current grant by its
effective scope. The historical origin remains metadata for the authorized
inventory and audit views. See the [settings management wire](secret-wire.md#settings-management), released in 3.49.0.

Revoke commits a durable tombstone before attempting unlink. Startup and
periodic cleanup run without the app lock and remove orphaned, revoked,
expired and staged-expired blobs; failed unlinks retain denial and are retried.
Sweep preserves the committed selection and reservations pinned by in-flight
writers. It retries obsolete, abandoned and retired blobs, including after a
restart. The allocation is released after unlink or confirmed absence and
directory fsync. Only unlinking the selected file of a retired grant clears
its presence flag. Metadata retirement transactions perform no filesystem
work.

The same-main-store transaction hook `store::secrets::attach_in` is required
for future message admission. The convenience storage attach method is for
internal composition/tests; calling it and posting a message in two independent
commits is not a valid secret-bearing send.

Build's database backup/export copies metadata only. The key, format-floor file,
and every physical ciphertext version stay in the device vault. Restoring
metadata without the vault starts the daemon, retires old
records as `key_lost` and makes old IDs return the same unavailable error. A
new key can serve new secrets after that durable retirement; it never serves
the old grants. Corrupt present keys never trigger retirement or rotation;
their metadata and files remain intact. Unsafe filesystem entries, failed
retirement or failed startup maintenance keep only secret access unavailable.

Before an edit commits, the writer fsyncs `secrets/format-floor` and its
directory. The file carries the required vault format and a new edit
generation. The same FULL SQLite transaction records that generation and
requires schema 32 starting with the first edit. Earlier bridges refuse schema
32 before startup writes. At vault admission, the database and file generations
must match before opening the key, releasing values, or running vault recovery
and cleanup. A database-only rollback to schema 31 or below, or to an earlier edit
generation, leaves secrets unavailable even when the old ciphertext remains
on disk. If SQLite rejects the commit after the floor is synced, the live
writer verifies the previous database generation and selected format under
the writer lock, then restores the previous floor. A process interruption
that leaves an unverified mismatch requires forward repair. Confirmed key
loss still retires the grants, and recovery reinstates a known floor before
publishing a fresh key.
Format 1 describes storage using legacy blobs. The bridge supports format 2
for immutable physical versions. Once a selection requires format 2, that
requirement survives retirement. A bridge with format 1 support refuses
format 2 before opening the vault.
Startup logs a floor admission refusal with the bridge's supported format.

The production updater checks its staged and rollback binaries for vault
format support before stopping the service. It checks the task-store target
and rollback backup for vault overlap or embedded vault entries, and verifies
the database generation before copying or restoring the task tree. Rollback
checks the retained database when a backup exists, or the live database when
it will be reused. The helper rechecks after stopping the service and before
moving any state. Vault edits
stay unavailable while an update is active, including probation. A refused
rollback keeps its recovery inputs for forward repair.

State migration excludes source vaults and refuses
any existing target vault even with `--force`, so it cannot copy a key into
staging or a rollback backup. Rollback refuses a vault in both the current
target and the retained backup before walking either tree. It checks again at
restore admission before changing remotes or renaming state, so a vault created
after preflight cannot be retained in a `.retired-*` artifact or restored from
a backup. Restored metadata can refer to unavailable values. Full
administrator-controlled disk snapshots can rewind the database and vault
together and are outside Build's restore checks. Unlink is logical deletion, not promised
forensic erasure on SSDs; revoking a vault entry does not rotate an upstream
credential. Authorized raw retrieval in later slices intentionally exposes the
exact value to the trusted agent and may enter its transcript or tool output.
