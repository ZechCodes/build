"""Standalone worker sent to python3 over stdin. stdout is reserved for completion."""
import ctypes
import fcntl
import os
import platform
import re
import select
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager, suppress
from pathlib import Path

stopped = False


def request_stop(signum, frame):
    global stopped
    stopped = True


def check_stop(limit):
    # The coordinator never writes again after the one-line bootstrap.
    # EOF also covers a lost SSH connection or a killed coordinator.
    if stopped or select.select([sys.stdin], [], [], 0)[0]:
        raise InterruptedError("coordinator stopped or disconnected")
    if time.monotonic() >= limit:
        raise TimeoutError("tier timeout")


def supervise():
    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, request_stop)
    if sys.platform == "linux":
        # Cargo started by Vitest calls setsid. Adopt every orphan from this
        # worker, including grandchildren whose immediate parent already quit.
        pr_set_child_subreaper = 36
        if ctypes.CDLL(None).prctl(pr_set_child_subreaper, 1, 0, 0, 0):
            raise RuntimeError("cannot supervise orphaned worker processes")


def reap_exited_orphans(command_pid):
    if sys.platform != "linux":
        return
    # Peek first. Popen owns the command's exit status, even if it exits
    # between a communicate timeout and this check.
    options = os.WEXITED | os.WNOHANG | os.WNOWAIT
    while child := os.waitid(os.P_ALL, 0, options):
        if child.si_pid == command_pid:
            return
        os.waitpid(child.si_pid, os.WNOHANG)


def reap_descendants():
    # Single-threaded worker. Kill only our own unreaped children. Each time
    # one exits its remaining children become ours, regardless of session.
    children = Path(f"/proc/self/task/{os.getpid()}/children")
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if not pid:
            for child in children.read_text().split():
                with suppress(ProcessLookupError):
                    os.kill(int(child), signal.SIGKILL)
            time.sleep(0.02)


def stop_tree(pid):
    # macOS has no child subreaper. Freeze each parent before walking down
    # the tree so it cannot fork between enumeration and shutdown.
    with suppress(ProcessLookupError):
        os.kill(pid, signal.SIGSTOP)
        try:
            table = subprocess.check_output(["ps", "-axo", "pid=,ppid="], text=True)
            for row in table.splitlines():
                child, parent = map(int, row.split())
                if parent == pid:
                    stop_tree(child)
        finally:
            os.kill(pid, signal.SIGKILL)


def command(args, limit, *, capture=False, cleanup=False, **kwargs):
    if not cleanup:
        check_stop(limit)
    output = subprocess.PIPE if capture else sys.stderr
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=output, text=True,
                          start_new_session=True, **kwargs) as process:
        try:
            while True:
                try:
                    value, _ = process.communicate(timeout=0.04)
                    break
                except subprocess.TimeoutExpired:
                    if not cleanup:
                        check_stop(limit)
                    elif time.monotonic() >= limit:
                        raise
                    reap_exited_orphans(process.pid)
        finally:
            if process.poll() is None:
                if sys.platform == "linux":
                    process.kill()
                else:
                    stop_tree(process.pid)
                process.wait()
            if sys.platform == "linux":
                reap_descendants()
        if process.returncode:
            raise RuntimeError(f"{args[0]} exited {process.returncode}")
        return value.strip() if capture else None


def checkout(task, repo, limit):
    sha = task["sha"]
    if "source" in task:
        command(["git", "clone", "-q", "--shared", "--no-checkout", "--no-tags",
                 "--single-branch", task["source"], str(repo)], limit)
    else:
        source = task["host"].get("source", "https://github.com/ZechCodes/build.git")
        command(["git", "init", "-q", str(repo)], limit)
        command(["git", "fetch", "-q", "--no-tags", "--depth=1", "--", source, sha],
                limit, cwd=repo)
    command(["git", "checkout", "-q", "--detach", sha], limit, cwd=repo)
    head = command(["git", "rev-parse", "HEAD"], limit, cwd=repo, capture=True)
    if head != sha or command(["git", "status", "--porcelain"], limit, cwd=repo, capture=True):
        raise RuntimeError("expected a clean checkout of the requested commit")


