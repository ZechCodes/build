# Durable write security checklist

**Status:** 100/100 (10/10 foundation controls verified).
**Scope:** #739, Step 6a foundation, wire 3.24.0 and Store schema 18.
**Reviewed:** 2026-10-21. Zech’s compatibility decision removes legacy opt-in
and rollback-build qualification, not process-crash integrity.

The score and table below record the historical 6a review. The current
`ACK_CONFIRM_METHODS` enables `environment.create`, `environment.create_project`
and journaled `workspace.create`. The 6b checks below cover those adapters.

| # | Control | Score | Verification |
|---|---|---:|---|
| 1 | Status and subscribe take their principal from the authenticated bridge account, never a client/session hint or operation ID | 10/10 | `MutationService::read`, server-owned `DEVICE_USER`; `status_is_principal_scoped_and_current_authority_is_required`; authenticated carrier intake precedes the independent SQL lane |
| 2 | Possession of an operation ID grants no access. Reads and replay require matching principal and currently published original owner scope; unsupported or stale generations are denied | 10/10 | Principal-qualified journal queries; `MutationAuthority::permits`; cross-principal and removed-owner service tests; replay rechecks authority before delivery |
| 3 | No caller can enable a semantic write, select execution policy, persist arbitrary data or override authority through request metadata | 10/10 | Empty `ACK_CONFIRM_METHODS`; `WriteMetadata` rejects unknown fields; `write_metadata_is_refused_before_every_intake_fast_path`; metadata is refused with non-retryable `unavailable` in 3.24.0 |
| 4 | Operation/dependency sets and wire results are bounded before use | 10/10 | Canonical UUID validation, at most 8 dependencies and 128 status/subscribe IDs; `status_and_subscription_sets_are_bounded_and_cursors_are_decimal`; status/subscribe pages fit 512 KiB and continuation binds principal, journal and ordered ID set |
| 5 | Admission and terminal storage have byte/count limits, including non-ASCII UTF-8; a large outcome cannot leave committed effects unconfirmable | 10/10 | 64 KiB admission payload, 256 KiB complete terminal envelope; 128 active commands/8 MiB per principal and 4096/128 MiB store-wide; UTF-8 quota regression; precommit confirmation-envelope budget and malformed-terminal rollback tests |
| 6 | Durable identity and reservations cannot be reassigned by conflicting retries or another principal | 10/10 | `identity_is_durable_scoped_and_payload_conflicts`; normalized intent/hash tombstones; reservation inference/override and failed/published creator tests; one connection shared by legacy Store and StoreWriter |
| 7 | Process death preserves accepted identity and committed effects, without blindly replaying external work | 10/10 | `abrupt_worker_death_preserves_each_recovery_boundary_without_duplicate_effects` covers eight worker-exit stages; SQL-only work can resume, external claimed work becomes unknown, committed work waits for publication; forward migration and reconciliation tests |
| 8 | Subscribe closes the snapshot/registration gap, replaces the complete previous set and cannot emit from a stale opening, carrier or replaced set | 10/10 | Atomic cursor/state snapshot; snapshot-gap, released-carrier, reordered-completion and replaced-subscription regressions; `push_scoped` and identity gate; replay bypasses ChangeBus |
| 9 | The server stamps every authenticated reply, receipt and push with its own process epoch; producer/client values cannot select the fence | 10/10 | `carrier::epoch_tests`; stable-process/distinct-boot test; sender overwrites supplied epoch before authenticated sealing; persisted journal incarnation greeting and planned restart event tests. Epoch is a fence, not an authorization credential |
| 10 | Recovery reads avoid the app/writer guard, and retained history cannot cause an unbounded claim or idle outbox scan | 10/10 | 100 ms held-app/writer recovery-read test; active-owner index; 10,000-row principal/cursor outbox regression under 200 SQLite VM steps; one replay worker, bounded record batches, subscription replacement and closed-carrier cleanup; unchanged complexity ratchet |

