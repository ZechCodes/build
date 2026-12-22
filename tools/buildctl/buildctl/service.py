"""Service lifecycle boundary. A launchd implementation can share this protocol."""

from dataclasses import dataclass
from pathlib import Path
import hashlib
import json
import os
import re
import sys
from tempfile import NamedTemporaryFile
from typing import Protocol

from .runtime import BuildctlError, RUNTIME_LAUNCHER_WARNING, diagnostic_tail


def worker_failure_message(stdout):
    try:
        message = json.loads(stdout)
    except ValueError:
        return None
    return message if isinstance(message, str) else None


@dataclass(frozen=True)
class Process:
    pid: int
    executable: str
    sha256: str


class ServiceManager(Protocol):
    def run_deployment(self, command: str, ref: str | None) -> dict: ...
    def state(self) -> str: ...
    def process(self) -> Process | None: ...
    def invocation(self) -> str | None: ...
    def prepare_install(self) -> None: ...
    def reload(self) -> None: ...
    def stop(self) -> None: ...
    def stop_for_restart(self) -> None: ...
    def start(self) -> None: ...


class Systemd:
    def __init__(self, env, runner, *, proc_root=Path("/proc")):
        self.env = env
        self.runner = runner
        self.proc_root = proc_root

    def run_deployment(self, command, ref):
        # A service belongs to the user manager, outside the bridge's agent
        # scopes. The waiter can die at stop without taking the worker with it.
        self.env.require_mutation()
        args = [
            "systemd-run", "--user", "--wait", "--collect", "--quiet",
            "--service-type=exec", "--expand-environment=no", "--pipe",
            "--setenv=PATH", f"--setenv=HOME={self.env.home}",
            *(f"--setenv={key}" for key in ("CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN")
              if key in os.environ),
            "--", sys.executable, "-I", "-m", "buildctl.worker",
            "--env", self.env.name, "bridge", command,
        ]
        if ref is not None:
            args.extend(["--", ref])
        result = self.runner.run_service(args)
        warning = f"buildctl: {RUNTIME_LAUNCHER_WARNING}"
        known_warning = result.stderr == f"{warning}\n".encode()
        if known_warning:
            print(warning, file=sys.stderr)
        if result.returncode:
            # Handled failures carry a JSON string on stdout, with at most
            # the fixed launcher warning on stderr. Tracebacks use stderr.
            if not result.stderr or known_warning:
                failure = worker_failure_message(result.stdout)
                if failure is not None:
                    raise BuildctlError(failure)
            detail = diagnostic_tail(
                result.stderr, state_roots=(self.env.state_root, *self.env.other_roots)
            )
            message = (
                f"systemd-run bridge {command} failed (exit {result.returncode}); "
                "check the systemd user manager and bridge status/logs"
            )
            raise BuildctlError(f"{message}\n{detail}" if detail else message)
        try:
            return json.loads(result.stdout)
        except ValueError as error:
            raise BuildctlError("missing deployment result; check bridge status") from error

    def command(self, *args, check=True):
        return self.runner.run(
            ["systemctl", "--user", *args, self.env.service], check=check
        )

    def state(self):
        return self.command("is-active", check=False).stdout.strip() or "unknown"

    def process(self):
        value = self.command(
            "show", "--property=MainPID", "--value", check=False
        ).stdout.strip()
        if not value.isdigit() or int(value) == 0:
            return None
        path = self.proc_root / value / "exe"
        try:
            with path.open("rb") as stream:
                executable = os.readlink(f"/proc/self/fd/{stream.fileno()}")
                sha = hashlib.file_digest(stream, "sha256").hexdigest()
                return Process(int(value), executable, sha)
        except OSError:
            return None

    def prepare_install(self):
        self.env.require_mutation()
        unit = self.env.home / ".config/systemd/user" / self.env.service
        if unit.resolve() != unit:
            raise BuildctlError(
                "systemd unit path uses a symlink; refusing installation"
            )

    def reload(self):
        self.env.require_mutation()
        self.runner.run(["systemctl", "--user", "daemon-reload"])

    def stop(self):
        self.env.require_mutation()
        self.command("stop")

    def invocation(self):
        value = self.command(
            "show", "--property=InvocationID", "--value", check=False
        ).stdout.strip()
        if re.fullmatch(r"[0-9a-f]{32}", value) and value != "0" * 32:
            return value
        return None

    def stop_for_restart(self):
        self.env.require_mutation()
        invocation = self.invocation()
        if invocation is None:
            self.stop()
            return
        directory = self.env.path(self.env.state_root / "tasks")
        marker = self.env.path(directory / "http-endpoint.restart")
        directory.mkdir(exist_ok=True, mode=0o700)
        with NamedTemporaryFile(mode="w", dir=directory, prefix=".restart-", delete=False) as stream:
            temporary = Path(stream.name)
        try:
            temporary.write_text(invocation + "\n")
            os.replace(temporary, marker)
            self.stop()
        finally:
            temporary.unlink(missing_ok=True)
            marker.unlink(missing_ok=True)

    def start(self):
        self.env.require_mutation()
        self.command("start")


def service_manager(env, runner):
    if sys.platform == "linux" and env.service_manager == "systemd":
        return Systemd(env, runner)
    raise BuildctlError(
        "only Linux/systemd is implemented; launchd can implement ServiceManager later"
    )