def tools(job):
    lines = []
    if "node" in job:
        lines.append(f'test "$(node -v)" = {shlex.quote("v" + job["node"])}')
    if "rust" in job:
        lines.append(f'export RUSTUP_TOOLCHAIN={shlex.quote(job["rust"])}')
        lines.append('test "$(rustc --version | cut -d" " -f2)" = "$RUSTUP_TOOLCHAIN"')
    if "uv" in job:
        lines.extend([(f'uv pip install --target "$RUNNER_TEMP/uv" --only-binary :all: '
                      f'--no-deps {shlex.quote("uv==" + job["uv"])}'),
                      'export PATH="$RUNNER_TEMP/uv/bin:$PATH"'])
    return lines


def local_command(step, workers):
    script = step["run"]
    if step["name"] == "Match locked npm":
        # Use a disposable prefix instead of replacing a machine's global npm.
        if not script.startswith("npm install -g npm@"):
            raise ValueError("unknown npm setup")
        return script.replace("npm install -g ", 'npm install -g --prefix "$RUNNER_TEMP/npm" ')
    if step["name"] == "Fonts the layout checks measure in":
        return 'fc-list -q "Liberation Sans" && fc-list -q "Liberation Mono"'
    if step["name"] == "Install ZIP-capable tar for macOS installer fixtures":
        return "command -v bsdtar"
    if script == "npx vitest run":
        return f"{script} --maxWorkers={workers}"
    if "${{" in script or "sudo " in script:
        raise ValueError(f"unhandled GitHub setup in {step['name']}")
    return script


def steps(task):
    job = task["job"]
    lines = ["set -euo pipefail", *tools(job)]
    for step in job["steps"]:
        env = {}
        for key, value in step["env"].items():
            if key == "POSTGRES_CONTAINER" and value == "${{ job.services.postgres.id }}":
                continue  # supplied by the disposable service below
            if not re.fullmatch("[a-zA-Z_][a-zA-Z_0-9]*", key) or "${{" in value:
                raise ValueError(f"unsupported step environment {key}")
            env[key] = value
        script = local_command(step, task["spa_workers"])
        lines.append(shlex.join(["echo", "== " + step["name"]]))
        args = ["env", *(f"{k}={v}" for k, v in env.items()), "bash", "-eo", "pipefail", "-c", script]
        lines.append(f"(cd {shlex.quote(step['cwd'])} && {shlex.join(args)})")
        if step["name"] == "Match locked npm":
            lines.append('export PATH="$RUNNER_TEMP/npm/bin:$PATH"')
    lines.append('touch "$RUNNER_TEMP/completed"')
    return "\n".join(lines)


def start_database(service, name, limit):
    args = ["docker", "run", "--detach", "--rm", "--name", name]
    for key, value in service["env"].items():
        args.extend(["-e", f"{key}={value}"])
    for port in service["ports"]:
        args.extend(["-p", port])
    command([*args, *shlex.split(service["options"]), service["image"]], limit)
    for _ in range(65):
        if command(["docker", "inspect", "-f", "{{.State.Health.Status}}", name],
                   limit, capture=True) == "healthy":
            return
        time.sleep(1)
    raise RuntimeError("disposable postgres did not become healthy")


def policy_path():
    path = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return Path(os.environ.get("BUILD_HEAVY_POLICY", path / "build/heavy-build.conf"))


def cargo_cache():
    parent = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
    return parent / "build/full-tests"


def require_space(path, minimum):
    free = shutil.disk_usage(path).free / (1024 ** 3)
    if free < minimum:
        raise RuntimeError(f"{free:.1f} GiB free at {path}, need {minimum} GiB")


def preflight(host, tiers):
    minimum = host.get("min_free_gib", 5)
    scratch = Path(host.get("scratch", tempfile.gettempdir()))
    rust = any(tiers.values())
    policy = policy_path()
    if policy.exists() and (rust or set(tiers) & {"web", "web-e2e"}):
        values = dict(line.strip().split("=", 1) for line in policy.read_text().splitlines()
                      if "=" in line and not line.lstrip().startswith("#"))
        minimum = max(minimum, int(values["SOURCE_MIN_FREE_GIB"]))
        require_space(values["HEAVY_ROOT"], max(int(values["HEAVY_MIN_FREE_GIB"]),
                                                host.get("min_free_gib", 1)))
    elif rust:
        cache = cargo_cache()
        cache.mkdir(parents=True, exist_ok=True)
        require_space(cache, host.get("min_free_gib", 20))
    require_space(scratch, minimum)


