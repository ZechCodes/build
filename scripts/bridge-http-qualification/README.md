# REST/SSE client qualification

This runs the built SPA in Chromium and the real desktop HTTP module against a
cargo-built bridge and the real local Skrift application. Every invocation creates
a new disposable SQLite database, paired account/device identity, temporary HOME,
private credentials, and CA-signed localhost certificate under
`/home/zech/Projects/.agent-scratch/976/run-*`. It leaves logs and screenshots there
after bounded child shutdown. It never runs an installed bridge or changes system
certificate trust. All service addresses are loopback.

Before the client lifecycles, `discovery.py` obtains proofs from the actual bridge
route and submits them to the real hosted completion route. It proves valid
completion and refusal of a tampered signature, a mismatched pending origin,
an expired challenge, and a reused challenge. Each refused response must omit
credentials and leave the disposable token-row count unchanged. Only the expired
case changes a challenge's TTL in the throwaway SQLite DB; production TTLs and
authority records remain untouched. `discovery-evidence.json` records statuses and
row deltas without tokens, nonces or signed proofs.

Use Node 22.23.4 and npm 12.0.2 on PATH. From the repository root, install the
committed dependency locks and build the SPA:

```sh
nice -n 10 mkdir -p /home/zech/Projects/.agent-scratch/976/tmp
TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp \
  nice -n 10 npm ci --prefix transport/js --ignore-scripts
TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp \
  nice -n 10 npm ci --prefix spa --legacy-peer-deps
TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp VITE_BUILD_CHANNEL=dev \
  VITE_RELAY_URL=ws://127.0.0.1:18477 nice -n 10 npm --prefix spa run build
TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp \
  UV_PROJECT_ENVIRONMENT=/home/zech/Projects/.agent-scratch/976/venv \
  nice -n 10 uv sync --frozen --project skriftapp
```

Build the bridge only after #975's approved dependency SHA is available:

```sh
CARGO_BUILD_JOBS=4 CARGO_TARGET_DIR=/home/zech/Projects/.agent-scratch/976/target \
  TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp \
  nice -n 10 cargo build --manifest-path bridge/Cargo.toml --bin build-bridge
```

Run qualification with the explicit scratch binary. The runner refuses missing,
relative, installed, or symlink-escaped binary paths. It does not compile Rust.
Ports 18476 (issuer) and 19476 (bridge) must be free; `--issuer-port` and
`--bridge-port` select other unprivileged loopback ports.

```sh
BUILD_HTTP_QUALIFICATION_BINARY=/home/zech/Projects/.agent-scratch/976/target/debug/build-bridge \
  TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp \
  nice -n 10 /home/zech/Projects/.agent-scratch/976/venv/bin/python \
  scripts/bridge-http-qualification/run.py
```

The exact client commands inside that run are:

```sh
BUILD_HTTP_QUALIFICATION_FIXTURE=<run-dir>/runtime.json \
  NODE_EXTRA_CA_CERTS=<run-dir>/ca.pem nice -n 10 node \
  scripts/bridge-http-qualification/browser.mjs
BUILD_HTTP_QUALIFICATION_FIXTURE=<run-dir>/runtime.json \
  NODE_EXTRA_CA_CERTS=<run-dir>/ca.pem nice -n 10 node --test \
  desktop/test/bridge-http-qualification.test.mjs
```

These commands require the runner's disposable services to remain running.
The browser independently signs into the real dummy-auth form; the desktop test
uses a fixture token created by Skrift's real OAuth signer for the same account.
The fixture seeds current schema metadata, an already redeemed invite and an
approved device; it does not test migrations, manual invite redemption or pairing
UX. Runtime credentials and generated identity keys remain private in scratch and
must not be committed or attached as evidence. Attach the client logs and SPA
screenshot, which contain the assertions and observed events without bearer data.

The standalone discovery command uses the same fixture:

