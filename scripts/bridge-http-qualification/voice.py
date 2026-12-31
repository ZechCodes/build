"""Run the built app's voice agent in Chromium against a real cargo-built bridge.

`--transport webrtc` puts a real relay between them instead of the bridge's
HTTPS listener, which is then off. `--electron` drives the desktop app instead of
Chromium on the X display in `DISPLAY`.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

import run
from voice_provider import write_recording

MODEL = "EdgeIn-Omni-2B-INT8"
BUILD_SERVICE = "Build speech fixture"
DRIVER_SECONDS = 240
# The relay a default SPA build dials, and the only one app.dev.yaml's CSP allows.
RELAY_PORT = 18090


def parse_arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--scratch-root", type=Path, required=True)
    parser.add_argument("--issuer-port", type=int, default=18486)
    parser.add_argument("--bridge-port", type=int, default=19486)
    parser.add_argument("--provider-port", type=int, default=18686)
    parser.add_argument("--adapter", choices=("edgeinstant", "build"), default="edgeinstant")
    parser.add_argument("--permissions", action="store_true", help="exercise Build v1 permissions with a synthetic service")
    parser.add_argument("--transport", choices=sorted(TRANSPORTS), default="https")
    parser.add_argument("--electron", type=Path, help="the desktop lock's Electron executable")
    args = parser.parse_args()
    if args.permissions and args.adapter != "build":
        parser.error("--permissions requires --adapter build")
    if args.electron and args.transport != "webrtc" and args.adapter != "build":
        parser.error("the desktop app's HTTPS voice has its own check: fixture.py --client electron-voice")
    args.transport = TRANSPORTS[args.transport]
    args.scratch_root = args.scratch_root.resolve()
    args.ports = [args.issuer_port, args.bridge_port, args.provider_port, *args.transport.ports]
    if not all(1024 <= port <= 65535 and port not in (18611, 18612) for port in args.ports):
        parser.error("ports must be unprivileged loopback ports")
    run.SCRATCH = args.scratch_root
    try:
        args.binary = run.qualification_binary(os.environ.get("BUILD_HTTP_QUALIFICATION_BINARY"))
        args.transport.check(args.binary)
        args.client = desktop_client(args.electron) if args.electron else {}
        run.ensure_free_ports(args.ports)
    except (ValueError, OSError) as error:
        parser.error(str(error))
    return args


def desktop_client(electron):
    """What the driver needs to open the desktop app on this display."""
    display = {name: os.environ[name] for name in ("DISPLAY", "XAUTHORITY") if name in os.environ}
    return {"VOICE_ELECTRON": str(electron.resolve(strict=True)), **display}


def private_voice_state(home):
    directory = home
    for name in (".local", "state", "build-dev"):
        directory = directory / name
        directory.mkdir(mode=0o700, exist_ok=True)
    return directory


def write_voice_config(home, port):
    """The operator's opt-in, where the dev bridge reads it once at startup."""
    path = private_voice_state(home) / "voice.json"
    path.touch(mode=0o600)
    path.write_text(json.dumps({"enabled": True, "adapter": "edgeinstant", "model": MODEL, "port": port}))


def write_build_service(home, port):
    directory = private_voice_state(home) / "voice.d"
    directory.mkdir(mode=0o700, exist_ok=True)
    path = directory / "speech-fixture.tmp"
    path.touch(mode=0o600)
    path.write_text(json.dumps({"version": 1, "name": BUILD_SERVICE, "adapter": "build", "port": port}))
    path.replace(directory / "speech-fixture.json")


class Https:
    """The app reaches the bridge's own HTTPS listener."""

    name = "https"
    ports = ()

    def check(self, binary):
        pass

    def start_services(self, stack, args, fixture, env):
        pass

    def bridge_environment(self, env):
        return env

    def wait_ready(self, process, fixture, log):
        run.wait_ready(process, fixture["bridgeOrigin"] + "/.well-known/build-bridge", fixture["caFile"], log)


class WebRtc:
    """The app and the bridge meet at a real relay and then talk peer to peer."""

    name = "webrtc"
    ports = (RELAY_PORT,)

    def check(self, binary):
        binary.with_name("relay").resolve(strict=True)

    def start_services(self, stack, args, fixture, env):
        run_dir = Path(fixture["runDir"])
        log = run_dir / "relay.log"
        relay = run.launch(stack, [args.binary.with_name("relay")], cwd=run_dir, log=log, env={
            **env, "RELAY_PORT": str(RELAY_PORT), "API_INTERNAL_URL": fixture["hostedOrigin"],
            "SSL_CERT_FILE": fixture["caFile"], "SSL_CERT_DIR": str(run_dir / "empty-ca-dir")})
        wait_for(relay, lambda: "RELAY_LISTENING" in log.read_text(), time.monotonic() + 30, log)

    def bridge_environment(self, env):
        return {**env, "BRIDGE_HTTP_ENABLED": "false", "BRIDGE_RELAY_URL": f"ws://localhost:{RELAY_PORT}"}

    def wait_ready(self, process, fixture, log):
        wait_for(process, lambda: "relay: authenticated" in log.read_text(), time.monotonic() + 30, log)


TRANSPORTS = {transport.name: transport for transport in (Https(), WebRtc())}


