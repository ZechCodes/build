"""Verified bridge deployment, with all managed data inside an environment root."""

from collections import deque
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time

from .http_settings import saved_http_status
from .migrate import migration_lock
from .registry import clean_environment, full_sha
from .runtime import (
    BuildctlError,
    LogRedactor,
    RUNTIME_LAUNCHER_WARNING,
    decode_diagnostic_stderr,
    diagnostic_location_spans,
    digest,
    display_redacted_tail,
    redact,
    redact_diagnostic_spans,
    replace_undecodable,
)
from .service import service_manager


CANDIDATE_FILE = "buildctl-candidate"
PENDING_FILE = "buildctl-pending"
BRIDGE_CARGO_BUILD = ["cargo", "build", "--release", "--locked", "--bin", "build-bridge"]
# Runs under the heavy-build lock: build in the gated target, then copy the
# binary out before the lock is released.
GATED_BUILD_SCRIPT = (
    "cargo build --release --locked --bin build-bridge && "
    'mkdir -p -- "$(dirname -- "$1")" && '
    'cp -- "$BUILD_HEAVY_CARGO_TARGET_DIR/release/build-bridge" "$1"'
)


def heavy_build_policy(home, environ):
    """The policy path scripts/heavy-build.sh reads, resolved the same way."""
    if environ.get("BUILD_HEAVY_POLICY"):
        return Path(environ["BUILD_HEAVY_POLICY"])
    config = environ.get("XDG_CONFIG_HOME") or str(home / ".config")
    return Path(config) / "build/heavy-build.conf"


def heavy_build_diagnostic_roots(policy):
    """Read the gate's last literal HEAVY_ROOT entry for stderr masking."""
    try:
        if not policy.is_file():
            return ()
        roots = re.findall(rb"(?m)^[ \t\v\f\r]*HEAVY_ROOT=(.*)$", policy.read_bytes())
    except OSError:
        return ()
    root = roots[-1].rstrip(b"/") if roots else b""
    if not root.startswith(b"/") or b"\0" in root:
        return ()
    root = os.fsdecode(root)
    try:
        resolved = Path(root).resolve(strict=True)
    except (OSError, RuntimeError):
        return (root,)
    return (root,) if resolved == Path("/") else (root, resolved)


# Bridge install-gate reasons for which pairing or approval can help.
PAIRING_INSTALL_REFUSALS = (
    "not installing: this device is not paired to an account",
    "not installing: this device's pairing is waiting for approval",
    "not installing: pairing is registered but not approved yet",
    "not installing: this machine's earlier pairing is no longer valid:",
    "not installing: the api reports this device approved but owned by no account",
)
INSTALL_FAILURE_PREFIXES = ("not installing: ", "install failed: ", "install-service supports ")
# Only these fixed phrases may be recovered from an ambiguous credential span.
RECOVERABLE_INSTALL_REASONS = (
    "install failed: cannot write service unit",
    "install failed: Permission denied (os error 13)",
    "install failed: No space left on device (os error 28)",
    "install failed: Read-only file system (os error 30)",
    "not installing: could not load identity",
    "not installing: could not confirm this device's pairing with the api",
    *PAIRING_INSTALL_REFUSALS,
)

def recoverable_install_reason_span(stderr):
    """Identify fixed failure text in the final nonblank line."""
    trimmed = stderr.rstrip()
    last_line = trimmed.splitlines()[-1] if trimmed else ""
    start = len(trimmed) - len(last_line)
    for reason in RECOVERABLE_INSTALL_REASONS:
        if last_line == reason:
            return start, len(stderr)
        if last_line.startswith(f"{reason} "):
            return start, start + len(reason) + 1
    return len(stderr), len(stderr)