```sh
BUILD_HTTP_QUALIFICATION_FIXTURE=<run-dir>/runtime.json nice -n 10 \
  /home/zech/Projects/.agent-scratch/976/venv/bin/python \
  scripts/bridge-http-qualification/discovery.py
```

Runner boundary checks execute without a bridge:

```sh
TMPDIR=/home/zech/Projects/.agent-scratch/976/tmp nice -n 10 \
  /home/zech/Projects/.agent-scratch/976/venv/bin/python -m unittest discover \
  -s scripts/bridge-http-qualification -p test_runner.py
```

## Voice agent qualification

`voice.py` runs the built app's voice agent in Chromium against a real
`build-bridge serve` and a scripted EdgeIn provider, with a recording as the
microphone. Run it after a change to voice in the app or the bridge, to the
HTTPS Opening, or to `session.hello`: unit tests on either side cannot show that
the two still agree. It takes about a minute and needs the SPA build and Skrift
virtualenv above, Chromium and `certutil`.

```sh
export VOICE_SCRATCH="$(mktemp -d)"
CARGO_TARGET_DIR="$VOICE_SCRATCH/target" nice -n 10 cargo build \
  --manifest-path bridge/Cargo.toml --bin build-bridge
BUILD_HTTP_QUALIFICATION_BINARY="$VOICE_SCRATCH/target/debug/build-bridge" \
  nice -n 10 skriftapp/.venv/bin/python \
  scripts/bridge-http-qualification/voice.py --scratch-root "$VOICE_SCRATCH"
```

Keep the scratch path short: Chromium refuses to start when its socket path
under it is too long.

The bridge first starts without `voice.json`, so the app saves that the device
has no voice. The runner then restarts it with voice on, and the device must
become available in App settings with nothing clicked. The run chooses the
device, starts voice, talks over one reply, lets the provider cut a second, and
hears a third to its end. It stays live through a session renewal, then stops
and starts again. In that second conversation an agent finishes: the app must
have the update read out, refuse the change the model then tries, and consider
the same change once the person has spoken. The finished agent is a row the run
writes into the app's cache, so this covers the page, the bridge and the
provider, but not how a bridge reports an agent. What reaches the speakers is measured in the page. Each run
keeps its logs, screenshots, `voice-evidence.json` and `provider.jsonl` in a new
`voice-*` folder in the scratch directory. That folder also holds the run's
throwaway credentials, so don't attach all of it. Ports 18486 (issuer), 19486
(bridge) and 18686 (provider) must be free, or pass `--issuer-port`,
`--bridge-port` and `--provider-port`.

Add `--adapter build` to check the v1 speech service. The runner adds a private
`voice.d` registration to the isolated bridge and refreshes the app's existing
connection. The scripted listener offers optional features and verifies that
Build selects none. Chromium keeps capture closed while the listener delays
the exact setup echo. The listener checks for real audio blocks after the
echo, and the app's playback analyser confirms a reply after mute. A second
Start receives an invalid echo and must close without sending input. The v1
fixture uses synthetic audio and needs no model or device microphone.
With `--adapter build`, add `--electron <path>` to verify the native HTTPS path
in the locked desktop build. Set `DISPLAY` to a test X server such as Xvfb.

Add `--adapter build --permissions` to exercise the negotiated tool path in
the real app. It uses the shared service trace, a disposable project and app
captured synthetic speech. It checks the actual preview and saved effects for
Ask and Always, the tool catalogue for Never, and a permission edit and forged
approval during a preview. Run it once on HTTPS and once on WebRTC. The WebRTC
variant exposes the fixture's loopback HTTPS listener for its isolated project
writer. The browser still reaches the fixture exclusively through WebRTC.

`--transport webrtc` runs the same conversation over a peer connection. The
bridge starts with its HTTPS listener off and signs in to a real relay on port
18090, which the runner starts. Beside the conversation, it checks that the
session outlives the bridge's voice lease, that all audio crossed the voice
channel and that the relay only carried signaling. Build the relay next to the
bridge, and point the SPA build at that port:

