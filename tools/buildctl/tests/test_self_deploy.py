"""Exercise the real CLI and worker with no access to host service commands."""

import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time

import pytest

CURRENT, TARGET = "a" * 40, "b" * 40
CLI = [sys.executable, "-m", "buildctl", "--env", "dev", "bridge"]


def executable(path, contents):
    path.write_text(f"#!{sys.executable}\n" + contents)
    path.chmod(0o700)


@pytest.fixture
def isolated(tmp_path):
    # Only these stand-ins are on PATH, even in the worker. A shell waiting
    # on stdin supplies a real /proc/<pid>/exe matching the staged digest.
    state = tmp_path / ".local/state/build-dev"
    binary = state / "builds" / TARGET / "build-bridge"
    binary.parent.mkdir(parents=True)
    shutil.copy("/bin/sh", binary)
    (tmp_path / "install-runtime-launcher").write_text('test "$BRIDGE_CHANNEL" = dev\n')
    (tmp_path / "install-service").write_text(
        'test "$BRIDGE_CHANNEL" = dev && test "$#" -eq 1 && test "$1" = --skip-linger\n'
    )
    (state / "buildctl.json").write_text(json.dumps({"current": CURRENT, "previous": TARGET}))
    executable(tmp_path / "git", f"""
import sys
if "rev-parse" in sys.argv:
    print("{TARGET}")
""")
    executable(tmp_path / "systemd-run", """
import os, stat, subprocess, sys
args = sys.argv[1:]
assert "--user" in args and "--wait" in args and "--scope" not in args
assert "--expand-environment=no" in args
assert "--setenv=PATH" in args and "--setenv=RUSTUP_HOME" in args
assert all("BRIDGE_" not in arg for arg in args)
assert all(stat.S_ISREG(os.fstat(fd).st_mode) for fd in (1, 2))
# Model the user manager putting a service outside the caller's scope.
raise SystemExit(subprocess.call(args[args.index("--") + 1:], start_new_session=True))
""")
    with subprocess.Popen(["/bin/sh"], stdin=subprocess.PIPE) as process:
        executable(tmp_path / "systemctl", f"""
import fcntl, os, signal, sys
from pathlib import Path
state = Path({str(state)!r})
command = sys.argv[2]
assert sys.argv[1] == "--user"
if command != "daemon-reload":
    assert sys.argv[-1] == "build-bridge-dev.service"
if command == "stop":
    (state / "stopped").touch()
    if (state / "caller").exists():
        os.killpg(int((state / "caller").read_text()), signal.SIGKILL)
elif command == "start":
    # The worker must still own both locks after losing the caller.
    for path in [state / "buildctl.lock", state.parent / ".build-dev.migrate.lock"]:
        with path.open() as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            raise AssertionError("lost management lock")
    (state / "log").mkdir()
    (state / "log/bridge.log").write_text("relay: authenticated\\n")
elif command == "show":
    print("ab" * 16 if "--property=InvocationID" in sys.argv else {process.pid})
elif command == "is-active":
    print("active")
""")
        yield state, {
            "HOME": str(tmp_path), "PATH": str(tmp_path),
            "RUSTUP_HOME": str(tmp_path / "rustup"), "BRIDGE_CHANNEL": "prod",
        }


@pytest.mark.parametrize("command", ["deploy", "rollback"])
def test_stop_kills_caller_but_service_verifies_and_records(tmp_path, isolated, command):
    state, env = isolated
    with subprocess.Popen(
        [*CLI, command], cwd=tmp_path, env=env, start_new_session=True
    ) as caller:
        (state / "caller").write_text(str(caller.pid))
        assert caller.wait(timeout=10) == -signal.SIGKILL
    assert (state / "stopped").exists()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        record = json.loads((state / "buildctl.json").read_text())
        if record["current"] == TARGET:
            break
        time.sleep(0.02)
    assert record == {"current": TARGET, "previous": CURRENT}
    assert not (state / "tasks/http-endpoint.restart").exists()


def test_missing_launcher_fails_before_mutating_bridge(tmp_path, isolated):
    state, env = isolated
    (tmp_path / "systemd-run").unlink()
    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 1
    assert "systemd-run" in result.stderr
    assert not (state / "buildctl-candidate").exists()
    assert not (state / "stopped").exists()


