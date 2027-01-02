"""Standalone worker sent to python3 over stdin. stdout is reserved for completion."""
import os
import platform
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path


def command(args, limit, *, capture=False, **kwargs):
    output = subprocess.PIPE if capture else sys.stderr
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=output, text=True,
                          start_new_session=True, **kwargs) as process:
        try:
            value, _ = process.communicate(timeout=max(0, limit - time.monotonic()))
        except subprocess.TimeoutExpired:
            print("tier timeout", file=sys.stderr)
            os.killpg(process.pid, signal.SIGKILL)
            raise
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
        policy = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "build/heavy-build.conf"
        if Path(os.environ.get("BUILD_HEAVY_POLICY", policy)).exists() and (
                "rust" in job or task["tier"] in {"web", "web-e2e"}):
            os.environ["BUILD_HEAVY_CHECKOUT_KEY"] = "full-tests/" + task["tier"]
            args = ["scripts/heavy-build.sh", *args]
        else:
            if "rust" in job:
                cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
                os.environ["CARGO_TARGET_DIR"] = str(cache / "build/full-tests" / task["tier"])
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
            command(cleanup, time.monotonic() + 45, cwd=repo)


def run(task):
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
                       "BUILD_HEAVY_POLICY", "CHROMIUM_PATH", "RUSTUP_HOME", "CARGO_HOME"}:
            del os.environ[key]
    if "path" in host:
        os.environ["PATH"] = host["path"] + os.pathsep + os.environ["PATH"]
    os.environ.update(CI="true", GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0",
                      GITHUB_SHA=task["sha"])
    with tempfile.TemporaryDirectory(dir=host.get("scratch"), prefix="full-tests-") as scratch:
        repo = Path(scratch).resolve() / "build"
        os.environ["RUNNER_TEMP"] = str(repo.parent)
        checkout(task, repo, limit)
        run_checks(task, repo, limit)
    print(task["sha"], tier, len(task["job"]["steps"]))