```sh
CARGO_TARGET_DIR="$VOICE_SCRATCH/target" nice -n 10 cargo build \
  --manifest-path bridge/Cargo.toml --bin build-bridge --bin relay
(cd spa && VITE_BUILD_CHANNEL=dev VITE_RELAY_URL=ws://localhost:18090 nice -n 10 npm run build)
BUILD_HTTP_QUALIFICATION_BINARY="$VOICE_SCRATCH/target/debug/build-bridge" \
  nice -n 10 skriftapp/.venv/bin/python \
  scripts/bridge-http-qualification/voice.py --transport webrtc --scratch-root "$VOICE_SCRATCH"
```

Add `--electron <path>` to hold that WebRTC conversation in the desktop app
instead of Chromium. It is the desktop lock's Electron executable, running the
shipped main, policies and preload, and nothing in the run grants it the
microphone. It opens a real window on the X display in `DISPLAY`, so run it
under Xvfb. Give Xvfb a display number of its own, such as `Xvfb :97`: with
`-displayfd` it takes no lock and can pick the number your desktop is using. The
desktop app's HTTPS voice is a different path, checked by the `electron-voice`
group below.

## Terminal WSS qualification

Terminal qualification uses `fixture.py qualify` with a library test
executable. The test mounts the real issuer verifier, proof signer, HTTPS
listener and application handlers in a disposable process. It binds loopback
and uses separate hostnames for the hosted document and the bridge. Each
client group gets a fresh account, endpoint, project state and CA. The tests
use the installed Node 22.23.4 and npm 12.0.2 locks for transport, SPA and
desktop. Build the SPA before the browser and Electron groups.

```sh
export QUALIFICATION_SCRATCH="$(mktemp -d)"
export CARGO_TARGET_DIR="$QUALIFICATION_SCRATCH/target"
export TMPDIR="$QUALIFICATION_SCRATCH/tmp"
nice -n 10 mkdir -p "$TMPDIR"
nice -n 10 cargo test --manifest-path bridge/Cargo.toml --locked --lib \
  --no-run --message-format=json > "$QUALIFICATION_SCRATCH/library-tests.jsonl"
QUALIFICATION_BINARY="$(jq -r 'select(.profile.test and .target.name == "build_bridge").executable // empty' \
  "$QUALIFICATION_SCRATCH/library-tests.jsonl")"
```

Run the groups separately so discovery rate limits measure the client under
test. Use a frozen Skrift virtualenv under `$QUALIFICATION_SCRATCH/venv`.
Pass the disposable directory as `--scratch-root` and set the loopback bridge
host and issuer terminal policy explicitly. The issuer terminal policy
adds the second fixture device and Electron navigation cases. Keep it on
for terminal qualification, including when the separate bridge gate is off.
The runner supplies `BUILD_HTTP_QUALIFICATION_SCRATCH` and
`BUILD_HTTP_QUALIFICATION_FIXTURE` to the mounted Rust test.

```sh
qualify_terminal() {
  nice -n 10 "$QUALIFICATION_SCRATCH/venv/bin/python" \
    scripts/bridge-http-qualification/fixture.py qualify \
    --scratch-root "$QUALIFICATION_SCRATCH" --bridge-host 127.0.0.1 \
    --issuer-terminal-policy on --bridge-test-binary "$QUALIFICATION_BINARY" "$@"
}

qualify_terminal --gate off --client desktop
qualify_terminal --gate on --client desktop
qualify_terminal --gate on --client native-grid
qualify_terminal --gate on --client rebind
qualify_terminal --gate on --client browser \
  --webkit "$QUALIFICATION_SCRATCH/webkit-qualification"
qualify_terminal --gate on --client electron \
  --electron "$QUALIFICATION_SCRATCH/electron/electron"
qualify_terminal --gate on --client electron-sign-out \
  --electron "$QUALIFICATION_SCRATCH/electron/electron"
qualify_terminal --gate on --client electron-voice --speech "$QUALIFICATION_SCRATCH/speech.wav" \
  --electron "$QUALIFICATION_SCRATCH/electron/electron"
for ending in sign-out device account; do
  qualify_terminal --gate on --client electron-renewal --ending "$ending" \
    --speech "$QUALIFICATION_SCRATCH/speech.wav" \
    --electron "$QUALIFICATION_SCRATCH/electron/electron"
done
```