def install_diagnostics(stderr: bytes, *, state_roots=()) -> tuple[str, bool]:
    text, inherited_spans = decode_diagnostic_stderr(stderr)
    # The last installer failure determines the hint, even outside the display tail.
    reason = next(
        (line for line in reversed(text.splitlines()) if line.startswith(INSTALL_FAILURE_PREFIXES)),
        "",
    )
    redacted = redact_diagnostic_spans(
        text, diagnostic_location_spans(text, state_roots=state_roots), inherited_spans,
        recoverable_reason=recoverable_install_reason_span(text),
    )
    detail = display_redacted_tail(text, redacted)
    return replace_undecodable(detail), reason.startswith(PAIRING_INSTALL_REFUSALS)


@contextmanager
def management_lock(env):
    env.require_mutation()
    # Refuse invalid device settings before creating locks or state.
    env.http_settings()
    env.opencode_settings()
    env.pi_settings()
    root = env.path(env.state_root)
    with migration_lock(root):
        with environment_lock(env, root):
            yield


@contextmanager
def environment_lock(env, root):
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = env.path(root / "buildctl.lock")
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise BuildctlError(
                "another buildctl bridge operation is running"
            ) from error
        yield
    finally:
        os.close(descriptor)


def atomic_write(env, path, text):
    env.path(path)
    with tempfile.NamedTemporaryFile(
        mode="w", dir=env.state_root, prefix=".buildctl-", delete=False
    ) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


class LogCursor:
    def __init__(self, env):
        self.env = env
        self.positions = {path: self.position(path) for path in self.files()}

    def files(self):
        return [
            self.env.path(self.env.logs_dir / name)
            for name in ("bridge.log", "bridge.err.log")
        ]

    @staticmethod
    def position(path):
        try:
            stat = path.stat()
            return stat.st_ino, stat.st_size
        except FileNotFoundError:
            return 0, 0

    def evidence(self, pid, invocation):
        relay = False
        mode = None
        marker = re.compile(rb"bridge transport: (\d+) ([0-9a-fA-F]{32}) ([a-z-]+)")
        for path in self.files():
            for line in self.lines_since_start(path):
                relay |= b"relay: authenticated" in line
                match = marker.fullmatch(line.strip())
                if not match or int(match[1]) != pid:
                    continue
                if invocation is None or match[2].decode() != invocation:
                    mode = "checking"
                else:
                    mode = match[3].decode()
        if mode in {"hosted-ready", "personal-ready"}:
            return {"transport": mode}
        if relay and mode in {None, "webrtc"}:
            return {"relay": "authenticated"}
        return None

    def lines_since_start(self, path):
        try:
            stream = path.open("rb")
        except FileNotFoundError:
            return
        with stream:
            stat = os.fstat(stream.fileno())
            old_inode, offset = self.positions[path]
            if stat.st_ino != old_inode or stat.st_size < offset:
                offset = 0
            stream.seek(offset)
            yield from stream


