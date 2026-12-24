"""Run the built app's voice agent in Chromium against a real cargo-built bridge."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

import run
from voice_provider import write_recording

MODEL = "EdgeIn-Omni-2B-INT8"
DRIVER_SECONDS = 240


def parse_arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--scratch-root", type=Path, required=True)
    parser.add_argument("--issuer-port", type=int, default=18486)
    parser.add_argument("--bridge-port", type=int, default=19486)
    parser.add_argument("--provider-port", type=int, default=18686)
    args = parser.parse_args()
    args.scratch_root = args.scratch_root.resolve()
    args.ports = [args.issuer_port, args.bridge_port, args.provider_port]
    if not all(1024 <= port <= 65535 for port in args.ports):
        parser.error("ports must be unprivileged loopback ports")
    run.SCRATCH = args.scratch_root
    try:
        args.binary = run.qualification_binary(os.environ.get("BUILD_HTTP_QUALIFICATION_BINARY"))
        run.ensure_free_ports(args.ports)
    except (ValueError, OSError) as error:
        parser.error(str(error))
    return args


def write_voice_config(home, port):
    """The operator's opt-in, where the dev bridge reads it once at startup."""
    state_root = home / ".local/state/build-dev"
    state_root.mkdir(parents=True, exist_ok=True)
    path = state_root / "voice.json"
    path.touch(mode=0o600)
    path.write_text(json.dumps({"enabled": True, "adapter": "edgeinstant", "model": MODEL, "port": port}))


class QualifiedBridge:
    """One bridge identity that the runner can start, stop and start again."""

    def __init__(self, stack, args, fixture, env):
        self.stack = stack
        self.command = [args.binary, "serve"]
        self.env = run.bridge_environment(env, fixture, args.bridge_port)
        self.run_dir = Path(fixture["runDir"])
        self.url = fixture["bridgeOrigin"] + "/.well-known/build-bridge"
        self.process = None

    def start(self, name):
        log = self.run_dir / f"{name}.log"
        self.process = run.launch(self.stack, self.command, env=self.env, cwd=self.run_dir, log=log)
        run.wait_ready(self.process, self.url, self.run_dir / "ca.pem", log)

    def stop(self):
        run.stop_process(self.process)


def wait_for(driver, ready, deadline, log):
    while not ready():
        if time.monotonic() > deadline:
            raise TimeoutError(f"The browser did not finish; see {log}")
        if driver.poll() is not None:
            raise RuntimeError(f"The browser exited {driver.returncode}; see {log}")
        time.sleep(0.1)


def drive_browser(stack, args, fixture_path, fixture, env, bridge):
    """The driver asks for voice once the app has saved that there is none."""
    run_dir = Path(fixture["runDir"])
    log = run_dir / "voice.log"
    enable = run_dir / "enable-voice"
    deadline = time.monotonic() + DRIVER_SECONDS
    driver = run.launch(stack, ["node", Path(__file__).with_name("voice.mjs")], cwd=args.repo, log=log, env={
        **env, "BUILD_HTTP_QUALIFICATION_FIXTURE": str(fixture_path), "VOICE_ENABLE_MARKER": str(enable),
        "VOICE_EVIDENCE": str(run_dir / "provider.jsonl"), "VOICE_RECORDING": str(run_dir / "microphone.wav"),
        "VOICE_MODEL": MODEL})
    wait_for(driver, enable.exists, deadline, log)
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
        (run_dir / name).mkdir()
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
        run.launch(stack, [sys.executable, script_dir / "voice_provider.py", "--port", args.provider_port,
            "--evidence", run_dir / "provider.jsonl"], env=env, cwd=run_dir, log=run_dir / "provider.log")
        run.wait_ready(issuer, fixture["hostedOrigin"] + "/auth/dummy/login", run_dir / "ca.pem", issuer_log)
        bridge = QualifiedBridge(stack, args, fixture, env)
        bridge.start("bridge-without-voice")
        drive_browser(stack, args, fixture_path, fixture, env, bridge)
    print(f"Voice qualification passed; evidence: {run_dir}", flush=True)


if __name__ == "__main__":
    main()