**Total: 100/100.** Each control is worth 10 points. The named journal,
service and epoch tests passed in the clean 2026-10-21 Cargo run; the
complete run later failed in the unrelated project-worker deletion fixture.
Full readiness gates and their exit codes are recorded on #739.

## At-rest boundary

The bridge keeps complete terminal replies for at least 30 days. Both the
wall timestamp and the first observed outbox cursor for that revision must
be older than the window. Six-hour groups use their newest observation.
Housekeeping persists monotonic elapsed seconds across restarts. Downtime
does not count, and pre-upgrade full records start with a fresh window.
A new reconciliation revision starts its own window. Clock corrections can
delay cleanup.

The first pass and subsequent six-hour passes run without the app guard.
One page visits at most 64 outbox entries and stops after reaching 1 MiB of
decoded input. Each page commits changes and cursor together. Another page
runs after 250 ms while work remains. Only successes and proven unapplied
failures without cleanup residue expire. Partial, unknown, reconciling,
accepted, executing and committed records retain recovery evidence.

Expiry removes the normalized intent, request and acceptance bodies, result,
publication data, step and staging evidence and all error text, including
copies in creation checkpoints. Already-expired legacy tombstones are
eligible for immediate scrubbing. The principal, operation ID, method, hash,
original scope and owners, reservations, dependency and continuation links,
checked-discard identifiers, revision, state, effect and outbox survive.
Retries and status expose `result_expired`. Conflicting intent remains
refused. These methods have no separate staged attachment store. This is
logical cleanup of journal data only. No project files, source trees, other
operation records or backups are removed. SQLite pages are not securely wiped.

Tests use temporary stores and Cargo-built disposable workers. They do not
use an installed bridge, live daemon or the user's state directories.

## Required before any method is enabled (6b)

- [x] Automatic terminal compaction. The `store::mutations` retention tests
      cover the retry boundary, wall jumps, a fresh reconciliation revision,
      retained residue and unresolved evidence, old tombstones, indexed paging
      and a process exit mid-page on a 1,025-row store.
      `durable_retention_housekeeping_preserves_replay_until_expiry` exercises
      the daemon worker with the app locked and retries after reopening.
- [x] Creation tombstones retain no error body. New diagnostics in the
      journal, including partial, unresolved and cleanup checkpoints, keep
      at most 1,024 UTF-8 bytes of one diagnostic line. Git and SSH failure
      reasons take precedence over clone progress. URLs are removed in place.
      Recognized credentials and structured payloads cut off the remaining
      text. Recovery classification is stored separately. The settlement,
      unwind, shared failure and reconciliation tests cover these paths,
      including restart and a marker past the limit. The Git stderr fixtures
      cover missing repositories, sign-in, host lookup and SSH key failures.
      The loopback clone failure test compares step detail and final text.
- [x] Publish active `MutationRecovery` fences before readiness. The handler
      restores creation claims before starting the worker. The
      `admission_recovery` tests cover missing and unreadable prepared
      directories, conflicting clone reservations and unsupported committed
      creation across two restarts. A blocked record stays out of provisioning.
      Existing projects remain available. Indeterminate destinations block
      all new creations. External reconciliation stays asynchronous.
      Moving the original ready workspace back and restarting restores the
      original result without provisioning. A replacement containing the
      expected directories but lacking the manifest stays blocked even on
      first boot. Source-only or partial evidence cannot prove a ready
      workspace and does not lift a saved refusal.

## Creation intent and legacy records

Intent uses the normalized v1 creation parameters. These cover environment
and project IDs, names, source definitions, parent directory, isolation,
nested project, workspace and agent choices and a continuation UUID where
applicable. Fresh clone sources reject URL userinfo except SSH usernames,
URL queries and fragments, and recognized token prefixes. The
`durable_retention_rejects_credential_bearing_clone_sources` test covers
admission. This does not identify arbitrary secrets typed into free text.
Failure details can include the creation step and source scope and the
affected resource projections.

Existing replies stay unchanged for replay. Old checkpoints are sanitized
when rewritten by the creation adapter. Legacy partial or unresolved records
that are never rewritten can still contain old diagnostics indefinitely.
