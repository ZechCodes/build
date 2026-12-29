"""Exercise private voice logs in Chromium with a disposable Build bridge.

Build the local SPA and bridge first. Run with the Skrift application's locked
Python environment, the SPA's pinned Node, Chromium and certutil. The issuer,
bridge, synthetic voice services and Chromium profile use one temporary folder
and independent loopback ports. The runner removes the folder after each run.
"""

import argparse
import hashlib
import json
import socket
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace

import run
from fixture import private_write
from voice import Https, QualifiedBridge
from voice_provider import write_recording

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
SERVICES = ("debuggable", "speech-only")


def disposable_ports(count):
    with ExitStack() as stack:
        ports = []
        while len(ports) < count:
            listener = stack.enter_context(socket.socket())
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            if port not in (18611, 18612):
                ports.append(port)
        return ports


def register(directory, name, port):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    private_write(directory / f"{name}.json", json.dumps({
        "version": 1, "name": name, "adapter": "build", "port": port,
    }))


def app_digest(assets):
    digest = hashlib.sha256()
    for path in sorted(assets.rglob("*")):
        if path.is_file():
            digest.update(path.relative_to(assets).as_posix().encode() + b"\0")
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def exercise(directory, binary):
    for name in ("home", "tmp", "empty-ca-dir"):
        (directory / name).mkdir(mode=0o700)
    issuer, bridge, *providers = disposable_ports(4)
    voice = SimpleNamespace(binary=binary, transport=Https(), bridge_port=bridge, permissions=False, adapter="build")
    state = directory / "home/.local/state/build-dev"
    state.mkdir(mode=0o700, parents=True)
    for name, port in zip(SERVICES, providers, strict=True):
        register(state / "voice.d", name, port)
    write_recording(directory / "microphone.wav")
    env = {**run.base_environment(directory), "PYTHONDONTWRITEBYTECODE": "1"}
    fixture_command = [sys.executable, HERE / "fixture.py", "--repo", REPO, "--run-dir", directory,
                       "--scratch-root", directory.parent, "--bridge-host", "127.0.0.1", "--issuer-terminal-policy", "off",
                       "--issuer-port", str(issuer), "--bridge-port", str(bridge)]
    run.run_logged([*fixture_command, "prepare"], env=env, cwd=REPO, log=directory / "prepare.log")
    fixture = json.loads((directory / "runtime.json").read_text())
    with ExitStack() as stack:
        issuer_log = directory / "issuer.log"
        issuer_process = run.launch(stack, [*fixture_command, "serve"], cwd=directory, env=env, log=issuer_log)
        for name, port in zip(SERVICES, providers, strict=True):
            run.launch(stack, [sys.executable, HERE / "voice_debug_provider.py", name, str(port)],
                       cwd=directory, env=env, log=directory / f"{name}.log")
        run.wait_ready(issuer_process, fixture["hostedOrigin"] + "/auth/dummy/login", fixture["caFile"], issuer_log)
        QualifiedBridge(stack, voice, fixture, env).start("bridge")
        browser_log = directory / "browser.log"
        browser = run.launch(stack, ["node", HERE / "voice_debug.mjs"], cwd=REPO, log=browser_log,
                             env={**env, "VOICE_DEBUG_RUN": str(directory), "NODE_EXTRA_CA_CERTS": fixture["caFile"]})
        try:
            status = browser.wait(timeout=180)
        finally:
            print(browser_log.read_text(), end="", flush=True)
        if status:
            raise RuntimeError(f"Chromium qualification exited {status}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge-bin", required=True, help="absolute path to the cargo-built build-bridge")
    parser.add_argument("--scratch-root", type=Path, help="parent of the disposable run directory")
    args = parser.parse_args()
    run.install_shutdown_handlers()
    run.SCRATCH = REPO / "bridge"
    try:
        binary = run.qualification_binary(args.bridge_bin)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    assets = REPO / "skriftapp/buildapp/static"
    if not (assets / "index.html").is_file():
        parser.error("build the local SPA first with npm run build from spa/")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    clean = not subprocess.check_output(["git", "status", "--porcelain"], cwd=REPO)
    print(json.dumps({"source": revision, "clean_checkout": clean, "app_sha256": app_digest(assets),
                      "bridge_sha256": hashlib.sha256(binary.read_bytes()).hexdigest()}), flush=True)
    with tempfile.TemporaryDirectory(prefix="voice-debug-", dir=args.scratch_root) as directory:
        exercise(Path(directory), binary)


if __name__ == "__main__":
    main()
