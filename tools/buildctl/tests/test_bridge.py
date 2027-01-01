"""All side effects use a temporary home and injected command/service runners."""

import json
import os
from pathlib import Path
import subprocess

import pytest

from buildctl.bridge import Bridge
from buildctl.registry import load_registry
from buildctl.runtime import BuildctlError, Runner
from buildctl.service import Systemd

A, B, C = "a" * 40, "b" * 40, "c" * 40
REGISTRY = Path(__file__).parents[1] / "environments.toml"
UNPAIRED_REFUSAL = "not installing: this device is not paired to an account"


class FakeRunner:
    def __init__(self, home):
        self.home = home
        self.calls = []
        self.sha = A
        self.proc = home / "proc"
        (self.proc / "123").mkdir(parents=True)
        self.exe = self.proc / "123/exe"
        self.installed = None
        self.auth = True
        self.active = True
        self.install_result = (0, "")
        self.build_ok = True
        self.ancestor = True
        self.mismatch = False
        self.pairs = []
        self.rotate = False
        self.old_auth_on_stop = False
        self.stop_seen = False
        self.legacy_binaries = set()
        self.runtime_failure = None
        self.restart_invocation = ""
        self.restart_intent = None
        self.transport_log = None
        self.gate_status = 0
        self.gate_calls = []

    def capture(self, args, *, env, text):
        assert text is False
        result = self.run(args, env=env, check=False)
        return subprocess.CompletedProcess(args, result.returncode, b"", result.stderr.encode())

    def run(
        self, args, *, cwd=None, env=None, check=True, diagnostics=False, diagnostic_roots=(),
        diagnostic_heavy_roots=(),
    ):
        self.calls.append((args, cwd, env))
        output, code, stderr = "", 0, "secret stderr"
        if "rev-parse" in args:
            output = self.sha
        elif "merge-base" in args:
            code = 0 if self.ancestor else 1
        elif "worktree" in args:
            self.worktree(args)
        elif "cargo" in args or args[1].endswith("/heavy-build.sh"):
            assert diagnostics is True
            code, stderr = self.build(args, cwd, env, stderr)
        elif args[0] == "systemctl":
            output, code = self.systemctl(args)
        elif args[-1] == "install-runtime-launcher" and Path(args[0]) in self.legacy_binaries:
            stderr, code = "unknown command: install-runtime-launcher\nusage: build-bridge [serve|pair]\n", 2
        elif args[-1] == "install-runtime-launcher" and self.runtime_failure:
            code, stderr = self.runtime_failure
        elif args[1:2] == ["install-service"]:
            assert args[2:] == ["--skip-linger"]
            self.installed = Path(args[0])
            assert {k for k in env if k.startswith("BRIDGE_")} - {"BRIDGE_OPENCODE_BIN", "BRIDGE_PI_BIN"} == {
                "BRIDGE_CHANNEL",
                "BRIDGE_API_URL",
                "BRIDGE_WEB_URL",
                "BRIDGE_RELAY_URL",
            }
            assert env["BRIDGE_CHANNEL"] == "dev"
            code, stderr = self.install_result
        result = subprocess.CompletedProcess(args, code, output, stderr)
        if check and code:
            raise BuildctlError("command failed")
        return result

    def worktree(self, args):
        if "add" in args:
            (Path(args[-2]) / "bridge").mkdir(parents=True)
            self.worktree_path = Path(args[-2])
        elif "remove" in args:
            import shutil

            shutil.rmtree(args[-1])

    def cargo(self, args, cwd, env):
        assert args[:4] == ["nice", "-n", "10", "cargo"]
        assert args[4:] == ["build", "--release", "--locked", "--bin", "build-bridge"]
        assert cwd.name == "bridge"
        if not self.build_ok:
            return 1
        binary = Path(env["CARGO_TARGET_DIR"]) / "release/build-bridge"
        binary.parent.mkdir(parents=True)
        binary.write_text("fake binary " + self.sha)
        binary.chmod(0o700)
        return 0

    def build(self, args, cwd, env, stderr):
        if "cargo" in args:
            return self.cargo(args, cwd, env), stderr
        return self.heavy_gate(args, cwd, env)

    def heavy_gate(self, args, cwd, env):
        """Stand in for the trusted gate: refuse, or run its command with the gated target."""
        self.gate_calls.append((args, cwd, env))
        assert args[0] == "sh" and cwd.name == "bridge"
        if self.gate_status:
            return self.gate_status, "heavy-build: refused: policy drive missing"
        target = self.home / "heavy/cargo-target" / env["BUILD_HEAVY_CHECKOUT_KEY"]
        tools = self.home / "gate-tools"
        tools.mkdir(exist_ok=True)
        cargo = tools / "cargo"
        cargo.write_text(
            '#!/bin/sh\n'
            '[ "$*" = "build --release --locked --bin build-bridge" ] || exit 9\n'
            'mkdir -p "$CARGO_TARGET_DIR/release"\n'
            'printf "gated binary %s" "$FAKE_SHA" > "$CARGO_TARGET_DIR/release/build-bridge"\n'
        )
        cargo.chmod(0o700)
        gated = dict(
            env,
            PATH=f"{tools}:{os.environ['PATH']}",
            CARGO_TARGET_DIR=str(target),
            BUILD_HEAVY_CARGO_TARGET_DIR=str(target),
            FAKE_SHA=self.sha,
        )
        result = subprocess.run(args[2:], cwd=cwd, env=gated, capture_output=True, text=True)
        return result.returncode, result.stderr

    def systemctl(self, args):
        assert args[1] == "--user"
        if args[2] == "daemon-reload":
            return "", 0
        assert args[-1] == "build-bridge-dev.service"
        if args[2] == "is-active":
            return ("active", 0) if self.active else ("inactive", 3)
        if args[2] == "show":
            if "--property=InvocationID" in args:
                return self.restart_invocation, 0
            return "123", 0
        if args[2] == "stop":
            marker = self.home / ".local/state/build-dev/tasks/http-endpoint.restart"
            self.restart_intent = marker.read_text().strip() if marker.exists() else None
            self.stop_seen = True
            if self.old_auth_on_stop:
                self.append_auth()
        if args[2] == "start":
            self.start_service()
        return "", 0

    def start_service(self):
        assert self.stop_seen
        self.exe.unlink(missing_ok=True)
        target = self.installed
        if self.mismatch:
            target = self.home / "wrong-binary"
            target.write_text("wrong")
        self.exe.symlink_to(target)
        if self.transport_log:
            self.append_auth(self.transport_log)
        if self.auth:
            self.append_auth()

    def append_auth(self, line="relay: authenticated"):
        log = self.home / ".local/state/build-dev/log/bridge.err.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        if self.rotate and log.exists():
            log.rename(log.with_suffix(".old"))
        with log.open("a") as stream:
            stream.write(line + "\n")

    def pair(self, binary, *, env, approve_url):
        assert env["BRIDGE_CHANNEL"] == "dev"
        assert "BRIDGE_UNKNOWN_SECRET" not in env
        self.pairs.append(binary)
        return approve_url + "/approve-code"


