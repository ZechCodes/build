"""Coordinate the local portion of ci.yml. Only this process may post a status."""
import argparse
import fcntl
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import yaml

# Pin the boundary as well as deriving the run list. Adding OR removing a
# dependency requires deciding where it runs before a status can be issued.
HOSTED = {"changes", "secrets", "local-tests"}
# Start the long tiers first. Leave slots for independent work even when a
# single host's heavy-build lock serializes all Rust, SPA and Docker commands.
LINUX = ("spa", "bridge", "web-e2e", "skriftapp", "buildctl", "scripts", "desktop",
         "landing", "shell", "skriftapp-postgres", "bridge-http-runtime", "transport",
         "interop", "web")
MAC = {"bridge-macos", "desktop-macos"}


def read_commit(sha, path):
    return subprocess.check_output(["git", "show", f"{sha}:{path}"], text=True)


def setup(action, inputs, rust):
    if action in ("actions/checkout", "actions/cache"):
        return {}
    if action == "actions/setup-node":
        return {"node": inputs["node-version"]}
    if action == "dtolnay/rust-toolchain":
        return {"rust": rust}
    if action == "astral-sh/setup-uv":
        return {"uv": inputs["version"]}
    raise ValueError(f"unhandled action {action}")


def recipe(name, job, rust):
    workdir = job.get("defaults", {}).get("run", {}).get("working-directory", ".")
    result = {"steps": []}
    if "services" in job:
        if name != "skriftapp-postgres" or set(job["services"]) != {"postgres"}:
            raise ValueError(f"unhandled service in {name}")
        result["postgres"] = job["services"]["postgres"]
    for step in job["steps"]:
        if "uses" in step:
            result.update(setup(step["uses"].split("@")[0], step.get("with", {}), rust))
            continue
        if name == "desktop" and step.get("name") == "Record desktop success":
            continue  # GitHub matrix bookkeeping
        if name == "web-e2e" and step.get("if") == "failure()":
            result["diagnostics"] = step["run"]
            continue
        if "if" in step and not (name == "bridge" and step["if"] == "${{ !cancelled() }}"):
            raise ValueError(f"unhandled conditional step in {name}")
        if not step.get("run", "").strip() or step.get("continue-on-error"):
            raise ValueError(f"no required command in {name}")
        result["steps"].append({"name": step["name"], "run": step["run"],
                                "cwd": step.get("working-directory", workdir),
                                "env": step.get("env", {})})
    if not result["steps"]:
        raise ValueError(f"empty tier {name}")
    return result


def plan(workflow, mac):
    jobs = workflow["jobs"]
    needs = jobs["validation"]["needs"]
    expected = HOSTED | set(LINUX) | {"bridge-macos"}
    if set(needs) != expected or len(needs) != len(expected) or not expected <= jobs.keys():
        raise ValueError(f"validation dependencies changed: {needs}")
    recipes = {name: recipe(name, jobs[name], workflow["env"]["RUST_VERSION"])
               for name in needs if name not in HOSTED}
    ordered = {name: recipes[name] for name in LINUX}
    if mac:
        ordered = {"bridge-macos": recipes["bridge-macos"], **ordered,
                   "desktop-macos": recipes["desktop"]}
    return ordered


def directory(variable, default):
    return Path(os.environ.get(variable, Path.home() / default)) / "build"


def validate_host(host, extra):
    if host.keys() - {"ssh", "source", "path", "scratch", "min_free_gib"} - extra:
        raise ValueError("unknown remote host setting")
    if not re.fullmatch(r"[\w.][\w.@-]*", host["ssh"]):
        raise ValueError("expected an SSH alias")


def require_positive(mapping, key):
    value = mapping.get(key, 1)
    if type(value) is not int or value < 1:
        raise ValueError(f"{key} must be a positive integer")


def settings():
    path = directory("XDG_CONFIG_HOME", ".config") / "full-tests.json"
    config = json.loads(path.read_text()) if path.exists() else {}
    limits = {"timeout", "parallel", "spa_workers", "rust_test_threads"}
    if config.keys() - {"local", "remote", "macos"} - limits:
        raise ValueError(f"unknown setting in {path}")
    local = config.get("local", {})
    if local.keys() - {"path", "scratch", "min_free_gib"}:
        raise ValueError("unknown local host setting")
    hosts = dict.fromkeys(LINUX, local)
    for remote in config.get("remote", []):
        validate_host(remote, {"tiers"})
        for name in remote["tiers"]:
            if name not in LINUX or "ssh" in hosts[name]:
                raise ValueError(f"invalid or duplicate route {name}")
            hosts[name] = remote
    if "macos" in config:
        validate_host(config["macos"], set())
        hosts.update(dict.fromkeys(MAC, config["macos"]))
    for host in hosts.values():
        require_positive(host, "min_free_gib")
    for key in limits:
        require_positive(config, key)
    return config, hosts


stopping = False


def request_stop(signum, frame):
    global stopping
    stopping = True