class Bridge:
    def __init__(
        self, env, runner, repo, *, service=None, verify_timeout=60, poll_interval=1
    ):
        self.env, self.runner, self.repo = env, runner, repo
        self.service = service or service_manager(env, runner)
        self.verify_timeout, self.poll_interval = verify_timeout, poll_interval

    def records(self):
        path = self.env.path(self.env.state_root / "buildctl.json")
        if not path.exists():
            return {"current": None, "previous": None}
        try:
            data = json.loads(path.read_text())
            record = {key: data.get(key) for key in ("current", "previous")}
        except (ValueError, AttributeError) as error:
            raise BuildctlError("invalid buildctl record") from error
        if any(value is not None and not full_sha(value) for value in record.values()):
            raise BuildctlError("invalid commit in buildctl record")
        return record

    def binary(self, sha):
        if not full_sha(sha):
            raise BuildctlError("invalid staged commit")
        path = self.env.path(self.env.binary_dir / sha / "build-bridge")
        if not path.is_file() or not os.access(path, os.X_OK):
            raise BuildctlError("no staged binary; deploy a build first")
        return path

    def deploy(self, ref=None):
        with management_lock(self.env):
            self.records()  # Refuse corrupt records before building or changing the unit.
            sha = self.resolve(ref or f"origin/{self.env.branch}")
            self.build(sha)
            return self.activate(sha)

    def resolve(self, ref):
        result = self.runner.run(
            [
                "git",
                "-C",
                str(self.repo),
                "rev-parse",
                "--verify",
                "--end-of-options",
                ref + "^{commit}",
            ]
        )
        sha = result.stdout.strip()
        if not full_sha(sha):
            raise BuildctlError("ref did not resolve to a full commit")
        result = self.runner.run(
            [
                "git",
                "-C",
                str(self.repo),
                "merge-base",
                "--is-ancestor",
                self.env.minimum_bridge_commit,
                sha,
            ],
            check=False,
        )
        if result.returncode:
            raise BuildctlError(
                "ref predates required dev channel isolation; use a newer commit"
            )
        return sha

    def build(self, sha):
        self.env.require_mutation()
        destination = self.env.path(self.env.binary_dir / sha / "build-bridge")
        if destination.exists():
            self.binary(sha)
            return
        with tempfile.TemporaryDirectory(
            prefix=".buildctl-build-", dir=self.env.state_root
        ) as temporary:
            root = self.env.path(Path(temporary))
            source = root / "source"
            binary = root / "target/release/build-bridge"
            command, child_env = self.cargo_command(binary)
            diagnostic_roots = (self.env.state_root, *self.env.other_roots)
            diagnostic_heavy_roots = ()
            if policy := child_env.get("BUILD_HEAVY_POLICY"):
                policy = Path(policy)
                diagnostic_roots += (policy,)
                diagnostic_heavy_roots = heavy_build_diagnostic_roots(policy)
            try:
                self.runner.run(
                    [
                        "git",
                        "-C",
                        str(self.repo),
                        "worktree",
                        "add",
                        "--detach",
                        str(source),
                        sha,
                    ]
                )
                self.runner.run(
                    command,
                    cwd=source / "bridge",
                    env=child_env,
                    diagnostics=True,
                    diagnostic_roots=diagnostic_roots,
                    diagnostic_heavy_roots=diagnostic_heavy_roots,
                )
                self.stage(binary, destination)
            finally:
                self.runner.run(
                    [
                        "git",
                        "-C",
                        str(self.repo),
                        "worktree",
                        "remove",
                        "--force",
                        str(source),
                    ],
                    check=False,
                )

    def cargo_command(self, binary):
        """Build directly, or through the operator checkout's heavy-build gate.

        The gate comes from self.repo, never from the ref being built, so
        refs that predate the gate are confined the same way.
        """
        child_env = clean_environment(os.environ)
        policy = heavy_build_policy(self.env.home, child_env)
        if not policy.exists():
            child_env["CARGO_TARGET_DIR"] = str(binary.parents[1])
            return ["nice", "-n", "10", *BRIDGE_CARGO_BUILD], child_env
        gate = self.repo / "scripts/heavy-build.sh"
        if not gate.is_file():
            raise BuildctlError(
                "this machine has a heavy-build policy but scripts/heavy-build.sh is missing. "
                "Deploy from a checkout that has the gate."
            )
        child_env.pop("CARGO_TARGET_DIR", None)
        child_env["BUILD_HEAVY_POLICY"] = str(policy)
        child_env["BUILD_HEAVY_CHECKOUT_KEY"] = f"buildctl/{self.env.name}"
        command = ["sh", str(gate), "sh", "-c", GATED_BUILD_SCRIPT, "sh", str(binary)]
        return command, child_env

    def stage(self, source, destination):
        self.env.require_mutation()
        self.env.path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.NamedTemporaryFile(
            dir=destination.parent, prefix=".stage-", delete=False
        ) as stream:
            temporary = Path(stream.name)
        try:
            shutil.copyfile(source, temporary)
            temporary.chmod(0o700)
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)

    def activate(self, sha, *, install_runtime=True):
        self.env.require_mutation()
        child_env = self.env.bridge_env(os.environ)
        record = self.records()
        binary = self.binary(sha)
        expected = digest(binary)
        pending = self.env.path(self.env.state_root / PENDING_FILE)
        candidate = self.env.path(self.env.state_root / CANDIDATE_FILE)
        # Recovery can set the candidate to the same SHA as the verified record.
        # Mark the attempt first so that candidate updates cannot hide it.
        atomic_write(self.env, pending, sha + "\n")
        atomic_write(self.env, candidate, sha + "\n")
        if install_runtime:
            self.install_runtime(binary, child_env)
        self.service.prepare_install()
        self.install_service(binary, child_env)
        self.service.reload()
        self.service.stop_for_restart()
        cursor = LogCursor(self.env)  # The old process is stopped before the baseline.
        self.service.start()
        evidence = self.verify(expected, cursor)
        if sha != record["current"]:
            record = {"current": sha, "previous": record["current"]}
        atomic_write(
            self.env, self.env.state_root / "buildctl.json", json.dumps(record) + "\n"
        )
        pending.unlink()
        return {**record, "environment": self.env.name, **evidence}

    def install_service(self, binary, child_env):
        result = self.runner.capture(
            [str(binary), "install-service", "--skip-linger"], env=child_env, text=False
        )
        if not result.returncode:
            return

        detail, needs_pairing = install_diagnostics(
            result.stderr, state_roots=(self.env.state_root, *self.env.other_roots)
        )
        message = [f"install failed (exit {result.returncode})"]
        if detail.strip():
            message.append(detail)
        if needs_pairing:
            message.append("If unpaired, run bridge pair, approve on dev, then bridge deploy again")
        raise BuildctlError("\n".join(message))

    def install_runtime(self, binary, child_env):
        result = self.runner.run(
            [str(binary), "install-runtime-launcher"], env=child_env, check=False
        )
        unsupported = result.returncode == 2 and result.stderr.startswith(
            "unknown command: install-runtime-launcher\nusage: build-bridge "
        )
        if result.returncode and not unsupported:
            raise BuildctlError("runtime launcher installation failed")
        if not result.returncode and result.stderr.splitlines()[:1] == [RUNTIME_LAUNCHER_WARNING]:
            print("buildctl: " + RUNTIME_LAUNCHER_WARNING, file=sys.stderr)

    def verify(self, expected, cursor):
        deadline = time.monotonic() + self.verify_timeout
        while True:
            process = self.service.process()
            if self.service.state() == "active" and process and process.sha256 == expected:
                evidence = cursor.evidence(process.pid, self.service.invocation())
                if evidence:
                    return evidence
            if time.monotonic() >= deadline:
                raise BuildctlError(
                    "verification failed; records unchanged; inspect bridge status/logs and redeploy or rollback"
                )
            time.sleep(self.poll_interval)

    def rollback(self):
        with management_lock(self.env):
            record = self.records()
            current = record["current"]
            if current is None:
                raise BuildctlError("no verified build; deploy a build first")
            target = current if self.activation_pending(current) else record["previous"]
            if target is None:
                raise BuildctlError("no previous verified build")
            # Historical staged binaries can predate the runtime command. Their
            # existing launcher, if any, stays beside that exact staged binary.
            return self.activate(target, install_runtime=False)

    def activation_pending(self, current):
        # Older deployments wrote only the candidate before stopping.
        pending = self.env.path(self.env.state_root / PENDING_FILE)
        return pending.exists() or self.candidate() not in (None, current)

    def candidate(self):
        path = self.env.path(self.env.state_root / CANDIDATE_FILE)
        return path.read_text().strip() if path.exists() else None

    def pair(self):
        with management_lock(self.env):
            sha = self.candidate()
            if sha is None:
                sha = self.records()["current"]
            return self.runner.pair(
                self.binary(sha),
                env=self.env.bridge_env(os.environ),
                approve_url=self.env.web_url.rstrip("/") + "/app/#/pair",
            )

    def http_status(self):
        saved = saved_http_status(self.env)
        if saved is not None:
            return saved
        try:
            http = self.env.http_settings()
        except BuildctlError as error:
            return {"configured": False, "error": str(error)}
        http_status = {"configured": bool(http)}
        if http:
            http_status.update(
                origin=http["BRIDGE_HTTP_ORIGIN"], bind=http["BRIDGE_HTTP_BIND"]
            )
        return http_status

    def status(self):
        record = self.records()
        process = self.service.process()
        running = self.running_status(process)
        identity = self.env.path(self.env.state_root / "identity.json")
        return {
            "environment": self.env.name,
            "unit": self.env.service,
            "state": self.service.state(),
            **record,
            "activation_pending": self.activation_pending(record["current"]),
            "running": running,
            "paired": identity.is_file(),
            "http": self.http_status(),
            "relay": self.relay_lines(),
        }

    def running_status(self, process):
        if not process:
            return None
        result = {
            "pid": process.pid,
            "executable": process.executable,
            "sha256": process.sha256,
            "managed": False,
            "commit": None,
        }
        path = Path(process.executable)
        if path.parent.parent == self.env.binary_dir and full_sha(path.parent.name):
            binary = self.binary(path.parent.name)
            if digest(binary) == process.sha256:
                result.update(managed=True, commit=path.parent.name)
        return result

    def relay_lines(self):
        result = []
        for name in ("bridge.log", "bridge.err.log"):
            path = self.env.path(self.env.logs_dir / name)
            if path.exists():
                with path.open(errors="replace") as stream:
                    result.extend(
                        redact(line.rstrip())
                        for line in deque(stream, maxlen=100)
                        if "relay:" in line
                    )
        return result[-10:]

    @staticmethod
    def safe_log_lines(stream):
        redactor = LogRedactor()
        for line in stream:
            safe = redactor.line(line)
            if safe is not None:
                yield safe

    def log_lines(self):
        for name in ("bridge.log", "bridge.err.log"):
            path = self.env.path(self.env.logs_dir / name)
            if path.exists():
                with path.open(errors="replace") as stream:
                    yield from deque(self.safe_log_lines(stream), maxlen=50)

    def logs(self, follow=False):
        for line in self.log_lines():
            print(line, flush=True)
        if follow:
            self.follow_logs()

    def follow_logs(self):
        cursor = LogCursor(self.env)
        redactors = {}
        for path in cursor.files():
            redactors[path] = LogRedactor()
            if path.exists():
                with path.open(errors="replace") as stream:
                    for line in stream:
                        redactors[path].line(line)
                    cursor.positions[path] = (path.stat().st_ino, stream.tell())
        while True:
            time.sleep(0.5)
            for path in cursor.files():
                self.print_appended(path, cursor, redactors)

    @staticmethod
    def print_appended(path, cursor, redactors):
        inode, size = cursor.position(path)
        previous_inode, offset = cursor.positions[path]
        if not inode:
            return
        if inode != previous_inode or size < offset:
            offset = 0
            redactors[path] = LogRedactor()
        with path.open(errors="replace") as stream:
            stream.seek(offset)
            for line in stream:
                safe = redactors[path].line(line)
                if safe is not None:
                    print(safe, flush=True)
            cursor.positions[path] = (inode, stream.tell())

    def prune(self, keep=3):
        if keep < 0:
            raise BuildctlError("keep count must be non-negative")
        with management_lock(self.env):
            directory = self.env.path(self.env.binary_dir)
            if not directory.exists():
                return {"removed": []}
            record = self.records()
            paths = [
                self.env.path(path)
                for path in directory.iterdir()
                if full_sha(path.name)
            ]
            paths.sort(key=lambda path: path.stat().st_mtime, reverse=True)
            protected = {record["current"], record["previous"]}
            process = self.service.process()
            if process:
                protected.add(Path(process.executable).parent.name)
            removed = []
            for path in paths[keep:]:
                if path.name not in protected:
                    shutil.rmtree(path)
                    removed.append(path.name)
            return {"removed": removed}