@contextmanager
def workspace(task, limit):
    scratch = task["host"].get("scratch")
    if "rust" not in task["job"]:
        with tempfile.TemporaryDirectory(dir=scratch, prefix="full-tests-") as tmp:
            yield Path(tmp).resolve()
        return

    # Cargo includes the absolute source path in artifact identities even
    # with a fixed target directory. Serialize this tier across commits.
    root = Path(scratch or tempfile.gettempdir()).resolve() / f"full-tests-{os.getuid()}"
    root.mkdir(mode=0o700, exist_ok=True)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError(f"expected private scratch directory {root}")
    work = root / task["tier"]
    with work.with_suffix(".lock").open("a") as lock:
        while True:
            check_stop(limit)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                time.sleep(0.25)
        # A hard stop can bypass the finally block. Only discard this tier's
        # private scratch directory after taking its lock, never the target.
        if work.exists():
            shutil.rmtree(work)
        work.mkdir(mode=0o700)
        try:
            yield work
        finally:
            shutil.rmtree(work)


def run_checks(task, repo, limit):
    job = task["job"]
    name = "full-tests-" + uuid.uuid4().hex
    cleanup = None
    if "postgres" in job:
        os.environ["POSTGRES_CONTAINER"] = name
        cleanup = ["docker", "rm", "-f", name]
    elif task["tier"] == "web-e2e" and "diagnostics" in job:
        os.environ["COMPOSE_PROJECT_NAME"] = name
        cleanup = ["docker", "compose", "-f", "deploy/compose.real.yml", "--profile", "qa",
                   "down", "--volumes", "--remove-orphans", "--rmi", "local"]
    try:
        if "postgres" in job:
            start_database(job["postgres"], name, limit)
        args = ["bash", "-c", steps(task)]
        if policy_path().exists() and (
                "rust" in job or task["tier"] in {"web", "web-e2e"}):
            os.environ["BUILD_HEAVY_CHECKOUT_KEY"] = "full-tests/" + task["tier"]
            args = ["scripts/heavy-build.sh", *args]
        else:
            if "rust" in job:
                os.environ.update(CARGO_TARGET_DIR=str(cargo_cache() / task["tier"]),
                                  CARGO_INCREMENTAL="0", CARGO_PROFILE_DEV_DEBUG="line-tables-only",
                                  CARGO_PROFILE_TEST_DEBUG="line-tables-only")
            args = ["nice", "-n", "10", *args]
        command(args, limit, cwd=repo)
        if not (repo.parent / "completed").is_file():
            raise RuntimeError("tier exited without completing its steps")
    except Exception:
        if "diagnostics" in job:
            command(["bash", "-c", job["diagnostics"]], time.monotonic() + 15, cwd=repo)
        raise
    finally:
        if cleanup:
            command(cleanup, time.monotonic() + 45, cleanup=True, cwd=repo)


def run(task):
    if "preflight" in task:
        try:
            preflight(task["host"], task["preflight"])
        except (OSError, RuntimeError, ValueError, KeyError) as error:
            sys.exit(f"{socket.gethostname()} disk preflight: {error}")
        print("ready")
        return
    supervise()
    limit = time.monotonic() + task["timeout"]
    tier = task["tier"]
    expected = "Darwin" if tier.endswith("-macos") else "Linux"
    if platform.system() != expected:
        raise RuntimeError(f"{tier} needs {expected}")
    host = task["host"]
    # Keep developer overrides, signing credentials and deployment settings
    # out of the test environment. Only run reviewed commits on trusted hosts.
    for key in list(os.environ):
        if key not in {"HOME", "USER", "PATH", "LANG", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
                       "BUILD_HEAVY_POLICY", "CHROMIUM_PATH", "RUSTUP_HOME", "CARGO_HOME", "TMPDIR"}:
            del os.environ[key]
    if "path" in host:
        os.environ["PATH"] = host["path"] + os.pathsep + os.environ["PATH"]
    os.environ.update(CI="true", GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0",
                      GITHUB_SHA=task["sha"])
    if "rust" in task["job"]:
        # Apply the limit on the worker, including Vitest's Cargo subprocesses.
        cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
        os.environ["RUST_TEST_THREADS"] = str(min(task["rust_test_threads"], cpus))
    with workspace(task, limit) as scratch:
        repo = scratch / "build"
        os.environ["RUNNER_TEMP"] = str(repo.parent)
        checkout(task, repo, limit)
        run_checks(task, repo, limit)
    check_stop(limit)
    print(task["sha"], tier, len(task["job"]["steps"]))