def execute(worker, task, log):
    host = task["host"]
    # Keep stdin open as a lifetime signal. Only the bootstrap goes on the
    # SSH command line. Config and the worker program travel over the pipe.
    if "ssh" not in host:
        task["source"] = str(Path.cwd())
    program = worker + f"\nrun({task!r})\n"
    command = ["python3", "-I", "-c", f"import sys; exec(sys.stdin.read({len(program)}))"]
    if "ssh" in host:
        command = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20",
                   host["ssh"], shlex.join(command)]
    deadline = time.monotonic() + task["timeout"] + 90
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=log, text=True, start_new_session=True) as process:
        try:
            process.stdin.write(program)
            process.stdin.flush()
            while process.poll() is None:
                if stopping or time.monotonic() >= deadline:
                    raise RuntimeError("stopped" if stopping else "worker connection timeout")
                time.sleep(0.1)
            if process.returncode:
                raise RuntimeError(f"worker exited {process.returncode}")
            return process.stdout.read().strip()
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=65)  # allow worker and container cleanup
            except subprocess.TimeoutExpired:
                process.kill()


def preflight(worker, tasks):
    by_host = {}
    for task in tasks:
        host = task["host"]
        # Each host configuration can select a different scratch filesystem.
        check = by_host.setdefault(id(host), {"host": host, "timeout": 30, "preflight": {}})
        check["preflight"][task["tier"]] = "rust" in task["job"]
    for check in by_host.values():
        name = check["host"].get("ssh", "local")
        if stopping:
            raise SystemExit("Stopped before validation")
        try:
            if execute(worker, check, None) != "ready":
                raise RuntimeError("no free-space confirmation")
        except (RuntimeError, OSError) as error:
            raise SystemExit(f"Preflight failed on {name}: {error}") from error


def evidence(task, state):
    name = task["tier"]
    return (state / f"{name}.log", state / f"{name}.passed",
            f"{task['sha']} {name} {len(task['job']['steps'])}")


def reusable(task, state):
    log, receipt, expected = evidence(task, state)
    return receipt.exists() and receipt.read_text() == expected and log.is_file()


def run_tier(worker, task, state):
    if stopping:
        return "stopped"
    log_path, receipt, expected = evidence(task, state)
    receipt.unlink(missing_ok=True)
    with log_path.open("w") as log:
        try:
            if execute(worker, task, log) != expected:
                raise ValueError("worker did not confirm all steps for this SHA and tier")
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            print(error, file=log)
            return "stopped" if stopping else "failed"
    receipt.write_text(expected)
    return "passed"


def run_all(worker, jobs, hosts, config, args, state):
    pending = {}
    results = {}
    for name, job in jobs.items():
        task = {
            "sha": args.sha, "tier": name, "job": job, "host": hosts[name],
            "timeout": config.get("timeout", 5400), "spa_workers": config.get("spa_workers", 8),
            "rust_test_threads": config.get("rust_test_threads", 8),
        }
        if args.resume and reusable(task, state):
            results[name] = "reused"
            print(f"{name:22} reused", flush=True)
        else:
            pending[name] = task
    preflight(worker, pending.values())
    with ThreadPoolExecutor(max_workers=config.get("parallel", 6)) as pool:
        futures = {pool.submit(run_tier, worker, task, state): name for name, task in pending.items()}
        for future in as_completed(futures):
            name = futures[future]
            results[name] = future.result()
            print(f"{name:22} {results[name]}", flush=True)
    return results


def validate(args, state):
    config, hosts = settings()
    jobs = plan(yaml.safe_load(read_commit(args.sha, ".github/workflows/ci.yml")), "macos" in config)
    worker = read_commit(args.sha, "scripts/full_tests_worker.py")
    if set(jobs) != set(hosts):
        raise ValueError("incomplete tier routing")
    print(f"{args.sha}  logs in {state}", flush=True)
    started = time.monotonic()
    results = run_all(worker, jobs, hosts, config, args, state)
    if stopping:
        raise SystemExit("Stopped validation")
    print(f"{len(results)} tiers in {time.monotonic() - started:.0f}s")
    if results.keys() != jobs.keys() or not set(results.values()) <= {"passed", "reused"}:
        raise SystemExit("Incomplete validation. Fix the failures and rerun with --resume.")
    if not args.no_publish:
        description = "Linux and macOS passed" if MAC <= results.keys() else "Linux passed"
        subprocess.run(["gh", "api", "--method", "POST", f"repos/ZechCodes/build/statuses/{args.sha}",
                        "-f", "state=success", "-f", "context=build/local-tests",
                        "-f", f"description={description}"], stdout=subprocess.DEVNULL, check=True)
        print(f"Published build/local-tests for {args.sha}")


def main():
    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, request_stop)
    parser = argparse.ArgumentParser()
    parser.add_argument("sha")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--no-publish", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch("[0-9a-f]{40}", args.sha):
        parser.error("expected a full commit SHA")
    state = directory("XDG_STATE_HOME", ".local/state") / "full-tests" / args.sha
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        validate(args, state)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(f"full-tests: {exc}")
