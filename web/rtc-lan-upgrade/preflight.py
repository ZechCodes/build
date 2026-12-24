"""Check what the fixture needs while the caller's real HOME still applies.

Version managers such as mise put launchers named `python3` and `node` on PATH
and refuse to run them under the fixture's temporary HOME, so the children get
the real programs instead.
"""

import os
from pathlib import Path
import shutil
import subprocess
import sys

PROGRAMS = {"ip": "iproute2", "ss": "iproute2", "nft": "nftables", "sysctl": "procps",
            "nsenter": "util-linux", "unshare": "util-linux"}
PACKAGES = ["transport/js/node_modules/libsodium-wrappers", "spa/node_modules/vite",
            "spa/node_modules/playwright-core", "spa/node_modules/libsodium-wrappers"]
INSTALL_PACKAGES = ("npm ci --prefix transport/js --ignore-scripts, "
                    "then cd spa && npm ci --legacy-peer-deps")
CHROMIUM = Path("/usr/bin/chromium")


class CannotStart(Exception):
    def __init__(self, problems):
        super().__init__("The LAN browser check can't start:\n" + "\n".join(f"- {problem}" for problem in problems))


def last_line(output):
    return (output.strip().splitlines() or ["no output"])[-1]


def missing_files(path, checkout, chromium):
    for name, package in PROGRAMS.items():
        if shutil.which(name, path=path) is None:
            yield f"`{name}` isn't on PATH. Install {package}."
    if not chromium.exists():
        yield f"Chromium isn't at {chromium}."
    missing = [package for package in PACKAGES if not (checkout / package).is_dir()]
    if missing:
        yield f"{', '.join(missing)} not installed. From the repo root, run {INSTALL_PACKAGES}."


def refused_namespaces(path):
    unshare = shutil.which("unshare", path=path)
    if unshare is None:
        return
    attempt = subprocess.run([unshare, "-Urn", "true"], text=True, capture_output=True)
    if attempt.returncode != 0:
        yield f"This machine refuses an unprivileged user namespace: {last_line(attempt.stderr)}"


def resolve_node(path):
    """Return the real Node's path and no problem, or no path and the problem."""
    launcher = shutil.which("node", path=path)
    if launcher is None:
        return None, "`node` isn't on PATH. Install the version in spa/.nvmrc."
    answer = subprocess.run([launcher, "-p", "process.execPath"], text=True, capture_output=True)
    if answer.returncode != 0:
        return None, f"`node` ({launcher}) doesn't run: {last_line(answer.stderr)}"
    return Path(answer.stdout.strip()), None


def fixture_path(path, checkout, chromium=CHROMIUM):
    """The PATH for every fixture process, or CannotStart naming each problem."""
    node, node_problem = resolve_node(path)
    problems = [*missing_files(path, checkout, chromium), *refused_namespaces(path)]
    if node_problem:
        problems.append(node_problem)
    if problems:
        raise CannotStart(problems)
    return os.pathsep.join([str(node.parent), str(Path(sys.executable).parent), path])
