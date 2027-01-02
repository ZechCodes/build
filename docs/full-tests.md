# Test a release commit

After live dev checks, freeze the reviewed commit already on GitHub. Before an
authorized fast-forward of `main`, run from the repository root on Linux.

```bash
git fetch origin dev
sha=$(git rev-parse origin/dev)
scripts/full-tests.sh "$sha"
```

Use only trusted, reviewed commits and trusted workers. The launcher loads code
from the named commit. Each tier runs with your user permissions, including
access to Docker where available. A detached checkout isolates file changes.
It provides no sandbox. Keep the coordinator's `gh` login and status-writing
access restricted to trusted release operators. GitHub treats anyone who can
write the status as trusted. The commit must exist in `ZechCodes/build` for
publication. A different merge commit, even with identical files, needs a new run.

The coordinator reads `validation.needs` and the actual steps in that commit's
[`ci.yml`](../.github/workflows/ci.yml). It checks the list against the expected
tiers and refuses unhandled jobs or steps. Every tier gets a fresh checkout,
including a clean index and verified HEAD. No path filter narrows testing.
Workers run the workflow commands under `nice` or the machine's
[heavy-build policy](heavy-builds.md), with isolated npm and uv tool installs.
The scripts tier includes the change-filter and workflow contracts.
The PostgreSQL proof uses a disposable container and the same canary and
no-skips check as CI. The end-to-end tests use a separate Compose project.

## Workers

One Linux machine works with no configuration. Install Git, Bash, Python 3.11+,
uv, Node 22.23.4 with npm, Rust 1.101.0 with rustfmt and Clippy, the native
build dependencies, Chromium, Liberation Sans and Mono, fontconfig, bsdtar,
jq, ShellCheck, Docker with Compose v2 and the GitHub CLI. Configure `gh`
with commit status write access on the coordinator. The worker checks Node
and Rust versions. Install the tools each assigned tier uses on its host.
Use a disposable local Docker engine with the dev stack ports 8090 and 18090
and loopback port 55480 free. Keep dev ports off untrusted networks.

To distribute work, create `$XDG_CONFIG_HOME/build/full-tests.json` (default
`~/.config/build/full-tests.json`) outside the repo. Replace the placeholders
with aliases configured in your private SSH config. The following example
starts the web suite locally while the other Linux worker runs Rust and Docker.

```json
{
  "remote": [
    {
      "ssh": "linux-worker",
      "tiers": ["bridge", "bridge-http-runtime", "interop", "transport", "web-e2e", "skriftapp-postgres"]
    }
  ],
  "macos": {"ssh": "mac-worker"},
  "parallel": 6,
  "spa_workers": 8,
  "rust_test_threads": 8,
  "timeout": 5400
}
```

- `remote` assigns Linux job IDs. Unassigned jobs run locally. The optional
  `macos` host runs both the native bridge release check and desktop build and
  tests. A configured host must work. Omit `macos` to require both on GitHub.
- SSH must support noninteractive `python3` and verified host keys. Remote
  checkouts fetch the exact SHA from GitHub over HTTPS. Set a host's optional
  `source` to a worker-local Git repository containing the commit if preferred.
  Keep credentials out of URLs. Each host, including the optional `local`
  object, accepts `path` to prepend to PATH and `scratch` for an existing
  directory with room for fresh checkouts. Use absolute paths.
- The numbers shown are defaults. `parallel` limits simultaneous tiers across
  hosts. `spa_workers` sets Vitest workers. `rust_test_threads` sets
  `RUST_TEST_THREADS` for each Rust tier, including the SPA's Cargo-backed
  tests, with or without a heavy-build policy. Use a positive integer. Each
  worker caps it at its available CPU count. This limits test concurrency
  per Rust test binary. It leaves Cargo compilation jobs unchanged.
  `timeout` is the per-tier deadline
  in seconds, including checkout and any wait for the heavy-build lock.
  Existing test timeouts stay in force. Policy hosts serialize heavy commands
  and control Cargo jobs.

## Disk and cache management

Before starting any tier, the coordinator checks free space on every host
with pending work. Allow 5 GiB on the scratch filesystem and 20 GiB on the
Cargo cache filesystem for Rust tiers without a heavy-build policy. These
are minimums, not size predictions. A host's optional positive integer
`min_free_gib` replaces both defaults. Heavy-build hosts also enforce their
own source and heavy-drive thresholds. A refusal names the computer and
reports the available and required space. Free space there before retrying.

Rust tiers take a per-tier lock across commits. The worker creates and removes
a fresh checkout at the same private path under the scratch directory each
time. Keep `scratch` stable because Cargo includes the source path in artifact
names. Both modes disable incremental compilation and use line-table debug
information for dev and test. The heavy-build policy selects its target with
`BUILD_HEAVY_CHECKOUT_KEY=full-tests/<tier>`. Other hosts reuse targets under
`$XDG_CACHE_HOME/build/full-tests/<tier>` (default `~/.cache/build/full-tests/<tier>`).

The runner leaves existing cache contents intact. To reclaim artifacts from
older random checkout paths, wait until all runs on that machine have stopped
and clear only the affected tier's target directory. Its next build will also
rebuild dependencies. After a hard stop, the next run acquires the tier lock,
removes any leftover scratch checkout and starts clean. The dependency cache
survives this cleanup.

## Failures and retries

Use Ctrl-C or send SIGTERM to the launcher to stop the run. The coordinator
stops scheduling checks and closes the input pipe to each worker, including
over SSH. Workers watch for disconnects and timeouts. Linux workers adopt
and reap descendants even when a build starts a separate session. Mac workers
stop the child process tree. Wait for cleanup before restarting.

Inspect the summary and private per-tier logs under
`$XDG_STATE_HOME/build/full-tests/<sha>/` (default `~/.local/state/build/full-tests/<sha>/`).
A failure, timeout, missing worker confirmation or failed publication exits
nonzero. Resolve the problem and run `scripts/full-tests.sh "$sha" --resume`.
It reuses only completed tiers with a matching SHA, job name, step count and
log. Missing evidence reruns the tier. Leave off `--resume` to start fresh.
Keep the local evidence directory private and trusted.

`--no-publish` runs the same checks without writing a status. For a quick
offline test of the runner itself, use `scripts/test-full-tests.sh`. It uses
temporary repositories, a stub CLI and simulated SSH. The status reader and
deployment conditions have offline coverage in `skriftapp/buildapp/test_dev_deploy.py`
and `.github/test-transport-workflow.py`.

## Production gate

Only a complete run posts `build/local-tests` through `gh` with state
`success` and a fixed coverage description. Logs and worker details stay
private. Failed runs publish nothing, so a rerun cannot revoke an earlier
success. Stop promotion if a later check fails.

| Latest status on the exact main SHA | Additional GitHub checks before either image |
| --- | --- |
| `Linux and macOS passed` | Windows desktop, secret scan and live production change filter |
| `Linux passed` | The same checks plus macOS desktop and the macOS bridge release check |
| Missing, unsuccessful or unrecognized | Push blocked |

The **Local full tests** job verifies the status. **All production validation**
requires every scheduled job and desktop platform to succeed. Only explicit
offloaded jobs may skip. The live comparison still selects which images to
build and deploy. The existing digest publication, migration, rollout and
health checks follow. A failed push can be retried after the status exists.

For the manual fallback, dispatch **CI and deploy** on the intended ref with
authorization. Every test runs on GitHub, including all desktop platforms.
Only a dispatch on `main` can roll out. A dispatch on `dev` neither deploys
production nor creates the local status needed for a subsequent main push.
Tag releases retain their own packaging and signing workflows.
