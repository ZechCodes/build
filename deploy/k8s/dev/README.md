# Hosted dev stack

This resource set is isolated in `build-dev`: `https://dev.getbuild.ing/app/`,
`wss://relay-dev.getbuild.ing` and namespace-local secrets. Dev shares the
existing PostgreSQL server at `build-postgres.8ly.svc.cluster.local:5432`, using
database `build`, dedicated login role `build_dev` and schema `build_dev`.
There is no dev Postgres Service, StatefulSet, PVC or connection pool. Dev's
credentials, schema, accounts and public origins are separate from production.

`namespace.yaml` is **operator bootstrap only** and is intentionally absent
from `kustomization.yaml`. An authorized operator provisions the database role
and schema, namespace, namespace-scoped RBAC, the `development` GitHub
environment restricted to `dev` (no required reviewers), and these secrets
before the first deployment. Zech handles DNS; do not change it in this procedure.

- `build-app`: fresh `SECRET_KEY`, `INTERNAL_API_SECRET`, and `DATABASE_URL`
  pointing to `build-postgres.8ly.svc.cluster.local:5432/build` with the
  dedicated dev password
  (`postgresql+asyncpg://build_dev:<encoded-password>@build-postgres.8ly.svc.cluster.local:5432/build`).
  Do not use the production `build` role or add URL query options.
  `SECRET_KEY` also wraps the webhook fingerprint key the app keeps in its
  database: change it only as [Rotating SECRET_KEY](#rotating-secret_key)
  describes.
  Include dev `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_ADDRESS` (required by
  the production-derived config), optional `WAITLIST_NOTIFY_ADDRESS`, and a
  separate `VAPID_PRIVATE_KEY`, `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`. Use a dedicated dev
  FastMail account/app password (smtp.fastmail.com:587 with STARTTLS). Optional `CF_TURN_KEY_ID`/`CF_TURN_KEY_API_TOKEN` enable TURN;
  without them the API returns STUN-only configuration. See [TURN usage](#turn-usage) for optional metering credentials.
- `build-relay`: `RELAY_INTERNAL_SECRET`, matching only the dev app's
  `INTERNAL_API_SECRET`.
- `ghcr-pull`: namespace-local read credentials for the two dev image repos.
- TLS secrets `dev-getbuild-ing-tls` and `relay-dev-getbuild-ing-tls`, issued for
  their respective hosts by the configured cluster issuer.
- `build-hosted-tunnel` Secret and ConfigMap for the dev provisioner, supplied
  by the operator as described below.

The webhook fingerprint key needs no secret and no operator step: the app
makes it on first use. See [Webhook fingerprint key](#webhook-fingerprint-key).

The protected `development` environment supplies `DEV_KUBECONFIG` as raw
kubeconfig text. Its principal must be restricted to `build-dev` and only the
Deployment, Service, Ingress, Job and pod/log/rollout read operations
needed by this workflow. It has no direct Secret API access, Namespace/RBAC
permissions, pod-exec permission or production namespace permissions. However,
Job/Deployment create plus pods/log is equivalent to reading the dev secrets:
a workload can mount them and print them. This is accepted because only
dev-scoped credentials live in `build-dev` and the `development` environment is
restricted to workflow refs on `dev`, with no required reviewers. The
operator-only `ci-rbac.yaml` defines this ServiceAccount, Role and RoleBinding; it is excluded from the CI
render. Create its token separately, store the kubeconfig only in the protected
environment, and verify permissions with that actual credential, including
denial of pod exec and access to `8ly`. CI never bootstraps these permissions or
secrets. Repository package permissions must allow publishing `build-app-dev`
and `build-relay-dev`. Build jobs receive no kube credential.

CI's Ingress create/update/patch verbs could claim any Traefik host, including a
production host. The reviewed renderer rejects unexpected hosts, but it is
checked out from `dev`, so dev writers can change it. Treat dev push access as authority over the
dev workloads and credentials; namespace-scoped RBAC does not restrict Ingress
hostnames. This flow does not expand the existing dev credential's permissions.

For the local dev bridge, authorized agents use only
[`buildctl`](../../../tools/buildctl/README.md) (`scripts/buildctl --env dev …`). See
[Working against dev](../../../AGENTS.md#working-against-dev) for deploy, pairing,
verification, status/logs, rollback and pruning. Validate changes on this dev
stack before production; production bridge authorization is unchanged.

## Webhook fingerprint key

The app uses this key to recognise sender retries for 30 days. It makes the
key itself. There is nothing to provision, back up separately or restore by
hand.

- **First use.** The first webhook work that needs the key (a call, a hook
  change or a device's delivery socket) generates 32 random bytes and commits
  them, wrapped, to the app's
  database (`hosted_webhook_key_wraps`) together with a marker row
  (`hosted_webhook_key_marker`). Replicas that start together end with the
  one committed key. The app generates a key only when the key tables are
  empty, the queue (`hosted_webhook_deliveries`) holds no call, the process
  has opened no key and no key file is mounted. Empty key tables over a queue
  that still holds calls are a lost key, not first use.
- **Wrapped under `SECRET_KEY`.** The stored key opens only with the app
  secret it was wrapped under, on this build channel.
- **Backup and restore.** The key is in the database backup. A restored
  database brings the same key back, as long as the app runs with the
  `SECRET_KEY` that database was written with. What was written after the
  backup is lost with any restore: retries of calls accepted after it can be
  delivered a second time.
- **The `build-webhook-fingerprint` Secret is no longer needed.** The app
  still has the optional, read-only mount at `WEBHOOK_FINGERPRINT_KEY_FILE`.
  If the Secret exists and holds a valid key when the app starts or first
  needs a key, and no key is stored yet, that key is imported unchanged, so
  calls already received still deduplicate. Do not create or change that
  Secret.

  The mounted file may be the only copy of the key that calls already
  received were fingerprinted under. Remove the Secret and the mount, in a
  later change, only when every replica has logged
  `webhook fingerprint key ready; … the mounted key file agrees`. That line
  means the key in the database is the mounted key, so the file is no longer
  needed. Never remove the mount to clear an error. `differ; neither is
  chosen` means the file and the database hold different keys: keep the
  original file until it is decided which key to keep (see below).

Work that needs the webhook queue stops, and nothing else does, when the app
cannot use its key. Intake answers 503 `intake_unavailable`. The device
routes that read or write the queue (listing hooks, registering a hook and
call history) answer 503 `webhooks_unavailable`. A new delivery socket
closes with 1013. Rotating or deleting a hook's credential and the
recipient-key routes do not use the queue and keep working. The app
never makes a second key in these cases. Its error log names the cause:

| Log line contains | Cause | Fix |
| --- | --- | --- |
| `its wrapped key is missing` | The marker row exists, the wrap row does not. | Restore `hosted_webhook_key_wraps` from a backup. |
| `without its initialised marker` | A wrap exists, the marker row does not. | Restore `hosted_webhook_key_marker` from a backup. |
| `already holds calls` | Both key tables are empty, but the queue holds calls fingerprinted under a key. | Restore both tables from a backup. If the original key file still exists, mounting it also works. A replica that has opened no key imports any valid mounted file as it is and cannot check that it is the original, so mount only the original. |
| `whose rows are gone` | Both key tables were emptied under a running replica that had opened the key. A replica that refused a differing mount has opened the stored key too. | Restore both tables from a backup, or mount the key that replica opened. The replica makes no other key and imports no other file. |
| `not the key this replica read earlier` | The key rows were replaced by another key's while the replica ran. | Restore the rows the replica started with. A replica that restarts cannot make this comparison and accepts the stored key as it is, so do not restart to clear this unless the stored key is the one to keep. |
| `failed authentication` | The rows were altered, or belong to another build channel. | Restore both tables from a backup. |
| `the app secret does not match` | `SECRET_KEY` is not the secret the rows were wrapped under. | Restore that secret, or set it as `WEBHOOK_ROTATION_SECRET_KEY` (below). Either takes effect when the app restarts. |
| `this rotation cannot make one` | A rotation would displace a wrap newer than the one it began from: replicas are configured with different new secrets, or an earlier rotation was left half done. Nothing was written. | See [Rotating SECRET_KEY](#rotating-secret_key). |
| `is not a base64-encoded 32-byte key` | The optional mount holds an invalid file, or one larger than a key file. | Fix the file or remove the mount. |
| `differ; neither is chosen` | The mounted file and the database hold different keys. The line goes on to say what the rows record: that the stored key was imported from a file mounted here, that the queue holds no call, or whether the oldest held call's time is before, in the same millisecond as, or not before the time the stored key was made. None of this shows which key a call was fingerprinted under. | Keep the mounted file and the stored rows as they are. Decide which key to keep (below). |
| `hold different keys` | Two stored wraps open to different keys. | Restore `hosted_webhook_key_wraps` from a backup. |
| `its row is malformed` | A stored wrap is not a wrapped key. | Restore `hosted_webhook_key_wraps` from a backup. |
| `(SECRET_KEY) is not set` | The app has no app secret. | Set `SECRET_KEY`. |
| `unexpected <ErrorType> (its text is not logged)` | Something else failed while the queue was built, for example an unreachable database. | Look for the cause outside the key; the app logs only the error's type here. |

The app reads the rows and the mount on every call, so a restored row or a
corrected mount takes effect on the next request without a restart. The app
secrets are different: the app reads `SECRET_KEY` and
`WEBHOOK_ROTATION_SECRET_KEY` once, when it starts, so a corrected secret
takes effect only when the app restarts. A delivery
socket that is already connected keeps working until it reconnects. A
mounted file is checked by each replica that sees it, so a bad file stops
those replicas and not the others.

**When the mounted key and the stored key differ.** The app cannot tell
which key a held call was fingerprinted under. A fingerprint cannot be
checked against a key, and the times in the rows are readings of replica
clocks. So the app picks neither key, says what the rows record, and keeps
webhook work closed on every replica that sees the file. Nothing in the
refusal is advice to keep or drop either key. Keep the original file until
it is decided which key to keep:

1. Preserve both candidates. Leave the `build-webhook-fingerprint` Secret
   and the rows of `hosted_webhook_key_marker` and `hosted_webhook_key_wraps`
   as they are, and make sure a database backup holds those rows. Write down
   the marker's `key_id` and each wrap's `version`.
2. Decide from records the app does not hold: when the Secret was created
   and last changed, which database backups hold which key rows, and what
   was deployed when. If that does not settle it, stop here. Leave webhook
   work closed, and the rows and the file intact.
3. Stop every replica (scale the app to zero) and pause rollouts, so that
   nothing reads or writes the key. Check that `key_id` and the versions are
   still the ones written down in step 1. If not, something wrote in
   between: change nothing and begin again from step 1.
4. To keep the stored key, take the mount out of the manifest and start the
   app; keep the Secret itself until you are sure. To keep the mounted key,
   delete the rows in both key tables and start the app with the mount. The
   first replica imports the file (`adopted from the mounted file on first
   use`) and each replica logs `ready; … the mounted key file agrees`. The
   file has no stored wrap that could be checked beforehand, which is why
   step 2 comes first.

Retries of the calls received under the key that was not kept can be
delivered a second time. The app has to be stopped for the second choice in
any case: a running replica that has seen the two keys differ never imports
the file, and one that keeps running refuses rows that replace the key it
opened.

The keys come to differ when the Secret is changed after its key was
imported, when key rows are restored or changed apart from the calls beside
them, or by the cold-replica order under the limits below. A restart, a
rotation and more replicas that see the same file do not cause it.

Limits, stated plainly:

- The marker lives in the same database as the key. Missing key rows are
  told from first use only by what the app can see: a call the queue holds,
  or a key the running process has opened. A process that has just started
  over a database with no key rows and no calls (a fresh database, or a
  restore to a snapshot taken before first use) gets a new key. Retries of
  calls received under the old key, arriving inside their 30-day window, are
  then stored and delivered a second time, and devices paging through call
  history start again from the first page.
- A replica that starts with empty key tables, an empty queue and no key
  file it can see cannot know that another replica has the old file. If it
  is first, it generates a key, and the replica with the file stops with
  `differ; neither is chosen`. Which key to keep is then decided as above.
  With calls in the queue this cannot happen: the replica without the file
  waits.
- A restart cannot verify history. A process that has just started has no
  earlier key to compare with. It accepts any complete, consistent key rows
  that its app secret opens (every wrap a configured secret made must open,
  all to one key, and a mounted key must agree with it), and, when no rows
  are stored, a valid mounted key. It accepts them even when they belong to
  a different receipt history from the calls the queue holds: rows restored
  from another backup, for example, or rows replaced by someone who holds
  the app secret and can write to the database. Only a process that was
  already running refuses a different key. After such a change, retries of
  the held calls can be delivered a second time.
- Anything holding both `SECRET_KEY` and database access can recover the
  key: the app, the migration Job, and whoever can read `build-app` and reach
  the database. That holder can tell which stored calls to a hook are retries
  of one another and can check a guessed body against a stored MAC. Payloads
  stay sealed to the device.
- Rotating `SECRET_KEY` does not revoke that access. The fingerprint key
  itself never changes; the previous secret opens its wrap until the next
  rotation removes it; and a database backup from that secret's time,
  together with that secret, recovers the same key for as long as the backup
  is kept.
- The wrap is bound to the build channel, not to an installation. Two
  installations on one channel with one `SECRET_KEY` can open each other's
  key rows.
- Downgrading migration `c3a9f1e47b62` refuses while the key tables hold a
  row and the queue holds a call. Once the queue is empty the downgrade runs
  and drops the key; the next first use makes a new one.

### Rotating SECRET_KEY

The fingerprint key is wrapped under `SECRET_KEY`, so the app needs the
secret being replaced once, to wrap the same key again under the new secret.
That value goes in the optional `build-app` key
`WEBHOOK_ROTATION_SECRET_KEY`. Once a key exists, only `SECRET_KEY` is ever
given a wrap; the rotation secret only opens the key. Finish one rotation
before starting the next, give every replica the same two values, and set
`WEBHOOK_ROTATION_SECRET_KEY` to the secret being rotated away from and to
nothing else.

1. In `build-app`, set `WEBHOOK_ROTATION_SECRET_KEY` to the current
   `SECRET_KEY` value and `SECRET_KEY` to the new value. Roll the app out.
2. Wait until the rollout has finished and no replica is still running on
   the old secret alone. Then read the app log. While
   `WEBHOOK_ROTATION_SECRET_KEY` is set, every replica checks the stored key
   at startup and again every minute, with no webhook call needed. A check
   that finds no key, or that fails, logs that every time. A check that
   opens the key logs `ready` once and says nothing on later checks while
   the stored key rows and the mount stay as they are, so do not wait for
   `ready` to repeat. Go on only when the log shows one of these two
   results. Time passing is not one of them, and neither is a log with no
   result in it.

   **A key is stored.** Every replica has logged its own `ready` line naming
   the new wrap:

   `webhook fingerprint key ready; wrap versions present: M, N; SECRET_KEY opens wrap version N; WEBHOOK_ROTATION_SECRET_KEY opens wrap version M; no key file is mounted`

   (or `the mounted key file agrees` where the file is still mounted). A
   replica logs this line only after `SECRET_KEY` has opened its wrap and the
   mount has been compared, so it is the proof for that replica. Count one
   per replica now running, from that replica's own log since this rollout
   started it; a line from a replica that has stopped, or from before this
   rollout, does not count. The line appears at startup when a key is
   already stored. A
   replica that started before the key was made logs it at its next check,
   within a minute of the key being made, even when a replica still on the
   old secret made the key and took every call. The first replica to write
   the wrap also logs
   `webhook fingerprint key: added wrap version N, made under SECRET_KEY`;
   that line appears once, and not at all when the step is repeated after a
   rollback, so do not wait for it.

   **No key has been made yet.** No replica has logged `ready`, and a replica
   has logged this line twice since the last replica on the old secret
   stopped:

   `webhook fingerprint key: none stored at a rotation check; this rotation has no key to wrap yet`

   One line is not enough: the check behind the first line after the stop
   may have read the tables just before that replica's last write. The
   second check started after it. From then on only replicas with the new
   secret can make the key, and they give it a wrap under `SECRET_KEY`.

   A replica that logs `webhook fingerprint key unavailable at a rotation
   check` or `not checked at a rotation check` has confirmed neither by that
   line. Find the cause in the table above; the replica checks again every
   minute and logs the failure each time. Once it can check again, a
   replica that has not yet logged a result in this rollout logs one of the
   two. A replica that had already logged `ready` in this rollout logs it
   again only if the stored key rows or the mount changed in between. Its
   earlier `ready` line still counts, so do not wait for a second one.

   A key first made during the rollout is safe on both sides of it. A
   replica that has both secrets commits the key with a wrap under each
   (`wrap versions present: 1, 2`, `SECRET_KEY`'s the newer). A replica
   still on the old secret commits one wrap, and each replica with both
   adds or finds the second at its next check or its next webhook call,
   whichever comes first. Either way the old replicas, the new replicas and
   a rollback to the old secret alone open the same key. A key first made
   after step 3 has one wrap, under the new secret; going back to the old
   secret is then a rotation like any other.
3. Only then remove `WEBHOOK_ROTATION_SECRET_KEY` from `build-app` and roll
   out again. Each replica now logs
   `ready; wrap versions present: M, N; SECRET_KEY opens wrap version N; …`
   when a key is stored. The minute check stops with the setting: a replica
   with one app secret reads the key at startup and on webhook calls only.

If step 3 is taken before step 2 showed one of its results, a key made by a
replica on the old secret may have no wrap under the new one. Webhook work
then answers 503 and the log says `the app secret does not match the stored
webhook fingerprint key`. The key is intact. Set
`WEBHOOK_ROTATION_SECRET_KEY` to the previous secret again, roll out, and
wait for step 2's `ready` lines.

The wrap the rotation began from stays in the database beside the new one,
so step 1 can be rolled back by restoring the old `SECRET_KEY`. That holds
for a key first made during the rollout too. The new
secret's wrap stays as well, so the next attempt must use that same new secret,
or rotate on from it (see `this rotation cannot make one` below). **After a
rollback, keep the abandoned new secret in the secret store until a later
rotation has completed.** It is the only thing that opens the wrap it left
behind. After a completed rotation the app keeps two wraps. The next rotation removes the older one
(`removed wrap version M`), and from then on the secret before last opens
nothing in the live database.

Keep the old secret in the secret store for as long as database backups
from before the rotation are kept. Restoring such a backup needs the old
secret as `WEBHOOK_ROTATION_SECRET_KEY` (the app then writes the new wrap
again) or as `SECRET_KEY`. For the same reason an old secret is still
sensitive while such a backup exists: together they recover the fingerprint
key that is still in use.

If `SECRET_KEY` is changed without step 1, webhook work answers 503 and the
log says `the app secret does not match the stored webhook fingerprint key`.
No key is created or lost. Set `WEBHOOK_ROTATION_SECRET_KEY` to the previous
secret and roll out; intake resumes.

If the log says `this rotation cannot make one`, the database holds a wrap
newer than the one `WEBHOOK_ROTATION_SECRET_KEY` opens. The app refuses to
remove it and writes nothing; replicas whose `SECRET_KEY` has a wrap keep
working. Either set `SECRET_KEY` back, or rotate on from the newest secret:
set that one as `WEBHOOK_ROTATION_SECRET_KEY`. The usual cause is two
rollouts with different new secrets running at once. A rotation that was
started and abandoned leaves the same state.

**Last resort: the abandoned secret is lost for good.** Its wrap row is then
the only thing in the way, and the app never deletes it. This is the one
place a row is deleted by hand, and only this row. Do the steps in order.

1. Read the refusal and write down its two numbers. It ends
   `WEBHOOK_ROTATION_SECRET_KEY opens wrap version M, but wrap version N is
   newer`. The row to delete is the one row of `hosted_webhook_key_wraps`
   whose `version` is that N. It is the highest `version` in the table. The
   row with version M and the row in `hosted_webhook_key_marker` stay:
   deleting either loses the key.
2. Verify that the version being kept opens, while the app is still
   running. A replica running with a secret you hold as `SECRET_KEY` has
   logged `ready; … SECRET_KEY opens wrap version M`. If no replica runs
   with that secret, set `SECRET_KEY` back to it, roll out and wait for that
   line. Do not go on without it: once version N is deleted, version M is
   the only stored copy of the key.
3. Stop every replica (scale the app to zero) and pause rollouts, so that
   nothing reads or rewraps the key while the row goes.
4. Check the rows again. `hosted_webhook_key_wraps` holds exactly the two
   versions M and N from step 1, and `hosted_webhook_key_marker` holds its
   one row. If not, something wrote in between: change nothing, start the
   app as it was and begin again from step 1.
5. Delete that one row.
6. Start the app with `SECRET_KEY` set to the new secret and
   `WEBHOOK_ROTATION_SECRET_KEY` to the one that opens version M, and wait
   for each replica's `ready` line as in step 2 of the rotation.

This state is not reached by a rotation that completes, by rolling one
back, by a restart or by adding replicas. It needs a rolled-back rotation
whose new secret was then thrown away, followed by a rotation to a different
secret. A key first made while `WEBHOOK_ROTATION_SECRET_KEY` held some
secret other than the one being rotated away from leaves the same rows,
which is why step 1 of the rotation sets it to the current secret only.

The log lines carry wrap version numbers only. Neither secret, the key nor
any stored value is ever logged.

Production's manifest (`deploy/k8s/app.yaml`) does not yet pass
`WEBHOOK_ROTATION_SECRET_KEY` to the app. Add the same optional
`secretKeyRef` there before rotating production's `SECRET_KEY`.

## TURN usage

Use a dedicated dev TURN key so totals refer only to dev. Credential
minting uses the existing key ID and secret. Account tagging begins on
rollout even when the separate collection job is off.

1. In the Cloudflare account that owns the dev TURN key, open **Account API
   Tokens → Create Token → Custom token → Get started**. Name it for dev
   TURN analytics. Select only **Account → Account Analytics → Read** and
   scope it to that account. Review and create it. See
   [Cloudflare's token instructions](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)
   and [TURN analytics](https://developers.cloudflare.com/realtime/turn/analytics/).
2. Through the private operator secret workflow, add two keys to the existing
   **build-dev / build-app** Kubernetes Secret. Set `CF_TURN_ACCOUNT_ID` to the
   Cloudflare account ID and `CF_TURN_ANALYTICS_TOKEN` to the new token.
   Keep `CF_TURN_KEY_ID` and `CF_TURN_KEY_API_TOKEN` for minting. Keep all token
   values out of commands, logs, task comments and Git. No DNS, zone or
   write permissions are needed. [Per-host HTTP traffic](https://developers.cloudflare.com/analytics/graphql-api/tutorials/end-customer-analytics/)
   uses zone analytics and is excluded.
3. Apply the migrations before the new app as usual. The app reads the Secret
   and the optional `build-hosted-tunnel` ConfigMap capacity on pod startup.
   Roll the app after rotating or removing the token. A missing account,
   analytics token or key ID leaves polling off. A missing capacity returns
   null. The plan changes neither provisioning nor RTC eligibility.
4. From an authorized operator terminal with `DEV_CONTEXT` set, run
   `scripts/buildctl --env dev turn report`. For a past UTC month append
   `--month YYYY-MM`. Before using the estimates for a limit, compare
   `provider_bytes` with the same key and covered interval in Cloudflare.
   Compare attributed, untagged and unknown bytes to the provider figure.
   `reconciliation_delta_bytes` is the provider figure minus those three.
   Adaptive sampling can produce a difference in either direction.

The report lists account UUIDs with observed tag usage. Median and maximum
use accounts with positive egress. `max_reporting_delay_seconds` measures
time from bucket end to the poll that first saw or revised a nonzero
estimate in the last-hour refresh. It includes collection delays and
excludes older backfill. Check `last_poll_at`, `coverage_start` and
`covered_buckets` before interpreting a low figure. A complete UTC day
has 288 buckets. On key rotation the app retains earlier buckets but only
polls the configured key. Allow for outstanding credentials on the old key
when reconciling.

**Gap recovery.** Each worker refreshes the previous hour first and then
fills missing five-minute buckets, newest first, for the current UTC month.
On days 1–3 it also checks the previous month. Empty buckets count as
covered. Traffic before tagging began remains unattributed.

Each round reads the account's [GraphQL settings](https://developers.cloudflare.com/analytics/graphql-api/features/discovery/settings/)
for `callsTurnUsageAdaptiveGroups`. The worker respects `notOlderThan`
(retention in seconds), `maxDuration` (seconds per query) and `maxPageSize`
(rows). It makes at most 12 usage requests per round including retries,
each covering at most six hours and 10,000 rows per grouping. A full page
causes a shorter retry. If even one bucket fills a page, the job leaves it
uncommitted and logs a poll failure. Missing settings defer historical
recovery while the last-hour poll continues. Expired data cannot be
recovered. [Cloudflare's default quota](https://developers.cloudflare.com/analytics/graphql-api/limits/)
is 300 queries per five minutes, shared with other callers.

Disabling collection needs no schema rollback. Downgrading the TURN revision
deletes the estimates and private mappings. Downgrading the plan revision
removes the override fields but preserves the policy audit. Keep operator
policy writes paused across a version change.

## Hosted tunnel provisioner

Dev uses `bd-<32 lowercase hex digits>.builduser.net`. The shared
`*.builduser.net` edge certificate also covers prod's `b-…` hostnames. Use a
dev-only Cloudflare API token with account Tunnel Write and DNS Edit scoped
only to `builduser.net`.
The provisioner mounts the token and wrapping key. The issuer mounts only the
wrapping key and keeps serving the app if that optional file is absent.

Before the first provisioner rollout, use the verified dev kube context and
an operator credential to create the `build-hosted-tunnel` ConfigMap in
`build-dev`. Put the operator-approved settings in a local env file
(`KEY=value` lines) and pass its path to the command below.

| Key | Value |
| --- | --- |
| `HOSTED_TUNNEL_ZONE_ID` | Zone ID for `builduser.net`. |
| `HOSTED_TUNNEL_CAPACITY` | Dev namespace tunnel budget. |
| `HOSTED_TUNNEL_ACCOUNT_LIMIT` | Ceiling for all non-deleted tunnels in the account, including other environments and consumers. |

```bash
kubectl --context="$DEV_CONTEXT" --namespace=build-dev create configmap build-hosted-tunnel \
  --from-env-file="$HOSTED_TUNNEL_SETTINGS_FILE"
```

On a private terminal with session recording disabled, create the Secret. The
token is entered at a hidden prompt and the wrapping key is generated as 32
random bytes encoded with standard base64. Both go through private files
removed on shell exit. Keep the same wrapping key for this environment while
assignments encrypted with it exist.

```bash
(
  set +x
  set -eu
  umask 077
  : "${DEV_CONTEXT:?set the verified dev context}"
  credentials_dir="$(mktemp -d)"
  trap 'rm -rf -- "$credentials_dir"' EXIT
  trap 'trap "" HUP INT TERM; exit 1' HUP INT TERM
  python3 - "$credentials_dir" <<'PYTHON'
import base64
import getpass
from pathlib import Path
import re
import secrets
import sys
import warnings

warnings.simplefilter("error", getpass.GetPassWarning)
token = getpass.getpass("Dev Cloudflare API token: ")
if re.fullmatch(r"[!-~]{1,4096}", token) is None:
    raise SystemExit("Invalid API token")
directory = Path(sys.argv[1])
(directory / "api-token").write_text(token, encoding="ascii")
(directory / "wrapping-key").write_bytes(base64.b64encode(secrets.token_bytes(32)))
PYTHON
  kubectl --context="$DEV_CONTEXT" --namespace=build-dev create secret generic build-hosted-tunnel \
    --from-file="api-token=$credentials_dir/api-token" \
    --from-file="wrapping-key=$credentials_dir/wrapping-key"
)
```

If the Secret or ConfigMap is missing, the worker waits for its inputs and CI
reports a provisioner rollout failure after the app rollout. Create the missing
resource before retrying. CI does not need permission to read or write either
resource.

## Shared database preflight and provisioning

Before creating the role or schema, inspect privileges, capacity and networking
using the existing operator credential. Never print database credentials. Do not
edit, restart or scale resources in `8ly`, or alter production data, roles,
objects, grants or NetworkPolicies.

- Confirm PUBLIC does not grant access to production tables or sequences, and
  inspect default privileges and custom functions, especially SECURITY DEFINER
  functions. Schema USAGE alone does not grant table access. If inherited access
  exposes production data, stop before creating anything or running migrations;
  do not revoke production grants. A separate `build_dev` database on the same
  server is the approved fallback, but requires a reviewed update to this exact
  database guard. A separate database alone does not remove inherited PUBLIC
  CONNECT or data privileges in `build`; resolve any remaining access before
  proceeding.
- Check `max_connections`, current connections and resource headroom. Create
  only the new `build_dev` login role with `CONNECTION LIMIT 10`, NOSUPERUSER,
  NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS, with no memberships in
  existing roles. Budget four pooled app connections with no overflow, one
  dedicated webhook listener, three for the hosted-tunnel worker (listener,
  reconcile lock and one store session), and one for the migration job.
- Grant the new role CONNECT on `build`; create schema `build_dev` owned by
  `build_dev`; set that role's default `search_path` to `build_dev`. Grant no
  rights on production objects. Use a fresh password through private input,
  never a shell argument, printed SQL, task comment or log. Abort if the role or
  schema already exists and its provenance is unknown.
- Confirm a client using the dev role can reach the service from `build-dev`,
  owns only the dev schema, cannot read/write production tables, and resolves
  `current_schema()` to `build_dev`. If an `8ly` NetworkPolicy blocks access,
  stop and ask; do not edit that policy. This is an internal cluster connection
  to the existing service, without a new pool or changes to server TLS settings.

Only the new role, its own settings and grants, and the new schema are required
on the shared server. Run migrations exclusively through the guarded dev
command below. Its checked connection and Alembic version table are confined
to `build_dev`; do not run the generic `skrift db upgrade` command against this
shared database. Runtime ORM models remain unqualified and resolve through the
restricted role's verified `search_path = build_dev`. Keep `db.schema` unset:
Skrift imports its framework tables before applying that metadata default, which
otherwise leaves Build's foreign keys pointing at a missing `build_dev.users`
metadata entry. The operator engine retains its explicit schema translation;
database privileges and the guarded preflight enforce the isolation boundary.

## Automatic deployment and branch ownership

Task branches pass through the serial merge gate into `dev`, the integration
branch. A push (including a force-push) to `refs/heads/dev` runs
`dev-deploy.yml` from that dev commit and automatically deploys the dev stack.
There is no checks job, lint or test step, signal workflow, or `workflow_run`
trust split. The app and relay image builds are the deployment gates; the app
image builds the SPA and landing page, and the relay image compiles its binaries.
After live dev validation, run [the full local checks](../../../docs/full-tests.md)
with `scripts/full-tests.sh <full-sha>` before an authorized fast-forward of
`main` to that exact dev commit. Main pushes require its successful
`build/local-tests` status plus Windows desktop, secrets, the change filter
and any native macOS checks left to GitHub. Missing checks, unexpected skips,
failures and cancellations block both images and rollouts. Manual dispatch of
`CI and deploy` runs all tests on GitHub. Only main can deploy production.

Only trusted pushers may move `dev`: its workflow, Containerfiles, manifests and
renderer run from `dev` with dev-only credentials. This gives dev writers
authority over dev workloads and credentials. Do not add production secrets to
this workflow or its environment. The protected `development` environment must
allow workflow refs on `dev`, with no required reviewers. When adopting this
workflow, the coordinator must change its former `main`-only branch policy to
`dev`; this is a separate live setting, not changed by this commit.

Agents may move `dev` only when their task authorizes it. Prefer
`--force-with-lease` when a force-push is explicitly authorized.
`buildctl --env dev app deploy <ref>` normally fast-forwards `dev`. Use a normal
authenticated git credential (user or GitHub App token); pushes with a workflow's
`GITHUB_TOKEN` do not trigger another workflow. Manual dispatch on the `dev` ref
remains available for retries. Dispatch on another ref cannot deploy.

The workflow resolves its triggering commit (`github.sha`) once and records the
full SHA. Every image build and deployment render checks out that SHA. It
publishes only `build-app-dev:<SHA>` and `build-relay-dev:<SHA>`; rollouts use the
returned immutable digests. A retry rebuilds that SHA and uses its own digests.
The Containerfile defaults to `APP_CONFIG=app.yaml` with `build_channel: prod`.
The dev workflow selects `app.channel-dev.yaml` with `build_channel: dev` and
supplies the dev relay URL and resolved source SHA. The selected YAML sets the
SPA channel, public favicons, setup docs, and invite copy. Public installers and
release downloads require `build_channel: prod`.

A failed, skipped or cancelled image build prevents its rollout. New runs cancel
older image builds through their respective concurrency groups. There is no
workflow-level cancellation: each rollout waits for its own successful image in
its own non-cancelling group (`deploy-app-dev` or `deploy-relay-dev`). Once
migration/rollout starts, it finishes before the next ready job in that group
runs. GitHub keeps at most one pending job per group and may replace a pending
job; intermediate tips may be superseded. App and relay remain independent.
A partial failure or manual cancellation can still need operator recovery.

At the start of each rollout job, **inside its non-cancelling concurrency group**,
a read-only GitHub API request re-reads `refs/heads/dev`. If its tip differs from
the run's resolved SHA, the job reports `superseded by <tip>` in its summary and
skips every remaining step, including checkout, rendering, credential setup,
migration and rollout. An API error or malformed SHA fails closed. A delayed old
job therefore cannot overwrite a newer deployment: it must still match dev when
it acquires the group. A tip that moves after this check lets the active rollout
finish; the newer run follows it. This check does not change the selected source
SHA or accept a different source commit. GitHub does not guarantee FIFO
scheduling; superseded snapshots are deliberately skipped.
`kubectl kustomize deploy/k8s/dev` is an offline render. `deploy/render_dev.py`
refuses cluster/bootstrap resources, unexpected names/namespaces and source
images, and writes only the phases selected by that rollout:

1. App: recreate the dev migration Job with the app digest and wait for
   completion. It validates the dev database identity and upgrades only the dev
   schema and checks the operator bootstrap marker/invite before permitting the
   rollout; a fresh unbootstrapped database fails closed. Then apply the
   dev app/Service/Ingress and wait for readiness. The app uses `Recreate` so
   old and new app pods cannot exhaust the role's connection budget together.
   Expect a brief gap in availability while the replacement app starts.
   Then apply the hosted tunnel
   provisioner with the same digest and wait for its Deployment rollout.
   Migration failure stops both rollouts. Migrations must remain compatible
   with the previous app image.
2. Relay: apply dev relay/Service/Ingress with its own built digest and wait for
   readiness. `Recreate` preserves the single in-memory broker topology.

First deployment may require retrying the relay after the app becomes available.
Failures leave production untouched; fix forward by pushing a corrected dev
commit. An operator-directed rollback must select a previously reviewed dev
commit/digest and account for schema compatibility; no automatic database
rollback is attempted. Complete the first-boot procedure below before the app
rollout; create the account/passkey only after bootstrap and rollout succeed.
Never copy production identities, databases or browser credentials into dev.

Local proof uses two disposable API stores with the real auth/ownership guards,
production-strength config/header tests, and a Chromium test with two loopback
origins exercising equal localStorage/IndexedDB/cache/BroadcastChannel/worker
names. It does not provision or validate live DNS, RBAC, secrets or TLS; #785
validates all three implementation slices before any deployment is authorized.

## First boot: operator bootstrap before public app exposure

This is an operator procedure, **never a CI step**. Complete it before pushing
the first deployable dev tip; automatic dev rollouts have no approval pause.
The `development` environment restricts workflow refs to `dev` and has no
required reviewers. Prepare the namespace, RBAC,
secrets, database role/schema and DNS/TLS from the provisioning checklist first.
Do not apply the app phase or create its public Ingress during bootstrap.
The relay is independent and can roll out before app bootstrap completes.
There must be no existing app Deployment/Ingress for a fresh database. If an old
dev stack points at a replacement empty database, withdraw its public exposure
and stop the old app before beginning; the new migration gate cannot protect an
already-running app.

Use one operator, one fresh dev schema and the reviewed source commit that will
be deployed. Obtain an immutable `ghcr.io/zechcodes/build-app-dev@sha256:…` image
built with `APP_CONFIG=app.channel-dev.yaml` from that commit. A first
workflow's successful `build-app` output can supply this digest: on a fresh database the app migration/bootstrap check fails closed before any public
app exposure. There is no approval pause; the relay can roll out independently.
Do not bypass the app's bootstrap check merely to obtain the image. The operator
credential needs dev-only pod create/exec/delete for the bootstrap pod; CI's credential must not gain exec access.
The bootstrap pod receives only the namespace-local `build-app` secret, inherits
the migration pod's non-root restrictions and pull secret, and serves no HTTP.

On a private operator terminal, from the reviewed checkout, set `DEV_CONTEXT` to
the verified dev kube context and `APP_IMAGE` to that digest. These commands are
instructions for the separately authorized operator; validation of this change
runs offline only. Do not enable shell tracing/session recording or paste the
invite into task comments, logs, screenshots, CI artifacts or shell arguments.
The subshell keeps a failed step from exiting the operator's interactive shell.
It reports the invite path before transfer and cleans up local render files and
empty invite files on exit. Any nonempty invite file is kept for inspection.

```bash
(
  set +x
  set -eu
  umask 077
  : "${DEV_CONTEXT:?set the verified dev context}"
  : "${APP_IMAGE:?set the reviewed build-app-dev digest}"
  bootstrap_dir=
  invite_dir=
  cleanup() {
    set +e
    if [ -n "$bootstrap_dir" ]; then
      rm -rf -- "$bootstrap_dir"
    fi
    if [ -n "$invite_dir" ] && [ ! -s "$invite_dir/invite.txt" ]; then
      rm -f -- "$invite_dir/invite.txt"
      rmdir -- "$invite_dir"
    fi
  }
  trap cleanup EXIT
  bootstrap_dir="$(mktemp -d)"

  # Offline: pin the reviewed digest and derive a private operator pod from the
  # migration template, so secret refs, security and image cannot drift.
  nice -n 10 kubectl kustomize deploy/k8s/dev > "$bootstrap_dir/resources.yaml"
  nice -n 10 uv run --project skriftapp --frozen python deploy/render_dev.py \
    --input "$bootstrap_dir/resources.yaml" --output "$bootstrap_dir/phases" \
    --target app --app-image "$APP_IMAGE"
  nice -n 10 uv run --project skriftapp --frozen python - "$bootstrap_dir" <<'PYTHON'
from pathlib import Path
import sys
import yaml
root = Path(sys.argv[1])
job = yaml.safe_load((root / 'phases/migrate.yaml').read_text())
spec = job['spec']['template']['spec']
spec['containers'][0]['command'] = ['sleep', '3600']
spec['automountServiceAccountToken'] = False
spec['activeDeadlineSeconds'] = 3600
pod = {'apiVersion': 'v1', 'kind': 'Pod',
       'metadata': {'name': 'build-dev-bootstrap', 'namespace': 'build-dev'},
       'spec': spec}
(root / 'operator-pod.yaml').write_text(yaml.safe_dump(pod))
PYTHON

  # The role/schema already exist on the shared server. Never apply app.yaml here.
  kubectl --context="$DEV_CONTEXT" -n build-dev create -f "$bootstrap_dir/operator-pod.yaml"
  kubectl --context="$DEV_CONTEXT" -n build-dev wait --for=condition=Ready pod/build-dev-bootstrap --timeout=300s

  # Required order: migrate -> fresh invite in private file -> setup completion.
  kubectl --context="$DEV_CONTEXT" -n build-dev exec build-dev-bootstrap -- \
    python -m buildapp.dev_bootstrap migrate
  # Both the temporary pod copy and operator copy stay under private scratch.
  kubectl --context="$DEV_CONTEXT" -n build-dev exec build-dev-bootstrap -- \
    mkdir -p -m 700 /home/appuser/.build/project-scratch/dev-invite
  kubectl --context="$DEV_CONTEXT" -n build-dev exec build-dev-bootstrap -- \
    python -m buildapp.dev_bootstrap bootstrap \
    --invite-file /home/appuser/.build/project-scratch/dev-invite/first-invite.txt
  kubectl --context="$DEV_CONTEXT" -n build-dev exec build-dev-bootstrap -- \
    python -m buildapp.dev_bootstrap check

  invite_root="$HOME/.build/project-scratch/dev-invite"
  mkdir -p "$invite_root"
  chmod 700 "$invite_root"
  invite_dir="$(mktemp -d "$invite_root/first-boot.XXXXXXXX")"
  invite_file="$invite_dir/invite.txt"
  : > "$invite_file"
  printf 'Invite file: %s\n' "$invite_file"

  # Redirect directly to a 0600 file inside the operator's private directory.
  # This is the only raw-link transfer; never use kubectl logs to retrieve it.
  kubectl --context="$DEV_CONTEXT" -n build-dev exec build-dev-bootstrap -- \
    cat /home/appuser/.build/project-scratch/dev-invite/first-invite.txt >> "$invite_file"
  test -s "$invite_file"
  test "$(stat -c %a "$invite_file")" = 600
  kubectl --context="$DEV_CONTEXT" -n build-dev delete pod build-dev-bootstrap --wait=true
)
```

The bootstrap command refuses a database with users, invites or completed setup.
The invite file's parent must be an existing directory owned by the invoking
user and set to mode `0700` exactly. Owner-only access keeps other users from
replacing the file during cleanup. Bootstrap holds the directory open while it
exclusively creates the mode-`0600` file and calls `issue_open_invite`. The DB
stores only the token hash. After the file is flushed to storage, bootstrap
writes `settings.setup_completed_at` as a UTC ISO timestamp. The rollout check
reads that marker plus evidence of an invite; it never seeds or prints
credentials.
`SKRIFT_ENV` remains `production`; the command rejects the production origin and
any Postgres target except `build-postgres.8ly.svc.cluster.local/build`
with user `build_dev`, no configured metadata schema, port 5432 and no query
options (which could override the connection target). It checks the effective
role, schema ownership and search path before migration or bootstrap. SQLite is
permitted only for disposable offline proof, without a configured schema.

Check every command's exit status. On failure keep the app unexposed and do not
push another deployable tip. Do not blindly rerun bootstrap or delete the
pod/private file: invite creation commits before file delivery and setup completion.
If bootstrap exits before writing any invite data, it removes its empty file reservation.
A retry can reuse that path if the database is still fresh. Once the invite
commits, a retry refuses the existing invite. An operator must inspect the
private file and database state. Recover the invite if possible, or recreate
the **dev schema only** through a separately approved recovery after checking
no dev accounts exist, then restart with a new output file. Do not delete prod
data or automatically reset a populated dev database. If only local transfer failed, retry the transfer
from the still-running pod; the pod expires after one hour. If the link is lost or
expires, use the existing invite administration service to revoke/reissue under
operator control; never reset setup on a running stack. A failed first workflow
migration check can be rerun only after this procedure is complete.

After successful private delivery and pod cleanup, report only the local invite
file's path. Then push the intended dev tip (or manually retry the dev
deploy workflow after bootstrap if the first run failed its bootstrap check).
CI repeats migrations and the bootstrap check before applying the app
Service/Deployment/Ingress. Verify `/healthz` and `/readyz` return 200,
`/auth/login` renders and `/setup` and `/setup/welcome` return 404. Deliver the link
from the private file directly to the intended tester using an approved private
channel. Open it at `https://dev.getbuild.ing/invite/<token>`, create a separate dev
account, and register a **new passkey for RP `dev.getbuild.ing`**. It is a one-use
open invite, expires after 14 days and binds to its first redeemer; do not share it
with multiple testers. This creates an ordinary invited dev account, not an
administrator. Remove the private file after delivery/redemption under your
credential-handling policy. Do not copy prod passkeys, accounts or sessions.
Bridge onboarding remains separate and subject to the dev installation guidance;
bootstrap does not run an installer or pair a bridge.