@pytest.fixture
def setup(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    env = load_registry(REGISTRY, home)["dev"]
    runner = FakeRunner(home)
    service = Systemd(env, runner, proc_root=runner.proc)
    bridge = Bridge(
        env,
        runner,
        tmp_path / "repo",
        service=service,
        verify_timeout=0.01,
        poll_interval=0,
    )
    return bridge, runner, env


def test_deploy_status_rollback(setup):
    bridge, runner, env = setup
    assert bridge.deploy()["current"] == A
    runner.sha = B
    bridge.deploy(B)
    assert bridge.records() == {"current": B, "previous": A}
    env.state_root.joinpath("identity.json").write_text("identity-private-secret")
    status = bridge.status()
    assert status["running"]["commit"] == B
    assert status["running"]["managed"] is True
    assert status["paired"] is True
    assert bridge.rollback()["current"] == A
    assert bridge.records() == {"current": A, "previous": B}
    assert not runner.worktree_path.exists()
    assert all("build-bridge.service" not in args for args, _, _ in runner.calls)
    assert not env.home.joinpath(".build").exists()


def test_deploy_marks_only_the_stopping_service_invocation(setup):
    bridge, runner, env = setup
    runner.restart_invocation = "ab" * 16
    bridge.deploy()
    assert runner.restart_intent == runner.restart_invocation
    assert not (env.state_root / "tasks/http-endpoint.restart").exists()


def test_activation_installs_runtime_launcher_before_service(setup):
    bridge, runner, _ = setup
    bridge.deploy()
    commands = [args[1] for args, _, _ in runner.calls]
    assert commands.index("install-runtime-launcher") < commands.index("install-service")


@pytest.mark.parametrize("discover", [False, True])
def test_same_sha_deploy_reinstalls_and_restarts_for_opencode_setting(setup, monkeypatch, discover):
    bridge, runner, env = setup
    monkeypatch.setenv("BRIDGE_OPENCODE_BIN", "auto" if discover else "/inherited/opencode")
    bridge.deploy(A)
    runner.sha = B
    bridge.deploy(B)

    binary = env.home / "native opencode"
    binary.touch(mode=0o700)
    config = env.state_root / "opencode.toml"
    selection = "auto" if discover else str(binary)
    config.write_text(f"binary = {json.dumps(selection)}\n")
    config.chmod(0o600)

    for configured_binary in [selection, None]:
        if configured_binary is None:
            config.rename(config.with_suffix(".disabled"))
        runner.calls.clear()
        assert bridge.deploy(B)["current"] == B
        assert bridge.records() == {"current": B, "previous": A}
        install_index, install_env = next(
            (index, variables)
            for index, (args, _, variables) in enumerate(runner.calls)
            if args[1:2] == ["install-service"]
        )
        installed_binary = install_env.get("BRIDGE_OPENCODE_BIN")
        assert installed_binary == configured_binary
        service_commands = [
            args[2]
            for args, _, _ in runner.calls[install_index + 1 :]
            if args[:2] == ["systemctl", "--user"]
        ]
        assert service_commands[:4] == ["daemon-reload", "show", "stop", "start"]
        assert not any("cargo" in args for args, _, _ in runner.calls)


def test_pi_setting_applies_on_redeploy_and_rollback_independently(setup, monkeypatch):
    bridge, runner, env = setup
    monkeypatch.setenv("BRIDGE_PI_BIN", "/inherited/pi")
    bridge.deploy(A)
    runner.sha = B
    bridge.deploy(B)

    def installed_harnesses():
        return [
            (variables.get("BRIDGE_PI_BIN"), variables.get("BRIDGE_OPENCODE_BIN"))
            for args, _, variables in runner.calls
            if args[1:2] == ["install-service"]
        ]

    assert installed_harnesses() == [(None, None), (None, None)]
    for name in ("pi", "opencode"):
        binary = env.home / f"native {name}"
        binary.touch(mode=0o700)
        config = env.state_root / f"{name}.toml"
        config.write_text(f"binary = {json.dumps(str(binary))}\n")
        config.chmod(0o600)

    pi = str(env.home / "native pi")
    opencode = str(env.home / "native opencode")
    runner.calls.clear()
    assert bridge.deploy(B)["current"] == B
    assert installed_harnesses() == [(pi, opencode)]
    assert not any("cargo" in args for args, _, _ in runner.calls)
    (env.state_root / "opencode.toml").unlink()
    assert bridge.rollback()["current"] == A
    assert installed_harnesses()[-1] == (pi, None)
    (env.state_root / "pi.toml").unlink()
    runner.sha = A
    assert bridge.deploy(A)["current"] == A
    assert installed_harnesses()[-1] == (None, None)


def test_pi_config_rejects_symlink_and_unsafe_permissions(setup):
    bridge, runner, env = setup
    env.state_root.mkdir(parents=True)
    config = env.state_root / "pi.toml"
    target = env.home / "pi-settings"
    target.write_text('binary = "/synthetic/pi"\n')
    target.chmod(0o600)
    config.symlink_to(target)
    with pytest.raises(BuildctlError, match="uses a symlink"):
        bridge.deploy(A)
    config.unlink()
    config.write_bytes(target.read_bytes())
    config.chmod(0o644)
    with pytest.raises(BuildctlError, match="regular mode 0600"):
        bridge.deploy(A)
    assert runner.calls == []


def test_pi_config_is_linux_dev_only(tmp_path, monkeypatch):
    registry = load_registry(REGISTRY, tmp_path)
    for channel in ("dev", "prod"):
        state = registry[channel].state_root
        state.mkdir(parents=True)
        (state / "pi.toml").write_text("malformed file")
    assert registry["prod"].pi_settings() == {}
    monkeypatch.setattr("sys.platform", "darwin")
    assert registry["dev"].pi_settings() == {}


@pytest.mark.parametrize(
    ("content", "reason"),
    [
        ("binary = [", "invalid TOML syntax"),
        ('binary = "opencode"', "absolute path"),
        ("binary = 42", "absolute path"),
        ('binary = "/opencode\\0"', "invalid TOML syntax"),
        ('binary = "/not-installed/private-example"', "executable file"),
        ('binary = "/native/opencode"\nother = true', "exactly one binary key"),
    ],
)
@pytest.mark.parametrize("harness", ["opencode", "pi"])
def test_malformed_harness_setting_refuses_before_touching_the_bridge(setup, harness, content, reason):
    bridge, runner, env = setup
    env.state_root.mkdir(parents=True)
    config = env.state_root / f"{harness}.toml"
    config.write_text(content)
    config.chmod(0o600)

    with pytest.raises(BuildctlError, match=reason) as caught:
        bridge.deploy(A)

    assert f"{harness}.toml" in str(caught.value)
    assert "/not-installed/private-example" not in str(caught.value)
    assert runner.calls == []
    assert list(env.state_root.iterdir()) == [config]


def test_opencode_setting_is_dev_only(tmp_path):
    env = load_registry(REGISTRY, tmp_path)["prod"]
    env.state_root.mkdir(parents=True)
    (env.state_root / "opencode.toml").write_text("malformed file")
    assert env.opencode_settings() == {}


def test_deploy_shows_only_redacted_install_stderr_tail(setup):
    bridge, runner, _ = setup
    stderr = "".join(f"installer message {index}\n" for index in range(60))
    stderr += "token=synthetic-install-credential\ninstall failed: cannot write service unit\n"
    runner.install_result = (1, stderr)

    with pytest.raises(BuildctlError) as caught:
        bridge.deploy()

    output = str(caught.value)
    assert "installer message 21\n" not in output
    assert "installer message 22\n" in output
    assert "token=[redacted]" in output
    assert "synthetic-install-credential" not in output
    assert output.endswith("install failed: cannot write service unit")
    assert "run bridge pair" not in output


@pytest.mark.parametrize(
    ("reason", "pairing_hint"),
    [
        ("this device's pairing is waiting for approval — enter the pairing code", True),
        ("pairing is registered but not approved yet — approve this device in the web app", True),
        ("this machine's earlier pairing is no longer valid: approval revoked", True),
        ("the api reports this device approved but owned by no account — re-pair", True),
        ("could not confirm this device's pairing with the api (404 Not Found)", False),
        ('could not load identity from "identity.json": permission denied', False),
    ],
)
def test_deploy_only_hints_for_actionable_pairing_refusals(setup, reason, pairing_hint):
    bridge, runner, _ = setup
    refusal = f"not installing: {reason}"
    runner.install_result = (1, f"installer warning\n{refusal}\n")

    with pytest.raises(BuildctlError) as caught:
        bridge.deploy()

    output = str(caught.value)
    assert refusal in output
    assert ("run bridge pair, approve on dev, then bridge deploy again" in output) == pairing_hint


def test_deploy_classifies_pairing_refusal_before_redacting_it(setup, monkeypatch):
    bridge, runner, _ = setup
    monkeypatch.setenv("BRIDGE_SECRET_TOKEN", "dev")
    runner.install_result = (1, UNPAIRED_REFUSAL + "\n")

    with pytest.raises(BuildctlError) as caught:
        bridge.deploy()

    output = str(caught.value)
    assert UNPAIRED_REFUSAL not in output
    assert "not installing: this [redacted]ice is not paired" in output
    assert "run bridge pair" in output


def test_deploy_keeps_pairing_hint_when_refusal_is_outside_tail(setup):
    bridge, runner, _ = setup
    runner.install_result = (1, UNPAIRED_REFUSAL + "\n" + "installer note\n" * 40)

    with pytest.raises(BuildctlError) as caught:
        bridge.deploy()

    output = str(caught.value)
    assert UNPAIRED_REFUSAL not in output
    assert "run bridge pair" in output


@pytest.mark.parametrize(
    "final_failure",
    [
        "install failed: cannot write service unit",
        "not installing: could not confirm this device's pairing with the api (404 Not Found)",
    ],
)
def test_deploy_uses_final_install_failure_for_pairing_hint(setup, final_failure):
    bridge, runner, _ = setup
    runner.install_result = (1, f"{UNPAIRED_REFUSAL}\n{final_failure}\ninstaller note\n")

    with pytest.raises(BuildctlError) as caught:
        bridge.deploy()

    output = str(caught.value)
    assert final_failure in output
    assert "run bridge pair" not in output


def test_deploy_reports_exit_code_when_install_stderr_is_empty(setup):
    bridge, runner, _ = setup
    runner.install_result = (2, "")

    with pytest.raises(BuildctlError) as caught:
        bridge.deploy()

    assert str(caught.value) == "install failed (exit 2)"


def test_first_rollback_can_activate_a_bridge_without_runtime_launcher_command(setup):
    bridge, runner, _ = setup
    bridge.deploy()
    previous = bridge.binary(A)
    runner.legacy_binaries.add(previous)
    runner.sha = B
    bridge.deploy(B)
    runner.calls.clear()
    assert bridge.rollback()["current"] == A
    assert runner.installed == previous
    assert bridge.records() == {"current": A, "previous": B}


def test_deploy_can_activate_a_ref_without_runtime_launcher_command(setup):
    bridge, runner, env = setup
    runner.legacy_binaries.add(env.binary_dir / A / "build-bridge")
    assert bridge.deploy(A)["current"] == A
    assert runner.installed == bridge.binary(A)


@pytest.mark.parametrize("failure", [(1, "runtime launcher installation failed"), (2, "invalid arguments")])
def test_deploy_keeps_other_runtime_install_errors_fatal(setup, failure):
    bridge, runner, _ = setup
    runner.runtime_failure = failure
    with pytest.raises(BuildctlError):
        bridge.deploy(A)
    assert runner.installed is None


def test_skipped_private_launcher_warns_without_aborting_deployment(setup, capsys):
    bridge, runner, _ = setup
    runner.runtime_failure = (0, "runtime launcher destination is occupied; skipping\n")
    assert bridge.deploy(A)["current"] == A
    assert capsys.readouterr().err == "buildctl: runtime launcher destination is occupied; skipping\n"


def test_inherited_bridge_vars_stripped(setup, monkeypatch):
    bridge, runner, env = setup
    monkeypatch.setenv("BRIDGE_CHANNEL", "prod")
    monkeypatch.setenv("BRIDGE_API_URL", "https://prod.invalid")
    monkeypatch.setenv("BRIDGE_UNKNOWN_SECRET", "inherited-secret")
    monkeypatch.setenv("BRIDGE_IDENTITY_FILE", str(env.home / ".build/identity.json"))
    bridge.deploy()
    bridge.pair()
    child = next(
        values for args, _, values in runner.calls if args[1:2] == ["install-service"]
    )
    assert "inherited-secret" not in str(child)
    assert child["BRIDGE_API_URL"] == "https://dev.getbuild.ing"
    assert os.environ["BRIDGE_CHANNEL"] == "prod"


@pytest.mark.parametrize("failure", ["auth", "active", "mismatch"])
def test_verification_failure_preserves_records(setup, failure):
    bridge, runner, _ = setup
    bridge.deploy()
    runner.sha = B
    setattr(runner, failure, failure == "mismatch")
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy(B)
    assert bridge.records() == {"current": A, "previous": None}


def test_rollback_recovers_only_verified_build_after_failed_deploy(setup):
    bridge, runner, _ = setup
    bridge.deploy(A)
    runner.sha = B
    runner.auth = False
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy(B)

    runner.auth = True
    assert bridge.rollback()["current"] == A
    assert runner.installed == bridge.binary(A)
    assert bridge.records() == {"current": A, "previous": None}
    with pytest.raises(BuildctlError, match="previous"):
        bridge.rollback()


def test_rollback_retries_failed_recovery_before_reverting_to_previous(setup):
    bridge, runner, _ = setup
    bridge.deploy(A)
    runner.sha = B
    bridge.deploy(B)
    runner.sha = C
    runner.auth = False
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy(C)
    with pytest.raises(BuildctlError, match="verification"):
        bridge.rollback()
    assert runner.installed == bridge.binary(B)
    assert bridge.records() == {"current": B, "previous": A}

    runner.auth = True
    assert bridge.rollback()["current"] == B
    assert bridge.records() == {"current": B, "previous": A}
    assert bridge.rollback()["current"] == A


def test_rollback_recovers_current_after_interrupted_same_commit_activation(setup, monkeypatch):
    bridge, runner, _ = setup
    bridge.deploy(A)
    runner.sha = B
    bridge.deploy(B)

    def interrupt(*_):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(bridge, "verify", interrupt)
        with pytest.raises(KeyboardInterrupt):
            bridge.deploy(B)

    assert bridge.status()["activation_pending"] is True
    assert bridge.rollback()["current"] == B
    assert bridge.records() == {"current": B, "previous": A}
    assert bridge.status()["activation_pending"] is False


def test_rollback_recovers_current_with_legacy_unverified_candidate(setup):
    bridge, runner, env = setup
    bridge.deploy(A)
    runner.sha = B
    bridge.deploy(B)
    (env.state_root / "buildctl-candidate").write_text(C + "\n")

    assert bridge.status()["activation_pending"] is True
    assert bridge.rollback()["current"] == B
    assert bridge.records() == {"current": B, "previous": A}
    assert bridge.status()["activation_pending"] is False


def test_rollback_reverts_with_legacy_records_and_no_candidate(setup):
    bridge, runner, env = setup
    bridge.deploy(A)
    runner.sha = B
    bridge.deploy(B)
    (env.state_root / "buildctl-candidate").unlink()

    assert bridge.rollback()["current"] == A
    assert bridge.records() == {"current": A, "previous": B}


def test_first_run_pairs_staged_candidate(setup):
    bridge, runner, _ = setup
    runner.install_result = (1, UNPAIRED_REFUSAL + "\n")
    with pytest.raises(BuildctlError, match="run bridge pair, approve on dev, then bridge deploy again"):
        bridge.deploy()
    assert bridge.records() == {"current": None, "previous": None}
    with pytest.raises(BuildctlError, match="no verified build"):
        bridge.rollback()
    assert "/approve-code" in bridge.pair()
    runner.install_result = (0, "")
    bridge.deploy()
    assert bridge.records() == {"current": A, "previous": None}
    with pytest.raises(BuildctlError, match="previous"):
        bridge.rollback()


def test_unmanaged_legacy_takeover_and_prune(setup):
    bridge, runner, env = setup
    legacy = env.home / ".local/lib/build-dev/be57ec11/build-bridge"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("legacy binary")
    runner.exe.symlink_to(legacy)
    status = bridge.status()
    assert status["running"]["managed"] is False
    assert status["running"]["executable"] == str(legacy)
    assert status["running"]["sha256"]
    assert status["current"] is None
    bridge.deploy()
    assert bridge.status()["running"]["commit"] == A
    assert bridge.records()["previous"] is None
    bridge.prune(0)
    assert legacy.read_text() == "legacy binary"


def test_old_process_auth_does_not_verify_new_process(setup):
    bridge, runner, _ = setup
    bridge.deploy()
    runner.sha = B
    runner.old_auth_on_stop = True
    runner.auth = False
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy(B)


def test_rotated_log_auth_is_accepted(setup):
    bridge, runner, _ = setup
    bridge.deploy()
    runner.rotate = True
    runner.sha = B
    bridge.deploy(B)


def test_old_ref_refused_before_build_or_install(setup):
    bridge, runner, _ = setup
    runner.ancestor = False
    with pytest.raises(BuildctlError, match="channel"):
        bridge.deploy("old")
    assert not any("cargo" in args for args, _, _ in runner.calls)
    assert runner.installed is None


def test_build_failure_cleans_worktree(setup):
    bridge, runner, _ = setup
    runner.build_ok = False
    with pytest.raises(BuildctlError):
        bridge.deploy()
    assert not runner.worktree_path.exists()
    assert bridge.records()["current"] is None


def test_prune_retains_records_and_newest(setup):
    bridge, runner, env = setup
    bridge.deploy()
    runner.sha = B
    bridge.deploy(B)
    for index, char in enumerate("cde"):
        path = env.binary_dir / (char * 40)
        path.mkdir()
        os.utime(path, (100 + index, 100 + index))
    for sha in (A, B):
        os.utime(env.binary_dir / sha, (1, 1))
    bridge.prune(1)
    assert {p.name for p in env.binary_dir.iterdir()} == {A, B, "e" * 40}


def test_corrupt_and_symlinked_records_refused(setup):
    bridge, _, env = setup
    env.state_root.mkdir(parents=True)
    record = env.state_root / "buildctl.json"
    record.write_text(json.dumps({"current": "../../prod"}))
    with pytest.raises(BuildctlError):
        bridge.records()
    record.unlink()
    record.symlink_to(env.home / ".build/identity.json")
    with pytest.raises(BuildctlError):
        bridge.records()


def test_systemd_unit_symlink_refused_before_install(setup):
    bridge, runner, env = setup
    unit = env.home / ".config/systemd/user/build-bridge-dev.service"
    unit.parent.mkdir(parents=True)
    unit.symlink_to(env.home / ".build/private")
    with pytest.raises(BuildctlError, match="symlink"):
        bridge.deploy()
    assert runner.installed is None


def test_logs_hide_actual_identity_field_and_pem(setup, capsys):
    bridge, _, env = setup
    env.logs_dir.mkdir(parents=True)
    fake_key = "test-value"
    label = "PRIVATE KEY"
    (env.logs_dir / "bridge.log").write_text(
        json.dumps({"identity_private_key_b64": fake_key})
        + "\n"
        + f"-----BEGIN {label}-----\nprivate-pem-secret\n-----END {label}-----\n"
        + "relay: connected token_b64=private-token-secret\n"
    )
    bridge.logs()
    output = capsys.readouterr().out
    for secret in (fake_key, "private-pem-secret", "private-token-secret"):
        assert secret not in output


def test_partial_staging_copy_does_not_publish_a_binary(setup, monkeypatch):
    bridge, runner, env = setup

    def partial_copy(source, destination):
        Path(destination).write_text("partial")
        raise OSError("copy failed")

    with monkeypatch.context() as patch:
        patch.setattr("buildctl.bridge.shutil.copyfile", partial_copy)
        with pytest.raises(OSError):
            bridge.deploy()
    assert not (env.binary_dir / A / "build-bridge").exists()
    assert runner.installed is None
    bridge.deploy()
    assert bridge.records()["current"] == A


def test_management_lock_prevents_concurrent_operation(setup):
    from buildctl.bridge import management_lock

    bridge, runner, env = setup
    with management_lock(env):
        with pytest.raises(BuildctlError, match="another"):
            bridge.deploy()
    assert runner.calls == []


def test_log_tail_does_not_start_inside_private_key(setup, capsys):
    bridge, _, env = setup
    env.logs_dir.mkdir(parents=True)
    label = "PRIVATE KEY"
    (env.logs_dir / "bridge.log").write_text(
        f"-----BEGIN {label}-----\n"
        + "hidden-key-chunk\n" * 100
        + f"-----END {label}-----\nrelay: connected\n"
    )
    bridge.logs()
    output = capsys.readouterr().out
    assert "hidden-key-chunk" not in output
    assert "relay: connected" in output


def test_follow_logs_redacts_appended_credentials(setup, capsys, monkeypatch):
    bridge, _, env = setup
    env.logs_dir.mkdir(parents=True)
    log = env.logs_dir / "bridge.log"
    log.write_text("relay: existing\n")
    polls = []

    def append_once(_):
        if polls:
            raise KeyboardInterrupt
        polls.append(True)
        with log.open("a") as stream:
            stream.write("relay: new token_b64=hidden-follow-secret\n")

    monkeypatch.setattr("buildctl.bridge.time.sleep", append_once)
    with pytest.raises(KeyboardInterrupt):
        bridge.logs(follow=True)
    output = capsys.readouterr().out
    assert "relay: new" in output
    assert "hidden-follow-secret" not in output


@pytest.mark.parametrize(
    "relative",
    [
        "buildctl-candidate",
        "buildctl-pending",
        "buildctl.json",
        f"builds/{A}/build-bridge",
    ],
)
def test_deploy_refuses_managed_file_symlinks_into_prod(setup, relative):
    bridge, runner, env = setup
    prod = env.home / ".build"
    prod.mkdir()
    sentinel = prod / "private"
    sentinel.write_text("do-not-read-or-change")
    link = env.state_root / relative
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(sentinel)
    with pytest.raises(BuildctlError, match="symlink"):
        bridge.deploy()
    assert runner.installed is None
    assert sentinel.read_text() == "do-not-read-or-change"


def test_cargo_receives_no_inherited_bridge_variables(setup, monkeypatch):
    bridge, runner, _ = setup
    monkeypatch.setenv("BRIDGE_CHANNEL", "prod")
    monkeypatch.setenv("BRIDGE_UNKNOWN_SECRET", "test-build-secret")
    monkeypatch.setenv("BRIDGE_REPO", "/prod/repo")
    bridge.deploy()
    build_env = next(values for args, _, values in runner.calls if "cargo" in args)
    assert not any(key.startswith("BRIDGE_") for key in build_env)
    assert build_env["CARGO_TARGET_DIR"]
    assert os.environ["BRIDGE_CHANNEL"] == "prod"


def test_pair_uses_rolled_back_binary_instead_of_stale_candidate(setup):
    bridge, runner, env = setup
    bridge.deploy()
    runner.sha = B
    bridge.deploy(B)
    bridge.rollback()
    bridge.pair()
    assert runner.pairs[-1] == env.binary_dir / A / "build-bridge"


def test_failed_rollback_does_not_leave_stale_pair_candidate(setup):
    bridge, runner, env = setup
    bridge.deploy()
    runner.sha = B
    bridge.deploy(B)
    runner.auth = False
    with pytest.raises(BuildctlError, match="verification"):
        bridge.rollback()
    bridge.pair()
    assert runner.pairs[-1] == env.binary_dir / A / "build-bridge"
    runner.auth = True
    assert bridge.rollback()["current"] == B
    assert bridge.records() == {"current": B, "previous": A}


@pytest.mark.parametrize("mode", ["hosted-ready", "personal-ready"])
def test_deploy_uses_fresh_https_evidence_for_exact_invocation(setup, mode):
    bridge, runner, _ = setup
    runner.auth = False
    runner.restart_invocation = "ab" * 16
    runner.transport_log = f"bridge transport: 123 {runner.restart_invocation} {mode}"
    assert bridge.deploy()["transport"] == mode


@pytest.mark.parametrize("pid, invocation", [(999, "ab" * 16), (123, "de" * 16)])
def test_deploy_refuses_https_evidence_from_a_different_process(setup, pid, invocation):
    bridge, runner, _ = setup
    runner.auth = False
    runner.restart_invocation = "ab" * 16
    runner.transport_log = f"bridge transport: {pid} {invocation} hosted-ready"
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy()


def test_pending_hosted_does_not_verify_via_a_bootstrap_relay(setup):
    bridge, runner, _ = setup
    runner.restart_invocation = "ab" * 16
    runner.transport_log = f"bridge transport: 123 {runner.restart_invocation} hosted-pending"
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy()


def test_deploy_ignores_ready_evidence_superseded_by_a_pending_signal(setup):
    bridge, runner, _ = setup
    invocation = "ab" * 16
    runner.restart_invocation = invocation
    runner.transport_log = (
        f"bridge transport: 123 {invocation} hosted-ready\n"
        f"bridge transport: 123 {invocation} hosted-pending"
    )
    with pytest.raises(BuildctlError, match="verification"):
        bridge.deploy()


def install_policy(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("HEAVY_ROOT=/unused\n")
    return path


def install_trusted_gate(bridge):
    gate = bridge.repo / "scripts/heavy-build.sh"
    gate.parent.mkdir(parents=True)
    gate.write_text("# the operator checkout's gate\n")
    return gate


@pytest.mark.parametrize("location", ["default", "xdg", "explicit"])
def test_policy_machine_builds_through_the_trusted_gate(setup, monkeypatch, tmp_path, location):
    bridge, runner, env = setup
    policy = {
        "default": env.home / ".config/build/heavy-build.conf",
        "xdg": tmp_path / "xdg/build/heavy-build.conf",
        "explicit": tmp_path / "elsewhere/policy.conf",
    }[location]
    if location == "xdg":
        monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    if location == "explicit":
        monkeypatch.setenv("BUILD_HEAVY_POLICY", str(policy))
    install_policy(policy)
    gate = install_trusted_gate(bridge)
    monkeypatch.setenv("CARGO_TARGET_DIR", "/var/tmp/off-drive")

    assert bridge.deploy()["current"] == A

    (args, cwd, build_env), = runner.gate_calls
    assert args[:2] == ["sh", str(gate)]
    assert cwd == runner.worktree_path / "bridge"
    assert build_env["BUILD_HEAVY_POLICY"] == str(policy)
    assert build_env["BUILD_HEAVY_CHECKOUT_KEY"] == "buildctl/dev"
    assert "CARGO_TARGET_DIR" not in build_env
    assert not any("cargo" in call for call, _, _ in runner.calls)
    staged = env.binary_dir / A / "build-bridge"
    assert staged.read_text() == "gated binary " + A
    assert runner.installed == staged


def test_older_refs_use_the_operator_gate_not_their_own(setup):
    bridge, runner, env = setup
    install_policy(env.home / ".config/build/heavy-build.conf")
    gate = install_trusted_gate(bridge)
    bridge.deploy()
    (args, _, _), = runner.gate_calls
    assert Path(args[1]) == gate
    assert not Path(args[1]).is_relative_to(runner.worktree_path)


def test_gate_refusal_stops_before_installation(setup):
    bridge, runner, env = setup
    install_policy(env.home / ".config/build/heavy-build.conf")
    install_trusted_gate(bridge)
    runner.gate_status = 78
    with pytest.raises(BuildctlError):
        bridge.deploy()
    assert runner.installed is None
    assert bridge.records()["current"] is None
    assert not (env.binary_dir / A).exists()
    assert not runner.worktree_path.exists()


def test_gated_build_failures_redact_stderr_before_taking_the_tail(setup, monkeypatch):
    bridge, _, env = setup
    policy = install_policy(env.home / ".config/build/heavy-build.conf")
    gate = install_trusted_gate(bridge)
    heavy_target = env.home / "private heavy drive" / "target"
    private_state = env.state_root / "private-state-file"
    stderr = "\n".join([
        'password="fixture-opening',
        'fixture-continuation"',
        *(f"compiler note {index}" for index in range(35)),
        f"heavy-build: refused: target {heavy_target} is off the policy drive",
        f"cp: cannot stat '{heavy_target / 'release/build-bridge'}'",
        f"error: cannot open -I{private_state}",
        " --> /opt/rust/registry/crate/src/lib.rs:12:9",
    ])
    calls = []

    def capture(args, *, cwd=None, env=None, input_data=None, text=True):
        calls.append(args)
        if args[:2] == ["sh", str(gate)]:
            assert not text
            assert env["BUILD_HEAVY_POLICY"] == str(policy)
            return subprocess.CompletedProcess(args, 78, b"private stdout", stderr.encode())
        assert "worktree" in args
        return subprocess.CompletedProcess(args, 0, "", "")

    runner = Runner()
    monkeypatch.setattr(runner, "capture", capture)
    monkeypatch.setattr(bridge, "runner", runner)
    env.state_root.mkdir(parents=True)

    with pytest.raises(BuildctlError) as caught:
        bridge.build(A)

    summary, *detail = str(caught.value).splitlines()
    assert summary == "sh failed (exit 78)"
    assert len(detail) == 40
    assert detail[0] == "[redacted]"
    assert "heavy-build: refused: target [redacted]" in detail
    assert "cp: cannot stat [redacted]" in detail
    assert "error: cannot open -I[redacted]" in detail
    assert detail[-1] == " --> /opt/rust/registry/crate/src/lib.rs:12:9"
    assert "private stdout" not in str(caught.value)
    assert calls[-1][3:5] == ["worktree", "remove"]


def write_gate_tool(path, body):
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o700)


@pytest.fixture
def real_gate_build(setup, monkeypatch):
    bridge, fake_runner, env = setup
    heavy_root = env.home / 'private heavy "drive"'
    heavy_root.mkdir()
    configured_root = env.home / "configured drive"
    configured_root.symlink_to(heavy_root, target_is_directory=True)
    policy = install_policy(env.home / "test-policy.conf")
    policy.write_text(
        f"HEAVY_ROOT=/first-setting\n  HEAVY_ROOT={configured_root}\n"
        "HEAVY_FS_UUID=fixture-drive\nHEAVY_MIN_FREE_GIB=20\n"
        "SOURCE_MIN_FREE_GIB=2\nHEAVY_LOCK_WAIT_SECONDS=1\n"
    )
    tools = env.home / "tools"
    tools.mkdir()
    write_gate_tool(tools / "findmnt", "printf '%s\\n' 'UUID=\"fixture-drive\"'")
    write_gate_tool(tools / "df", "printf 'header\\nfixture 9999999 0 104857600 1%% /\\n'")
    write_gate_tool(tools / "cargo", "printf 'unexpected Cargo execution\\n' >&2\nexit 19")
    gate = bridge.repo / "scripts/heavy-build.sh"
    gate.parent.mkdir(parents=True)
    gate.symlink_to(Path(__file__).resolve().parents[3] / "scripts/heavy-build.sh")
    monkeypatch.setenv("BUILD_HEAVY_POLICY", str(policy))
    monkeypatch.setenv("HOME", str(env.home))
    monkeypatch.setenv("LC_ALL", "C.UTF-8")
    monkeypatch.setenv("PATH", f"{tools}:{os.environ['PATH']}")
    env.state_root.mkdir(parents=True)

    runner = Runner()
    capture_command = runner.capture

    def capture(args, **kwargs):
        if args[0] == "git":
            assert "worktree" in args
            fake_runner.worktree(args)
            return subprocess.CompletedProcess(args, 0, "", "")
        assert args[:2] == ["sh", str(gate)]
        return capture_command(args, **kwargs)

    monkeypatch.setattr(runner, "capture", capture)
    monkeypatch.setattr(bridge, "runner", runner)
    return bridge, heavy_root, configured_root, tools


@pytest.mark.parametrize(("failure", "status", "reason"), [
    ("wrong-drive", 78, "[redacted] is not on the policy drive"),
    ("missing-drive", 78, "HEAVY_ROOT [redacted] does not exist (is the drive mounted?)"),
    ("low-space", 75, "only 1 GiB free on the heavy drive ([redacted]), policy needs 20 GiB"),
    ("mkdir", 1, "mkdir: cannot create directory [redacted]: Not a directory"),
    ("dangling-link", 78, "[redacted] is a dangling link"),
])
def test_real_gate_keeps_refusal_reason_without_path(real_gate_build, failure, status, reason):
    bridge, heavy_root, configured_root, tools = real_gate_build
    if failure == "wrong-drive":
        write_gate_tool(tools / "findmnt", "printf '%s\\n' 'UUID=\"foreign-drive\"'")
    elif failure == "missing-drive":
        heavy_root.rmdir()
    elif failure == "low-space":
        write_gate_tool(tools / "df", "printf 'header\\nfixture 9999999 0 1048576 1%% /\\n'")
    elif failure == "mkdir":
        # GNU names the path it could not create; uutils (Ubuntu 26.04) leaves
        # it out. Say it the GNU way everywhere, so there is a path to mask.
        write_gate_tool(tools / "mkdir", """
printf 'mkdir: cannot create directory ‘%s’: Not a directory\\n' "$3" >&2
exit 1""")
    else:
        (heavy_root / "cargo-target").symlink_to(heavy_root / "missing")

    with pytest.raises(BuildctlError, match=rf"sh failed \(exit {status}\)") as caught:
        bridge.build(A)

    output = str(caught.value)
    assert reason in output
    assert str(heavy_root) not in output
    assert str(configured_root) not in output


def test_gated_cargo_lock_error_masks_both_heavy_root_spellings(real_gate_build, monkeypatch):
    bridge, heavy_root, configured_root, tools = real_gate_build
    monkeypatch.setenv("FIXTURE_HEAVY_ROOT", str(configured_root))
    write_gate_tool(tools / "cargo", """
printf 'error: failed to open: %s/.cargo-build-lock\\n' "$CARGO_TARGET_DIR" >&2
printf 'note: configured drive %s/cargo-target\\n' "$FIXTURE_HEAVY_ROOT" >&2
printf '\\nCaused by:\\n  Permission denied (os error 13)\\n' >&2
exit 101
""")

    with pytest.raises(BuildctlError, match=r"sh failed \(exit 101\)") as caught:
        bridge.build(A)

    output = str(caught.value)
    assert "error: failed to open: [redacted]" in output
    assert "note: configured drive [redacted]" in output
    assert "Permission denied (os error 13)" in output
    assert str(heavy_root) not in output
    assert str(configured_root) not in output


@pytest.fixture
def gated_build_stderr(setup, monkeypatch):
    bridge, _, env = setup
    policy = install_policy(env.home / ".config/build/heavy-build.conf")
    gate = install_trusted_gate(bridge)
    env.state_root.mkdir(parents=True)

    def render(root, stderr):
        policy.write_bytes(b"HEAVY_ROOT=" + root.encode() + b"\n")

        def capture(args, **kwargs):
            if args[:2] == ["sh", str(gate)]:
                stderr_bytes = stderr.replace("{policy}", str(policy)).encode()
                return subprocess.CompletedProcess(args, 101, b"", stderr_bytes)
            assert "worktree" in args
            return subprocess.CompletedProcess(args, 0, "", "")

        runner = Runner()
        monkeypatch.setattr(runner, "capture", capture)
        monkeypatch.setattr(bridge, "runner", runner)
        with pytest.raises(BuildctlError, match=r"sh failed \(exit 101\)") as caught:
            bridge.build(A)
        return str(caught.value).split("\n", 1)[1]

    return render


@pytest.mark.parametrize(("root", "stderr"), [
    ("/data", "--> src/app/data/mod.rs:7:3"),
    ("/src", "--> crates/build/src/data.rs:3:4"),
    ("/build", "couldn't read `src/build/x.rs`: No such file"),
    ("/", "let x = a / b;"),
    ("/data", "--> /checkout/data/mod.rs:7:3"),
    ("/data", "--> ./data/mod.rs:7:3"),
    ("/data", "--> src/-L/data/mod.rs:7:3"),
])
def test_short_heavy_roots_keep_compiler_locations(gated_build_stderr, root, stderr):
    assert gated_build_stderr(root, stderr) == stderr


@pytest.mark.parametrize(("left", "right"), [
    ("", ""),
    ("note: ", ""),
    ('note: "', '": rejected'),
    ("note: [", "]"),
    ("note: (", ")"),
    ("target=", ""),
    ("target:", ""),
    ("\x1b[1;31m", ""),
    ("-L", ""),
    ("\x1b[1m-I", ""),
    ("-L\x1b[1m", ""),
])
def test_short_heavy_root_is_masked_at_path_starts(gated_build_stderr, left, right):
    private_path = "/data/cargo-target/buildctl/dev"
    output = gated_build_stderr("/data", f"{left}{private_path}{right}")

    expected_left = left[:-1] if left.endswith('"') else left
    assert output.startswith(f"{expected_left}[redacted]")
    assert private_path not in output


def test_short_heavy_root_keeps_linker_lock_and_mkdir_reasons(gated_build_stderr):
    stderr = "\n".join([
        "  = note: /usr/bin/ld: cannot find -L/data/target/deps",
        "          undefined reference to `fixture_symbol'",
        "error: failed to open: /data/target/.cargo-build-lock",
        "Caused by:",
        "  Permission denied (os error 13)",
        "mkdir: cannot create directory ‘/data/cargo-target/buildctl’: Permission denied",
    ])
    output = gated_build_stderr("/data", stderr)

    assert output == stderr.replace(
        "/data/target/deps", "[redacted]"
    ).replace(
        "/data/target/.cargo-build-lock", "[redacted]"
    ).replace(
        "‘/data/cargo-target/buildctl’", "[redacted]"
    )


@pytest.mark.parametrize("resolved", ["/src", "/"])
def test_resolved_heavy_root_also_requires_a_path_start(gated_build_stderr, monkeypatch, resolved):
    resolve = Path.resolve

    def resolve_fixture_root(path, *args, **kwargs):
        return Path(resolved) if path == Path("/data") else resolve(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve_fixture_root)
    source = "--> crates/build/src/mod.rs:7:3\nlet x = a / b;"
    stderr = f"{source}\n-L/data/private"
    expected = f"{source}\n-L[redacted]"
    if resolved != "/":
        stderr += f"\n-L{resolved}/private"
        expected += "\n-L[redacted]"
    assert gated_build_stderr("/data", stderr) == expected


def test_nul_in_heavy_root_falls_back_to_masking_policy_path(gated_build_stderr):
    assert gated_build_stderr(
        "/data\x00/target", "error: failed to read {policy}\nCaused by: invalid path"
    ) == "error: failed to read [redacted]\nCaused by: invalid path"


def test_policy_without_trusted_gate_refuses_before_any_build(setup):
    bridge, runner, env = setup
    install_policy(env.home / ".config/build/heavy-build.conf")
    with pytest.raises(BuildctlError, match="heavy-build policy") as caught:
        bridge.deploy()
    assert str(env.home) not in str(caught.value)
    assert str(bridge.repo) not in str(caught.value)
    assert not any("worktree" in args for args, _, _ in runner.calls)
    assert runner.gate_calls == []
    assert runner.installed is None


def test_without_policy_the_build_is_unchanged(setup):
    bridge, runner, _ = setup
    install_trusted_gate(bridge)
    bridge.deploy()
    assert runner.gate_calls == []
    (args, _, build_env), = [c for c in runner.calls if "cargo" in c[0]]
    assert args[:4] == ["nice", "-n", "10", "cargo"]
    assert build_env["CARGO_TARGET_DIR"].endswith("/target")

@pytest.mark.parametrize("selection", ["off", "auto"])
def test_native_harness_settings_are_independent(setup, selection):
    _, _, env = setup
    env.state_root.mkdir(parents=True)
    for name in ("pi", "opencode"):
        path = env.state_root / f"{name}.toml"
        path.write_text(f'binary = "{selection}"\n')
        path.chmod(0o600)
    assert env.pi_settings() == {"BRIDGE_PI_BIN": selection}
    assert env.opencode_settings() == {"BRIDGE_OPENCODE_BIN": selection}
