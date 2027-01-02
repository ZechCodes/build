# Inbox spaces security checklist

**Implementation review for #1049 · 100/100**

Ten controls worth ten points each. This covers storage, project placement
and OS notification selection. Screen filtering belongs to #1050. Review
evidence is in the named tests below. A production deployment, recovery
drill and a live hosted tunnel are outside this local review.

## Who can see or change what

- **Build settings service.** The authenticated account, revision, request
  times and ciphertext lengths are visible. Names, icons, space IDs and
  deleted IDs are encrypted. The document contains no project list.
  Assignments stay on each bridge. The service can deny access, discard
  writes, fork history or replay old data. We trust the pairing issuer to
  identify accounts and the code delivery path to serve the real client.
  A hostile issuer or replacement client could obtain the key.
- **Bridge.** A bridge knows its local project assignments. With the account
  key and a copy of the ciphertext it could read or forge settings. The key
  alone supplies no web session. A hostile bridge can misreport placements,
  supply bogus keys, or lie about the scope of a push it creates. Removing a
  bridge does not revoke copies it already held.
- **Transport.** The app uses the established authenticated WebRTC or HTTPS
  route. Direct WebRTC protects the app data from the relay. A hosted
  tunnel terminates TLS at Cloudflare. That edge can read or modify the key,
  project data and bridge replies in transit. The route does not provide
  end-to-end confidentiality. A personal TLS terminator has the same trust.
- **Another account.** No owner selector grants access to a row or key.
  Re-pairing changes the private slot. A user with local filesystem or
  same-origin script access is inside the trust boundary. A shared OS or
  browser profile can expose cached plaintext. Spaces filter a display,
  leaving all existing project permissions in force.

## Controls and evidence

| # | Control | Evidence | Score |
| --- | --- | --- | --- |
| 1 | Account isolation | `skriftapp/buildapp/spaces.py` uses the signed-in owner for every query. A mismatched document header is refused before body handling. `test_spaces.py` covers stale sessions, other users, sign-out and private no-store reads. | 10 |
| 2 | Bounded storage | Strict revision and base64 fields, a 1 MiB encoded limit, a request cap, account limits of 30 writes and 180 reads per minute, and generic errors. `test_invalid_and_ratelimited_writes` checks refusals and log output. The handler never logs a body. | 10 |
| 3 | Atomicity and rollout | Migration `492ab576ea01` creates one table with a user foreign key and cascade. No backfill or changes to existing rows. PostgreSQL contention tests require one creator and one winner per revision. The dev schema proof runs the chain separately. Old app writes still work. Leave the table in place on app rollback. A downgrade refuses populated data. | 10 |
| 4 | Authenticated settings | `spacesCrypto.js` uses Web Crypto AES-256-GCM, a fresh random 12-byte IV and the default 128-bit tag. Standard base64 carries IV followed by ciphertext and tag. UTF-8 JSON of the array `["build.spaces.v1", account, resultingRevision]` supplies additional authenticated data. `spaces.test.js` checks fresh IVs and account, revision and key substitution. | 10 |
| 5 | Key export authority | `app/spaces.rs` checks a live verified device-user context and the approved device. HTTP also matches the grant account and requires `bridge:write` even for GET. No RPC owner argument on export. Agent tools, task tokens, webhooks and internal calls have no such context. `read_lane`, `api::effects` and `api::v1::spaces` cover rejection and verified access. | 10 |
| 6 | Key persistence | The existing private vault directory and descriptor checks protect a 32-byte mode-0600 slot scoped to issuer, user and device. Exclusive publication returns the winning bytes. `secrets::vault::spaces_first_install_wins_and_repairing_never_exports_the_other_account_key` races installs and checks owner, device, permissions and separation from secret inventory. The app keeps keys in memory and excludes key calls from durable writes. | 10 |
| 7 | Creation and recovery | `spacesSync.test.js` exercises an unreachable server, failure after staging, retry, a second bridge, distinct candidates in both connection orders and an account switch. Only a confirmed absent record allows staging. A retry uses the resident key. Only successful decryption or a successful first CAS permits copying to empty bridges. Different resident keys survive. | 10 |
| 8 | Stale data | Save and delete compare the dialog revision and the server CAS. Validate document structure and disjoint live and deleted IDs before use. `spacesSync.test.js` covers ciphertext substitution and rollback. No assignment cleanup follows failed authentication. The last good cache stays readable. See replay limits below. | 10 |
| 9 | Placement and first paint | `project_snapshot_persistence`, `project_only`, `project_archive` and `push` cover creation, restart, failed configuration commit, conditional cleanup, archive retention and change events. `spacesStorage.test.js` checks two real Chromium windows across reloads. Unknown IDs stay distinct from Default. Deletion keeps encrypted tombstones for offline devices and compares each previous ID before moving. | 10 |
| 10 | Notification disclosure | The fixed-size sealed plaintext carries account and space IDs under v2. An older worker falls back to generic wording. `notify::seal`, `web_push` and `pushSealed.test.js` cover both versions, frozen phones, live windows, account mismatch, disagreement and the last choice when all windows close. Only known Default-only state with no unresolved placements or pending moves admits unscoped legacy wording. | 10 |

## Limits and recovery

**Replay.** A warmed cache rejects revisions below the highest it has seen.
Relabelling an old ciphertext with a new revision fails authentication.
With no trusted history a browser cannot distinguish a genuinely older
account state from a valid replay, including a former name, a deleted space
or a missing tombstone. The same limitation applies to two authentic forks
of one revision. The ordinary server enforces a single history through CAS.
An old document cannot change a project's stored ID merely by omitting it.

**Database recovery.** Restoring an older server database locks browsers
that have already authenticated a higher revision. Pause edits and recover
the latest consistent settings row from a backup or point-in-time recovery,
including its original revision and ciphertext. Confirm a previously warmed
browser unlocks with the winning bridge before resuming edits. Changing the
counter alone breaks authentication. If the latest record cannot be recovered,
preserve the warmed cache and investigate before accepting any data loss.
Clearing site data removes the browser's rollback protection.

**Bridge rollback.** A bridge older than API 3.96 ignores `space_id` and
can drop it when rewriting project settings. Those projects reappear in
Default on re-upgrade. Back up the current project configuration before
downgrade, avoid settings writes while downgraded, and verify or restore
assignments on a private screen before sharing again.

**Conflicting keys.** Two disconnected sets of empty bridges can stage
different candidates before the first successful save. Only one document
wins. A window reaching only a losing bridge shows cached settings if
available, leaves unknown spaces behind locked icons and disables edits.
Connect the winning device to that app to recover. A conflicting key is
never automatically replaced. Losing all copies of the winning key loses
recovery of names and icons. Projects and their work remain.

**Local cache.** Missing keys alone cannot invalidate a previously
authenticated matching revision. Edits still need a key. Account reset and
leaving for the sign-out confirmation clear the local space records, current
window selection and worker mirror. Cancelling sign-out can therefore
require resyncing names. A browser profile is a trusted local device.

**Visibility.** A notification describes the assignment at the time the
bridge sealed it. Live windows are sampled at delivery with a 700 ms
timeout. With no windows the worker uses the last known browser choice.
A silent visible window suppresses wording. A hidden window that cannot
answer uses the stored choice, while a live hidden window gets its own vote.
Background shutdown can interrupt the IndexedDB mirror. Already displayed
notifications cannot be recalled. Old clients do not implement the screen
filter, so use an updated app when sharing a screen.
