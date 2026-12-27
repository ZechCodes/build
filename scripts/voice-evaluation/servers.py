"""The isolated local servers behind the made-up account."""

from contextlib import ExitStack
import json
from pathlib import Path
import shutil
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge-http-qualification"))

import run  # noqa: E402
from voice import write_voice_config  # noqa: E402

from bridge_api import REPO, BridgeApi  # noqa: E402

HERE = Path(__file__).resolve().parent
# No other command an agent could be is on it, so nothing here reaches a real model.
SYSTEM_PATH = "/usr/bin:/bin"
# Linux ends the command when the thread that started it ends, however that happens. So only the main thread may start one.
ENDS_WITH_THE_SUITE = ("setpriv", "--pdeathsig", "TERM")


def launch(stack, command, **where):
    return run.launch(stack, [*ENDS_WITH_THE_SUITE, *command], **where)


class Bridge:
    """One device of the account: its files, its address and its process."""

    def __init__(self, servers, device, port):
        self.name = device["name"]
        self.id = device["id"]
        self.identity = device["identity"]
        self.port = port
        self.origin = f"https://127.0.0.1:{port}"
        self.servers = servers
        self.home = servers.run_dir / self.id
        self.starts = 0
        self.process = None

    def prepare(self, model_port):
        for name in ("projects", "tmp", "agents"):
            (self.home / name).mkdir(parents=True)
        identity = self.home / "identity.json"
        identity.touch(mode=0o600)
        identity.write_text(json.dumps(self.identity))
        write_voice_config(self.home, model_port)

    def environment(self):
        servers = self.servers
        fixture = {"runDir": str(servers.run_dir), "caFile": str(servers.ca), "hostedOrigin": servers.issuer,
                   "identityFile": str(self.home / "identity.json"), "projectsDir": str(self.home / "projects"),
                   "bridgeOrigin": self.origin}
        home = {"HOME": str(self.home), "TMPDIR": str(self.home / "tmp"),
                "XDG_CONFIG_HOME": str(self.home / ".config"), "XDG_CACHE_HOME": str(self.home / ".cache"),
                "XDG_DATA_HOME": str(self.home / ".local/share"), "XDG_STATE_HOME": str(self.home / ".local/state")}
        return {**run.bridge_environment({**servers.env, **home}, fixture, self.port),
                "BRIDGE_QA_AGENT": "0", "BRIDGE_RELAY_URL": f"ws://127.0.0.1:{servers.closed_port}",
                "VOICE_EVALUATION_AGENTS": str(self.home / "agents")}

    def start(self):
        self.starts += 1
        log = self.servers.run_dir / f"bridge-{self.port}-{self.starts}.log"
        self.process = launch(self.servers.stack, [self.servers.binary, "serve"],
                              env=self.environment(), cwd=self.home, log=log)
        run.wait_ready(self.process, self.origin + "/.well-known/build-bridge", self.servers.ca, log)

    def stop(self):
        run.stop_process(self.process)

    def api(self):
        return BridgeApi(self.servers.checkout, self.servers.issuer, self.origin, self.servers.account["accessToken"], self.servers.ca)


class Servers:
    """The sign-in server and one bridge per device, all on loopback ports."""

    def __init__(self, checkout, run_dir, binary, device_names, ports):
        self.checkout = checkout
        self.run_dir = run_dir
        self.binary = binary
        self.device_names = device_names
        issuer_port, self.model_port, self.closed_port, *self.bridge_ports = ports
        self.issuer_port = issuer_port
        self.issuer = f"https://localhost:{issuer_port}"
        self.ca = run_dir / "ca.pem"
        self.stack = ExitStack()

    def __enter__(self):
        self.stack.__enter__()
        try:
            self.start()
        except BaseException:
            self.stack.__exit__(*sys.exc_info())
            raise
        return self

    def __exit__(self, *failure):
        return self.stack.__exit__(*failure)

    def start(self):
        for name in ("home", "tmp", "empty-ca-dir", "bin"):
            (self.run_dir / name).mkdir(parents=True)
        shutil.copy(HERE / "stub_agent.py", self.run_dir / "bin/claude")
        (self.run_dir / "bin/claude").chmod(0o755)
        self.env = {**run.base_environment(self.run_dir), "PATH": f"{self.run_dir / 'bin'}:{SYSTEM_PATH}"}
        command = [sys.executable, HERE / "issuer.py", "--repo", self.checkout, "--run-dir", self.run_dir,
                   "--port", self.issuer_port, *(f"--device={name}" for name in self.device_names)]
        prepare = [*command[:2], "prepare", *command[2:]]
        run.run_logged([*ENDS_WITH_THE_SUITE, *prepare], env=self.env, cwd=REPO, log=self.run_dir / "prepare.log")
        self.account = json.loads((self.run_dir / "account.json").read_text())
        log = self.run_dir / "issuer.log"
        issuer = launch(self.stack, [*command[:2], "serve", *command[2:]], env=self.env, cwd=REPO, log=log)
        run.wait_ready(issuer, self.issuer + "/auth/dummy/login", self.ca, log)
        self.bridges = [Bridge(self, *pair) for pair in zip(self.account["devices"], self.bridge_ports)]
        for bridge in self.bridges:
            bridge.prepare(self.model_port)
            bridge.start()
