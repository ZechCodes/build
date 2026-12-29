# Check a standalone Build voice service

Use Python 3.10 or newer on Linux x86-64. Copy the entire `voice-service/` directory,
including its manifest, to any location. The command uses Python's standard library.
It needs no Build installation, microphone, GPU, account, model download or real tools.
Run it against a dedicated test instance with a disposable home and data directory.

## Run the included example

These commands launch the disposable synthetic peer, wait for its private socket,
and run the checker. Both programs can run from a copy of this directory.

```sh
cd voice-service
set -eu
umask 077
scratch=$(mktemp -d /tmp/voice-check.XXXXXX)
mkdir "$scratch/home"
peer=
trap 'if [ -n "$peer" ]; then kill "$peer" 2>/dev/null || true; wait "$peer" 2>/dev/null || true; fi; rm -rf "$scratch"' EXIT
HOME="$scratch/home" python3 -B check_peer.py --socket "$scratch/s" --features none &
peer=$!
for attempt in 1 2 3 4 5; do
    [ ! -S "$scratch/s" ] || break
    sleep 1
done
test -S "$scratch/s"
HOME="$scratch/home" ./voice-check --socket "$scratch/s"
```

To exercise the complete optional feature set, replace `--features none` with
`--features all --allow-local-debug` on the peer, and add `--allow-local-debug`
to `voice-check`. Both commands require the full flag name. The reference peer
uses the debug ID in memory. Your service may write local text when you opt in.
Choose a disposable directory for any log files.

For TCP, start the peer with `--port 0` instead of `--socket`. It prints
`port=<number>` for its assigned IPv4 loopback port. Run `./voice-check --port <number>`
with that exact number. Use a private socket for an author test where possible. Other
local users can reach a loopback port. Socket and immediate parent must belong to the
current effective user, have no group or other access, and be a real socket and directory.
The checker verifies the connected UID. It contacts only the specified socket or
`127.0.0.1` port and uses the fixed v1 routes.

## Connect your adapter to a scripted model

Start the actual v1 adapter for your service in a fresh process with an isolated home.
Substitute deterministic recognition, model and synthesis components at the same
interfaces your real models use. Run the original listener, parser, session state,
cancellation, tool routing and playback generation. For speech-to-speech, drive the
equivalent input, reply, tool and cancellation interfaces of your model. The
checker publishes no scenario selector to the listener. It generates all input PCM
in memory and answers proposals with fixed synthetic results from the vectors.

Choose the backend script before opening the connection. Use a fresh process or
your test runner's local dependency injection for each focused run. For example,
load the script for `finish_pre_mute` into your disposable service and run

```sh
./voice-check --socket "$scratch/s" --scenario finish_pre_mute
```

A focused run reports `scope=scenario`. Run the complete suite for a conformance
result. For a full run, have the test fixture advance your backend scripts in the
order below once per admitted WebSocket, including rejects and the follow-up
sessions after reset and setup expiry. Readiness and refused upgrades never
consume a script. Use the same feature list and debug consent for planning and
execution. For example, to print the script order for tools and announcements:

```sh
python3 -B - <<'PY'
from pathlib import Path
from check_cases import Scenarios
from validate import load

package = Path(".")
plan = Scenarios(load(package))
for case in plan.all(frozenset({"tools", "announcements"}), consent=False):
    print(case.name)
    if case.special in ("reset", "setup_deadline"):
        print("minimal")
PY
```

Use `vectors.json` for synthetic inputs, control order, function definitions and stub
outcomes. See [VECTORS.md](VECTORS.md) for field matching and PCM expansion.
`check_peer.py` is a disposable worked example of how to schedule a packed suite.
A checker client and a scripted backend connected through your adapter exercise the
adapter's real paths. Sending the vector's service frames directly would skip those paths.