def test_surviving_caller_gets_verification_result(tmp_path, isolated):
    _, env = isolated
    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 0, result.stderr
    assert len(result.stdout.splitlines()) == 1
    assert json.loads(result.stdout) == {
        "current": TARGET, "previous": CURRENT, "environment": "dev", "relay": "authenticated",
    }


def test_surviving_caller_gets_worker_failure(tmp_path, isolated):
    state, env = isolated
    (tmp_path / "install-service").write_text(
        "echo 'install failed: cannot write service unit token=hidden-value' >&2\nexit 1\n"
    )
    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 1
    assert not result.stdout
    assert "install failed: cannot write service unit token=[redacted]" in result.stderr
    assert "bridge pair" not in result.stderr
    assert "systemd-run" not in result.stderr
    assert "hidden-value" not in result.stderr
    assert not (state / "stopped").exists()


def test_worker_reports_install_failure_with_undecodable_output(tmp_path, isolated):
    state, env = isolated
    env["FIXTURE_SECRET"] = os.fsdecode(b"fixture-\xff-value")
    (tmp_path / "install-service").write_text(
        "printf 'private stdout \\377\\n'\n"
        "printf 'helper note \\377\\nfixture-\\377-value\\n' >&2\n"
        "echo 'install failed: cannot write service unit' >&2\n"
        "exit 7\n"
    )

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert result.stdout == ""
    assert result.stderr.splitlines() == [
        "buildctl: install failed (exit 7)",
        "helper note \ufffd",
        "[redacted]",
        "install failed: cannot write service unit",
    ]
    assert not (state / "stopped").exists()


@pytest.mark.parametrize(
    ("credential", "diagnostic"),
    [
        (b"\xa9fixture-first\r\nfixture-second", r"\303\251fixture-first\r\nfixture-second"),
        (b"fixture-first\r\nfixture-second\xc3", r"fixture-first\nfixture-second\303\251"),
    ],
    ids=["starts-inside-code-point", "ends-inside-code-point"],
)
def test_worker_masks_inherited_bytes_that_join_utf8_neighbors(tmp_path, isolated, credential, diagnostic):
    _, env = isolated
    env["FIXTURE_SECRET"] = os.fsdecode(credential)
    (tmp_path / "install-service").write_text(
        f"printf 'helper {diagnostic} done\\n' >&2\n"
        "echo 'install failed: cannot write service unit' >&2\n"
        "exit 7\n"
    )

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert result.stdout == ""
    assert result.stderr.splitlines() == [
        "buildctl: install failed (exit 7)",
        "helper [redacted]",
        "[redacted] done",
        "install failed: cannot write service unit",
    ]


def test_worker_redacts_install_urls_and_paths_before_reporting_failure(tmp_path, isolated):
    state, env = isolated
    url = "https://fixture-user:fixture-url-value@bridge.example.invalid/status"
    pair_link = "https://bridge.example.invalid/app/#/pair/FAKE-CODE"
    identity = state / "private directory" / "identity.json"
    lines = [
        f"status request to {url} failed",
        f"approval link {pair_link}",
        f"using state root {state / 'unquoted subdir'}",
        f"not installing: could not load identity from {json.dumps(str(identity))}: permission denied",
    ]
    arguments = shlex.join(lines)
    (tmp_path / "install-service").write_text(
        f"echo 'private stdout'\nprintf '%s\\n' {arguments} >&2\nexit 7\n"
    )

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert "buildctl: install failed (exit 7)" in result.stderr
    assert "could not load identity from [redacted]: permission denied" in result.stderr
    for private in (
        "fixture-user", "fixture-url-value", "FAKE-CODE", str(state),
        "unquoted subdir", "private directory", "private stdout",
    ):
        assert private not in result.stderr
    assert "bridge pair" not in result.stderr


