"""Coordinate the local portion of ci.yml. Only this process may post a status."""
import argparse
import fcntl
import json
import os
import re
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
    if host.keys() - {"ssh", "source", "path", "scratch"} - extra:
        raise ValueError("unknown remote host setting")
    if not re.fullmatch(r"[\w.][\w.@-]*", host["ssh"]):
        raise ValueError("expected an SSH alias")


def settings():
    path = directory("XDG_CONFIG_HOME", ".config") / "full-tests.json"
    config = json.loads(path.read_text()) if path.exists() else {}
    if config.keys() - {"local", "remote", "macos", "timeout", "parallel", "spa_workers"}:
        raise ValueError(f"unknown setting in {path}")
    local = config.get("local", {})
    if local.keys() - {"path", "scratch"}:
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
    for key in ("timeout", "parallel", "spa_workers"):
        if type(config.get(key, 1)) is not int or config.get(key, 1) < 1:
            raise ValueError(f"{key} must be a positive integer")
    return config, hosts


def execute(worker, task, log):
    host = task["host"]
    command = ["python3", "-I", "-"]
    if "ssh" in host:
        command = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20",
                   host["ssh"], *command]
    else:
        task["source"] = str(Path.cwd())
    # No shell interpolation of config or workflow contents on the SSH command line.
    program = worker + f"\nrun({task!r})\n"
    result = subprocess.run(command, input=program, text=True, stdout=subprocess.PIPE,
                            stderr=log, timeout=task["timeout"] + 90, check=True)
    return result.stdout.strip()


def run_tier(worker, task, state, resume):
    name = task["tier"]
    log_path = state / f"{name}.log"
    receipt = state / f"{name}.passed"
    expected = f"{task['sha']} {name} {len(task['job']['steps'])}"
    if resume and receipt.exists() and receipt.read_text() == expected and log_path.is_file():
        return "reused"
    receipt.unlink(missing_ok=True)
    with log_path.open("w") as log:
        try:
            if execute(worker, task, log) != expected:
                raise ValueError("worker did not confirm all steps for this SHA and tier")
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(error, file=log)
            return "failed"
    receipt.write_text(expected)
    return "passed"


def validate(args, state):
    config, hosts = settings()
    jobs = plan(yaml.safe_load(read_commit(args.sha, ".github/workflows/ci.yml")), "macos" in config)
    worker = read_commit(args.sha, "scripts/full_tests_worker.py")
    if set(jobs) != set(hosts):
        raise ValueError("incomplete tier routing")
    print(f"{args.sha}  logs in {state}", flush=True)
    started = time.monotonic()
    results = {}
    with ThreadPoolExecutor(max_workers=config.get("parallel", 6)) as pool:
        futures = {}
        for name, job in jobs.items():
            task = {
                "sha": args.sha, "tier": name, "job": job, "host": hosts[name],
                "timeout": config.get("timeout", 5400), "spa_workers": config.get("spa_workers", 8),
            }
            futures[pool.submit(run_tier, worker, task, state, args.resume)] = name
        for future in as_completed(futures):
            name = futures[future]
            results[name] = future.result()
            print(f"{name:22} {results[name]}", flush=True)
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