class QualifiedBridge:
    """One bridge identity that the runner can start, stop and start again."""

    def __init__(self, stack, args, fixture, env):
        self.stack = stack
        self.command = [args.binary, "serve"]
        self.transport = args.transport
        self.fixture = fixture
        self.env = self.transport.bridge_environment(run.bridge_environment(env, fixture, args.bridge_port))
        if args.permissions:
            # The isolated test writer seeds and counts effects over HTTPS on either
            # run. The WebRTC browser still uses only its peer connection.
            self.env["BRIDGE_HTTP_ENABLED"] = "true"
        if args.adapter == "build" and self.transport.name == "https":
            self.env["BRIDGE_RELAY_URL"] = fixture["hostedOrigin"].replace("https:", "wss:", 1)
        self.run_dir = Path(fixture["runDir"])
        self.process = None

    def start(self, name):
        log = self.run_dir / f"{name}.log"
        self.process = run.launch(self.stack, self.command, env=self.env, cwd=self.run_dir, log=log)
        self.transport.wait_ready(self.process, self.fixture, log)

    def stop(self):
        run.stop_process(self.process)


def wait_for(process, ready, deadline, log):
    while not ready():
        if time.monotonic() > deadline:
            raise TimeoutError(f"The process was not ready in time; see {log}")
        if process.poll() is not None:
            raise RuntimeError(f"The process exited {process.returncode}; see {log}")
        time.sleep(0.1)


def drive_browser(stack, args, fixture_path, fixture, env, bridge):
    """The driver asks for voice once the app has saved that there is none."""
    run_dir = Path(fixture["runDir"])
    log = run_dir / "voice.log"
    enable = run_dir / "enable-voice"
    registered = run_dir / "registered-voice"
    deadline = time.monotonic() + DRIVER_SECONDS
    model = BUILD_SERVICE if args.adapter == "build" else MODEL
    driver = run.launch(stack, ["node", Path(__file__).with_name("voice.mjs")], cwd=args.repo, log=log, env={
        **env, **args.client, "BUILD_HTTP_QUALIFICATION_FIXTURE": str(fixture_path), "VOICE_ENABLE_MARKER": str(enable),
        "VOICE_EVIDENCE": str(run_dir / "provider.jsonl"), "VOICE_RECORDING": str(run_dir / "microphone.wav"),
        "VOICE_MODEL": model, "VOICE_TRANSPORT": args.transport.name, "VOICE_ADAPTER": args.adapter,
        "VOICE_PERMISSIONS": "1" if args.permissions else "", "NODE_EXTRA_CA_CERTS": fixture["caFile"],
        "VOICE_REGISTERED_MARKER": str(registered)})
    wait_for(driver, enable.exists, deadline, log)
    if args.adapter == "build":
        write_build_service(run_dir / "home", args.provider_port)
        registered.touch()
    else:
        bridge.stop()
        write_voice_config(run_dir / "home", args.provider_port)
        bridge.start("bridge-voice")
    try:
        code = driver.wait(timeout=max(1, deadline - time.monotonic()))
    except subprocess.TimeoutExpired as error:
        raise TimeoutError(f"The browser did not finish; see {log}") from error
    print(log.read_text(), end="", flush=True)
    if code:
        raise RuntimeError(f"Voice qualification failed; see {log}")


def main():
    run.install_shutdown_handlers()
    args = parse_arguments()
    args.repo = args.repo.resolve()
    run_dir = Path(tempfile.mkdtemp(prefix="voice-", dir=args.scratch_root))
    print(f"Evidence: {run_dir}", flush=True)
    for name in ["home", "tmp", "empty-ca-dir"]:
        (run_dir / name).mkdir(mode=0o700)
    write_recording(run_dir / "microphone.wav")
    env = run.base_environment(run_dir)
    script_dir = Path(__file__).resolve().parent
    # Voice refuses a bridge on the app's own hostname, so the two differ here.
    fixture_command = [sys.executable, script_dir / "fixture.py", "--repo", args.repo, "--run-dir", run_dir,
        "--scratch-root", args.scratch_root, "--bridge-host", "127.0.0.1", "--issuer-terminal-policy", "off",
        "--issuer-port", args.issuer_port, "--bridge-port", args.bridge_port]
    run.run_logged([*fixture_command, "prepare"], env=env, cwd=args.repo, log=run_dir / "prepare.log")
    fixture_path = run_dir / "runtime.json"
    fixture = json.loads(fixture_path.read_text())
    with ExitStack() as stack:
        issuer_log = run_dir / "issuer.log"
        issuer = run.launch(stack, [*fixture_command, "serve"], env=env, cwd=args.repo, log=issuer_log)
        provider = "voice_build_provider.py" if args.adapter == "build" else "voice_provider.py"
        provider_args = ["--permissions"] if args.permissions else []
        run.launch(stack, [sys.executable, script_dir / provider, "--port", args.provider_port,
            "--evidence", run_dir / "provider.jsonl", *provider_args], env=env, cwd=run_dir, log=run_dir / "provider.log")
        run.wait_ready(issuer, fixture["hostedOrigin"] + "/auth/dummy/login", run_dir / "ca.pem", issuer_log)
        args.transport.start_services(stack, args, fixture, env)
        bridge = QualifiedBridge(stack, args, fixture, env)
        bridge.start("bridge-without-voice")
        drive_browser(stack, args, fixture_path, fixture, env, bridge)
    app = "the desktop app" if args.client else "Chromium"
    print(f"Voice qualification ({args.adapter}) passed over {args.transport.name} in {app}; evidence: {run_dir}", flush=True)


if __name__ == "__main__":
    main()