@pytest.mark.parametrize("location_kind", ["url", "path"])
def test_worker_redacts_entire_quoted_password_with_location(tmp_path, isolated, location_kind):
    state, env = isolated
    if location_kind == "url":
        value = "'first-fragment middle-fragment https://bridge.example.invalid/last-fragment'"
    else:
        value = f'"first-fragment middle-fragment {state / "last-fragment"}"'
    failure = shlex.quote(f"install failed: permission denied password={value}")
    (tmp_path / "install-service").write_text(f"printf '%s\\n' {failure} >&2\nexit 7\n")

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert "install failed: permission denied password=[redacted]" in result.stderr
    for fragment in ("first-fragment", "middle-fragment", "last-fragment"):
        assert fragment not in result.stderr


@pytest.mark.parametrize(("kind", "command"), [("url", "deploy"), ("path", "rollback")])
def test_worker_hides_location_fragments_in_unquoted_fields(tmp_path, isolated, kind, command):
    state, env = isolated
    field = (
        "token=https://fixture-user:fixture-pass;fixture-suffix@bridge.example.invalid/status"
        if kind == "url"
        else f"identity_file={state}/fixture folder/private-fixture-file"
    )
    failure = shlex.quote(f"install failed: permission denied {field}")
    attempts = tmp_path / "install-attempts"
    records = state / "buildctl.json"
    original_records = records.read_bytes()
    (tmp_path / "install-service").write_text(
        f"printf x >> {shlex.quote(str(attempts))}\nprintf '%s\\n' {failure} >&2\nexit 7\n"
    )

    result = subprocess.run(
        [*CLI, command], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert "install failed (exit 7)" in result.stderr
    assert "permission denied" in result.stderr
    for fragment in (
        "fixture-user", "fixture-pass", "fixture-suffix", "bridge.example.invalid",
        str(state), "fixture folder", "private-fixture-file",
    ):
        assert fragment not in result.stderr
    assert attempts.read_text() == "x"
    assert records.read_bytes() == original_records
    assert not (state / "stopped").exists()


@pytest.mark.parametrize("extra_lines", [0, 40])
def test_worker_keeps_pairing_hint_with_inherited_channel(tmp_path, isolated, extra_lines):
    _, env = isolated
    env["BRIDGE_SECRET_CHANNEL"] = "dev"
    refusal = "not installing: this device is not paired to an account"
    stderr = shlex.join([refusal, *(["installer note"] * extra_lines)])
    (tmp_path / "install-service").write_text(f"printf '%s\\n' {stderr} >&2\nexit 1\n")

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert "run bridge pair, approve on dev, then bridge deploy again" in result.stderr
    assert (refusal in result.stderr) == (extra_lines == 0)


@pytest.mark.parametrize(
    "credential_kind", ["inherited", "bearer", "double-quoted", "single-quoted"]
)
@pytest.mark.parametrize("evicted_lines", [0, 1, 2])
@pytest.mark.parametrize("ending", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_worker_hides_multiline_credential_across_tail_boundary(
    tmp_path, isolated, credential_kind, evicted_lines, ending,
):
    _, env = isolated
    fragments = ["fixture-multiline-start", "fixture-multiline-continuation"]
    if evicted_lines == 2:
        fragments[1:1] = ["fixture-middle-first", "fixture-middle-second"]
    middle = fragments[1:-1]
    credential_lines = {
        "inherited": fragments,
        "bearer": ["Authorization: Bearer", *([""] * len(middle)), fragments[-1]],
        "double-quoted": [f'password="{fragments[0]}', *middle, f'{fragments[-1]}"'],
        "single-quoted": [f"token='{fragments[0]}", *middle, f"{fragments[-1]}'"],
    }[credential_kind]
    if credential_kind == "inherited":
        env["FIXTURE_SECRET"] = ending.join(fragments)
    note_count = 39 - len(credential_lines) + evicted_lines
    failure = "install failed: cannot write service unit"
    stderr = ending.join([*credential_lines, *(["installer note"] * note_count), failure]) + ending
    (tmp_path / "install-service").write_text(f"printf '%s' {shlex.quote(stderr)} >&2\nexit 7\n")

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert all(fragment not in result.stderr for fragment in fragments)
    output_lines = result.stderr.splitlines()
    assert output_lines[0] == "buildctl: install failed (exit 7)"
    assert output_lines[-1] == failure
    assert output_lines.count("installer note") == note_count
    assert len(output_lines) == 41


@pytest.mark.parametrize("quote", ["'", '"'], ids=["single", "double"])
@pytest.mark.parametrize("continuation_lines", [1, 39, 42])
def test_worker_recovers_failure_after_unterminated_credential(
    tmp_path, isolated, quote, continuation_lines,
):
    _, env = isolated
    failure = "install failed: cannot write service unit"
    stderr = shlex.join([
        f"password={quote}fixture-opening",
        *(["fixture-continuation"] * continuation_lines),
        failure,
    ])
    (tmp_path / "install-service").write_text(f"printf '%s\\n' {stderr} >&2\nexit 7\n")

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert "fixture-" not in result.stderr
    assert result.stderr.splitlines()[-1] == failure
    assert "bridge pair" not in result.stderr


@pytest.mark.parametrize("quote", ["'", '"'], ids=["single", "double"])
@pytest.mark.parametrize("known_reason", [False, True])
def test_worker_keeps_ambiguous_failure_suffix_hidden(tmp_path, isolated, quote, known_reason):
    _, env = isolated
    reason = "install failed: cannot write service unit" if known_reason else "install failed:"
    stderr = shlex.join([
        f"password={quote}fixture-opening",
        "fixture-continuation",
        f"{reason} fixture-private-tail",
    ])
    (tmp_path / "install-service").write_text(f"printf '%s\\n' {stderr} >&2\nexit 7\n")

    result = subprocess.run(
        [*CLI, "deploy"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert "fixture-" not in result.stderr
    assert result.stderr.splitlines()[-1] == (
        "install failed: cannot write service unit [redacted]" if known_reason else "[redacted]"
    )


def test_unexpected_worker_failure_shows_only_redacted_stderr_tail(tmp_path, isolated):
    _, env = isolated
    executable(tmp_path / "systemd-run", """
import sys
print("ignored stdout")
print('password="fixture-opening', file=sys.stderr)
for index in range(12):
    print(f"hidden-fragment {index}", file=sys.stderr)
print('hidden-terminator"', file=sys.stderr)
for index in range(30):
    print(f"frame {index}", file=sys.stderr)
print("state: /tmp/fixture-state/private-value", file=sys.stderr)
print("approve: https://bridge.example.invalid/app/#/pair/fixture-pairing-code", file=sys.stderr)
sys.stderr.buffer.write(b"panic: bad byte \\xff\\n")
print("password:", file=sys.stderr)
print("hidden-value", file=sys.stderr)
print("RuntimeError: worker crashed token=hidden-token", file=sys.stderr)
sys.exit(7)
""")
    result = subprocess.run(
        [*CLI, "rollback"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 1
    assert not result.stdout
    assert "exit 7" in result.stderr
    assert "worker crashed" in result.stderr
    assert "frame 29" in result.stderr
    assert "panic: bad byte �" in result.stderr
    assert "hidden-" not in result.stderr
    assert "fixture-" not in result.stderr
    assert "ignored stdout" not in result.stderr


def test_worker_warning_does_not_bypass_traceback_redaction(tmp_path, isolated):
    state, env = isolated
    executable(tmp_path / "systemd-run", f"""
import sys
print("buildctl: runtime launcher destination is occupied; skipping", file=sys.stderr)
print("Traceback (most recent call last):", file=sys.stderr)
for index in range(60):
    print(f"frame {{index}}", file=sys.stderr)
print("State path: -I{state}/fixture-private", file=sys.stderr)
print("Pairing link: https://bridge.example.invalid/app/#/pair/fixture-code", file=sys.stderr)
print("RuntimeError: worker crashed", file=sys.stderr)
sys.exit(7)
""")
    result = subprocess.run(
        [*CLI, "rollback"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )

    assert result.returncode == 1
    assert not result.stdout
    assert "exit 7" in result.stderr
    assert "RuntimeError: worker crashed" in result.stderr
    assert len(result.stderr.splitlines()) == 41
    assert "frame 0" not in result.stderr
    assert "frame 59" in result.stderr
    assert str(state) not in result.stderr
    assert "fixture-" not in result.stderr
