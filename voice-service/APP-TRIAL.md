# Try a voice service in a disposable Build app

Use this procedure to test your own listener and real local speech backends with
the Build browser app. It creates a localhost HTTPS app, a paired bridge built
from source, a dummy account, and a Chromium profile. Run it on Linux x86-64
from a disposable checkout of the **full Build repository**. The copied
`voice-service/` directory suffices for the standalone checker.

Use the [scripted app qualification](../scripts/bridge-http-qualification/README.md#voice-agent-qualification)
for Build's automated capture, playback and permission checks against its
fixture service. The [standalone checker](CHECKER.md) exercises a service
socket with scripted inputs and outcomes. The manual trial below sends a
synthetic spoken request through your own recognition, model and synthesis
backends, along with the real app and bridge.

## Build the local app and bridge

Have Node and npm at the versions in `spa/.nvmrc` and `spa/package.json`, uv with
Python 3.13, the repository's Rust toolchain, Chromium, `certutil`, FFmpeg and
curl. Use the [repository build gate](../docs/heavy-builds.md#entry-points) if
your checkout has a heavy-build policy.

From the repository root, use a short scratch path and choose two free loopback
ports. If you change the app port, use the new value when building the SPA.

```sh
umask 077
export VOICE_TRIAL="$(mktemp -d /tmp/build-voice.XXXXXX)"
export VOICE_ISSUER_PORT=18486 VOICE_BRIDGE_PORT=19486
export VOICE_APP_PYTHON="$VOICE_TRIAL/app-env/bin/python"
export VOICE_BRIDGE_BIN="$VOICE_TRIAL/target/debug/build-bridge"
printf 'VOICE_TRIAL=%s\n' "$VOICE_TRIAL"

nice -n 10 npm ci --prefix transport/js --ignore-scripts
nice -n 10 npm ci --prefix spa --legacy-peer-deps
VITE_BUILD_CHANNEL=dev VITE_RELAY_URL="wss://localhost:$VOICE_ISSUER_PORT" \
  nice -n 10 npm --prefix spa run build
UV_PROJECT_ENVIRONMENT="$VOICE_TRIAL/app-env" \
  nice -n 10 uv sync --frozen --no-dev --project skriftapp
CARGO_TARGET_DIR="$VOICE_TRIAL/target" CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 \
  nice -n 10 cargo build -j 4 --locked --manifest-path bridge/Cargo.toml --bin build-bridge
```

If your build gate selects a different Cargo target directory, use its
`debug/build-bridge` output. Copy that binary to `VOICE_BRIDGE_BIN` so the
fixture can verify its location under your trial root.

## Start the paired fixture

Run this in the same terminal from the repository root and leave it running.
It uses the [HTTP qualification fixture](../scripts/bridge-http-qualification/fixture.py)
to create the account and paired identity, then starts the local services with
fresh home, config, data and state directories under `VOICE_TRIAL/run`.
The fixture reserves its own state, and checks that both loopback ports are
free before starting.

```sh
"$VOICE_APP_PYTHON" -B - "$VOICE_TRIAL" "$VOICE_BRIDGE_BIN" \
  "$VOICE_ISSUER_PORT" "$VOICE_BRIDGE_PORT" <<'PY'
from contextlib import ExitStack
import json
from pathlib import Path
import sys
from threading import Event

repo = Path.cwd()
root = Path(sys.argv[1]).resolve(strict=True)
issuer_port, bridge_port = map(int, sys.argv[3:])
if issuer_port == bridge_port or not all(1024 <= p <= 65535 for p in (issuer_port, bridge_port)):
    raise SystemExit("Choose two distinct unprivileged loopback ports.")
helpers = repo / "scripts/bridge-http-qualification"
sys.path.insert(0, str(helpers))
import run

run.SCRATCH = root
run.install_shutdown_handlers()
binary = run.qualification_binary(sys.argv[2])
run.ensure_free_ports([issuer_port, bridge_port])
trial = root / "run"
trial.mkdir(mode=0o700)
for name in ("home", "tmp", "empty-ca-dir"):
    (trial / name).mkdir(mode=0o700)

command = [sys.executable, "-B", helpers / "fixture.py", "--repo", repo,
           "--run-dir", trial, "--scratch-root", root, "--bridge-host", "127.0.0.1",
           "--issuer-terminal-policy", "off", "--issuer-port", str(issuer_port),
           "--bridge-port", str(bridge_port)]
env = run.base_environment(trial)
run.run_logged([*command, "prepare"], env=env, cwd=trial, log=trial / "prepare.log")
fixture = json.loads((trial / "runtime.json").read_text())
app = fixture["hostedOrigin"]
bridge = fixture["bridgeOrigin"]
state = trial / "home/.local/state/build-dev"
state.mkdir(mode=0o700, parents=True)
bridge_env = run.bridge_environment(env, fixture, bridge_port)
bridge_env["BRIDGE_RELAY_URL"] = app.replace("https:", "wss:", 1)

with ExitStack() as processes:
    issuer = run.launch(processes, [*command, "serve"], env=env,
                        cwd=trial, log=trial / "issuer.log")
    run.wait_ready(issuer, app + "/auth/dummy/login", fixture["caFile"], trial / "issuer.log")
    device = run.launch(processes, [binary, "serve"], env=bridge_env,
                        cwd=trial, log=trial / "bridge.log")
    run.wait_ready(device, bridge + "/.well-known/build-bridge", fixture["caFile"], trial / "bridge.log")
    print(f"Sign-in: {app}/auth/dummy/login", flush=True)
    print(f"Email: {fixture['email']}", flush=True)
    print(f"Device settings: {app}/app/#/device/{fixture['deviceId']}/settings/connection", flush=True)
    print(f"Bridge URL: {bridge}", flush=True)
    print(f"Bridge PID: {device.pid}", flush=True)
    print(f"VOICE_BRIDGE_STATE={state}", flush=True)
    try:
        Event().wait()
    except KeyboardInterrupt:
        pass
PY
```

Check that the printed app and bridge URLs use the two chosen loopback ports,
and that the printed `VOICE_BRIDGE_STATE` ends in
`run/home/.local/state/build-dev` under the scratch path you created. On Linux
you can check `HOME`, `BRIDGE_CHANNEL` and `BRIDGE_HTTP_BIND` in the **printed
bridge PID's** environment with
`tr '\0' '\n' <"/proc/$VOICE_BRIDGE_PID/environ" | grep -E '^(HOME|BRIDGE_CHANNEL|BRIDGE_HTTP_BIND)='`.
Set `VOICE_BRIDGE_PID` to the printed number first. Expect the trial home,
channel `dev` and the chosen bridge port on `127.0.0.1`.

If the launcher stops before it prints the URLs, read the named log under
`VOICE_TRIAL/run` to see which service failed to start. If the machine is
busy, wait for capacity and retry with a fresh scratch directory so the
fixture can create a fresh database and identity.

## Connect the service and try synthetic speech

1. In separate terminals, start the local chat backend and the independent
   [example listener](AUTHORING.md#run-the-independent-example) with the
   models you already supplied, or start your own listener. Use a chat port
   different from both fixture ports. Keep the listener, fixture and Chromium
   on the same machine for this procedure.

   To give the backends a throwaway home, copy `VOICE_TRIAL` to each terminal
   and open a shell with the environment below. Run the backend or listener
   command in that shell. Set model and interpreter paths explicitly there.

   ```sh
   umask 077
   mkdir -p "$VOICE_TRIAL/backend-home" "$VOICE_TRIAL/backend-run"
   env HOME="$VOICE_TRIAL/backend-home" XDG_RUNTIME_DIR="$VOICE_TRIAL/backend-run" \
     XDG_CONFIG_HOME="$VOICE_TRIAL/backend-home/.config" \
     XDG_CACHE_HOME="$VOICE_TRIAL/backend-home/.cache" \
     XDG_DATA_HOME="$VOICE_TRIAL/backend-home/.local/share" \
     XDG_STATE_HOME="$VOICE_TRIAL/backend-home/.local/state" \
     HF_HUB_OFFLINE=1 CUDA_VISIBLE_DEVICES="" bash --noprofile --norc
   ```
2. Copy the listener's printed socket path to `VOICE_SOCKET` and the
   fixture's printed state path to `VOICE_BRIDGE_STATE`. Check the listener's
   readiness and create the registration using
   [Connect a service you already have](AUTHORING.md#connect-a-service-you-already-have).
   The registered file should be
   `$VOICE_TRIAL/run/home/.local/state/build-dev/voice.d/independent.json`.
   Keep the fixture running while you register it.
3. Make a synthetic microphone WAV. In a terminal with `VOICE_TRIAL`,
   `PIPER_PYTHON` and `PIPER_VOICE` set, run the commands below with your
   locally supplied English Piper voice. The padding gives Chromium time
   to open the mic and gives you time to mute after the sentence.

   ```sh
   umask 077
   printf '%s\n' 'Tell me one short fact about apple trees.' | \
     "$PIPER_PYTHON" -B -m piper --model "$PIPER_VOICE" --output-file "$VOICE_TRIAL/request.wav"
   ffmpeg -nostdin -loglevel error -i "$VOICE_TRIAL/request.wav" \
     -af 'adelay=1000,apad=pad_dur=5' -ar 48000 -ac 1 -c:a pcm_s16le "$VOICE_TRIAL/mic.wav"
   ```

4. Open a fresh Chromium window using the synthetic microphone. Copy
   `VOICE_TRIAL` to this terminal. These commands install the fixture CA
   only in the throwaway browser home. Keep this window for the trial.

   ```sh
   (
     set -eu
     umask 077
     browser_home="$VOICE_TRIAL/browser"
     for profile in "$browser_home/.local/share/pki/nssdb" "$browser_home/.pki/nssdb"; do
       mkdir -p "$profile"
       if ! certutil -L -d "sql:$profile" -n 'Disposable Build CA' >/dev/null 2>&1; then
         certutil -N --empty-password -d "sql:$profile"
         certutil -A -d "sql:$profile" -t 'C,,' -n 'Disposable Build CA' -i "$VOICE_TRIAL/run/ca.pem"
       fi
     done
     HOME="$browser_home" XDG_CONFIG_HOME="$browser_home/.config" \
       XDG_CACHE_HOME="$browser_home/.cache" XDG_DATA_HOME="$browser_home/.local/share" \
       XDG_STATE_HOME="$browser_home/.local/state" chromium \
       --user-data-dir="$browser_home/profile" --no-first-run --disable-background-networking --no-proxy-server \
       --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1' \
       --disable-gpu --use-fake-ui-for-media-stream --use-fake-device-for-media-stream \
       --use-file-for-fake-audio-capture="$VOICE_TRIAL/mic.wav"
   )
   ```

5. In that window, visit the printed **Sign-in** URL and use the printed
   email and any synthetic name. Open the printed **Device settings** URL.
   The fixture uses direct HTTPS, so the device can appear disconnected
   before you save its address.
   Enter the printed **Bridge URL** in **Bridge HTTPS address** and click
   **Save and use HTTPS**.
   Refresh the page if the paired device is still loading. Open
   **App settings → Voice agent**, choose the fixture device, click
   **Refresh**, and select **Independent English**. For the first speech
   check, set tool permissions to **Never** and enable experimental voice.
6. Press **Start voice**, confirm the start, and unmute if needed. Let
   the file play for about five seconds, then click **Mute**. Build sends
   the captured samples to your service. For the example, Mute finishes
   that segment and gives the model time to answer. Listen for a spoken
   reply addressing the synthetic request. Check that the UI leaves the
   project list alone with all tools on **Never**. If the model claims
   it changed something, verify the actual Build state.
7. For the [permission checks](AUTHORING.md#permissions-in-a-disposable-project),
   create an empty folder at `$VOICE_TRIAL/run/home/projects/Orchard`.
   Open the fixture device's Projects page and add a project with that
   folder as its source. If the page opens the **New environment** wizard,
   choose the folder and click **Use environment**. Use **Orchard** as the
   project name. Stop voice and close the Chromium window before replacing its WAV
   with the permission request. Reopen it with the same browser command,
   using the profile whose certificate you already imported. Use a separate
   device test for physical mic timing or a late Bluetooth microphone.

## Clean up

Press **Stop** and close the trial Chromium window. Stop the listener and any
chat server you started for the trial with Ctrl+C in their terminals. Use
Ctrl+C in the fixture terminal to stop both the local app and bridge. Remove
only the scratch directory you created for this procedure after its processes
have exited. It contains the registration, pairing credentials, test database,
browser profile and synthetic recordings. Keep any models you supplied in
their own directories. Share results without sharing the scratch files or
the fixture's `runtime.json`.

```sh
case "$VOICE_TRIAL" in
  /tmp/build-voice.??????) rm -r -- "$VOICE_TRIAL" ;;
esac
```