| Script | Model behavior to arrange |
| --- | --- |
| `minimal`, `options_not_selected`, `frame_boundary`, fresh sessions | Recognize the first complete marker and provide a short reply. Send turn 1 again on a fresh connection. The boundary case carries the same audio with ignored envelope padding split across fragments. |
| `finish_pre_mute` | Treat the first two blocks as one utterance. Deliver just one reply on gate close. Stay silent until the next marker arrives after reopening at offset 1,920, then reply again. |
| `discard_gap`, `discard_gap_tools` | Treat the first block and old tail as an utterance broken by loss. Closing after the tail produces no reply or call. The next open segment contains a clean utterance and triggers the only reply. |
| `reset`, `cut_race`, `cut_during_and_after` | Keep a response open after the initial audio so close or truncate can retire it. For the race, allow up to the vector's contiguous in-flight audio. In the two-cut script, the second turn completes before its cut and the third starts cleanly. |
| `hold_and_cancel`, `hold_and_cancel_tools` | Keep generating until Hold retires the first turn. Accept input while held without queueing a reply. A fresh marker after release opens the silent turn that will be cancelled. In the tools case it waits on a pending call with a late uncertain result. A fresh marker after cancellation produces a final reply. |
| `reverse_results`, `policy_denial`, `withdraw_and_cut` | Make the scripted calls and let the adapter match the synthetic results by runtime ID. Use declined, denied, interrupted and unknown outcomes as supplied. Keep one call live after a pure cut, withdraw only the named call, and continue once without retrying an uncertain action. |
| `round_overflow`, `round_overflow_after_final`, `round_overflow_after_continuation` | Simulate a backend limit before and after the final result and allow a fresh reply afterward. The old-round report in the continuation example may be suppressed. If emitted, it must refer to the old turn while its continuation survives. |
| `context_announcement_debug`, `new_debug_session` | Use the selected subset. Treat context names as data. An idle announcement may be spoken or dropped. Keep the chosen reply open long enough to receive the busy announcement after its first audio block, then discard the busy announcement. Echo opted-in IDs unchanged. Each opted-in setup gets a fresh ID. |
| Reject scenarios | If a vector has a valid input prefix before its invalid message, run that prefix with its normal mock reply or tool call. Let the adapter itself reject the invalid traffic. For `setup_deadline`, wait for a valid update through the usual setup path. The checker ends the incomplete setup by its five-second Start deadline and tries a fresh session. |

Several scripts start with the same PCM. Select by the local test runner's script
position or the focused scenario, never by a magic audio marker, a special request
header or an extra WebSocket field. Optional speech positions may be omitted. If
the scripted recognizer reports the positions shown in a vector, use those sample
counts. Choose a single-window observation deadline from 0.25 to 10 seconds with
`--wait` if your deterministic backend needs more than the default 1.5 seconds.

## Read the result

The checker prints the protocol major, unsupported known features, per-scenario
feature selections, monotonic elapsed times in milliseconds and the first
mismatching field. It uses fixed diagnostic names, even for unknown features,
events and errors sent by the peer.

| Exit | Meaning |
| --- | --- |
| 0 | All applicable observations in this run passed. A service that offers no options can pass. |
| 1 | The checker observed a violation, such as an incorrect echo, a reused turn, corrupt PCM, stale generation or an incorrect Close code. This exit takes precedence over incomplete checks. |
| 2 | Required evidence was unavailable, for example because the instance was busy, a scripted response timed out, the copy failed its manifest check or consent was missing. For an advertised `local_debug` check, rerun with `--allow-local-debug` against a disposable instance if you accept the possibility of local text output. The checker sends no debug ID or selection without that flag, including in malformed setup tests. |

The checker allows a short receive window around silence assertions. A socket trace
can establish event order on that socket and bound observations. Application
qualification also needs actual microphone, playback-prefix and permissions checks,
plus a separate check of the service's optional log files. The checker tests message
size over the actual listener. Its focused transport tests exercise the checker's
write deadline and receive rate limit with local socket pairs. To qualify your own
adapter's blocked writer and sustained rate limit, use a dedicated transport test
with controlled backpressure or a fake clock in the adapter.

Run the package checks from its own directory:

```sh
python3 -B -m unittest -v test_contract test_check_wire test_voice_check
```

The tests copy this directory to a temporary location, start disposable Unix or
loopback peers and inject wire faults to check the exit codes. They also verify
the manifest and exercise the offline positive and negative traces.