The browser group uses Chromium at `CHROMIUM_PATH` and WebKit from the SPA's
Playwright lock. Chromium gets the fixture CA in isolated NSS databases and
checks refusal from a fresh trust store first. For Linux WebKit with a
system-only trust store, point `--webkit` at a scratch launcher that starts
the pinned Playwright WebKit executable with the CA at
`$QUALIFICATION_CA_FILE` in its private trust store. The local Arch run used
Bubblewrap to bind that CA into an isolated p11-kit anchors directory and
allowed writes under `$QUALIFICATION_RUN_DIR`. The browser runs with TLS
verification enabled. The Electron executable is the desktop lock's version
and needs a display. Its test loads the desktop main and preload with the
local issuer destination, isolated profile and seeded fixture credential.
The opt-in Electron sign-out group holds a real WSS reply until Account >
Sign Out destroys the window and the hosted issuer answers the logout. It
checks native window retirement, WSS closure, the IPC fence and a clean
Electron exit. The test records the order of the window and WebContents
callbacks. Main-process requests and Electron navigation stay on the exact
fixture origins.
The Electron voice group uses the `VITE_BUILD_CHANNEL=dev` SPA build above.
Production builds have voice too since #1962, but this group has not been run
with one. `--speech` is a WAV of
generated speech, never a recording of a person. The runner enables voice on
the fixture bridge and the test serves a synthetic provider on a free loopback
port. Chromium plays the WAV as the microphone, and the app's own permission
policy has to grant it. The group connects the device and turns on voice in the
real pages, then checks the audio in both directions, a refused subframe,
a session renewal during audio, a spoken update, Stop, and a killed page. After
the update the provider tries to create a task, which the page must refuse until
it hears speech again. Sound is muted.
`received.pcm` in the run directory holds what the provider heard, as 24 kHz
mono PCM16. This group opens a real window on the X display in `DISPLAY`, so
run it under Xvfb to keep it off your desktop. Electron 44 crashes in its
`headless` Ozone mode. Give Xvfb a fixed display number of its own (`Xvfb :97`),
never `-displayfd`, which can take over the desktop's display. Groups that run at
the same time each need their own display, or clicks can go missing.
The Electron renewal group has the same needs and takes about three minutes per
ending. The issuer hands out 120-second access tokens, and the app refreshes
them on its own timer. The group keeps voice playing through two refreshes, past
the first token's expiry, and checks that the bridge sign-in, the page and the
provider session stay the same.
Then it signs out, revokes the device or disables the account (`--ending`), and
checks that voice ends, the bridge refuses the last credential and hosted refuses
another. Read the audio gap and the time to end from `electron.log`.
The rebind group uses a live native WSS client while the fixture bridge
drains, signs a disable, and starts on the same authority with a new epoch.

The nightly timing workflow runs the mounted lost-Close regression and five
stalled-write and pacing witnesses. The real-browser lost-Close and
maximum-grid witnesses run by hand. Set `TERMINAL_WSS_TEST_NODE` to the absolute
Node 22.23.4 executable for a local lost-Close run. Use `--ignored --exact` for
these witnesses. The security checklist records the commands and results.

[Terminal WebSocket Security Checklist](../../planning/v2/Terminal%20WebSocket%20Security%20Checklist.md)
