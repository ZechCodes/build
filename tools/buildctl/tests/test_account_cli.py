"""Use a fake runner to verify the account operator entry point."""

from io import StringIO
import json
import subprocess
from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest

from buildctl.cli import main
from buildctl.runtime import BuildctlError


USER = UUID("81dc4b8d-7551-44e0-a39b-117c5241d412")
ARGS = ["account", "set", "--user-id", str(USER)]
KUBE = ["kubectl", "--context", "dev-operator", "--namespace", "build-dev"]
WHOAMI = [*KUBE, "auth", "whoami", "-o", "json"]
PROD_CONTEXT = "do-nyc1-production-hosting"
PROD_KUBE = ["kubectl", "--context", PROD_CONTEXT, "--namespace", "8ly"]
PROD_WHOAMI = [*PROD_KUBE, "auth", "whoami", "-o", "json"]
PROD_SET = ["--env", "prod", *ARGS, "--type", "admin", "--context", PROD_CONTEXT]
PROD_CONFIRM = ["--confirm-user-id", str(USER)]
LAUNCH_CHANNELS = ("prod", "dev", "fixture-unknown-channel")


@pytest.mark.parametrize("channel", LAUNCH_CHANNELS)
@pytest.mark.parametrize("short_first", [True, False], ids=["short-first", "long-first"])
@pytest.mark.parametrize("failure", [False, True], ids=["json", "stderr"])
def test_overlapping_inherited_credentials_are_fully_masked(
    tmp_path, capsys, monkeypatch, channel, short_first, failure,
):
    long_value = f"fixture-head-{channel}-fixture-tail"
    credentials = [("BRIDGE_SECRET_CHANNEL", channel)]
    if channel in {"dev", "prod"}:
        credentials.append(("BRIDGE_SESSION_SECRET", channel))
    credentials.append(("BRIDGE_API_TOKEN", long_value))
    for name, value in credentials if short_first else reversed(credentials):
        monkeypatch.setenv(name, value)

    runner = Mock()
    if failure:
        runner.run.side_effect = BuildctlError(f"could not contact operator {long_value}")
    else:
        runner.run.side_effect = [
            Mock(stdout='{"status":{"userInfo":{"username":"fixture-operator"}}}'),
            Mock(stdout=json.dumps({"operator": long_value})),
        ]
    args = ["--env", "dev", *ARGS, "--context", "dev-operator", "--type", "admin"]
    code = main(args, home=tmp_path, runner=runner)
    output = capsys.readouterr()

    if failure:
        assert code == 1
        assert output.out == ""
        assert output.err == "buildctl: could not contact operator [redacted]\n"
    else:
        assert code == 0
        assert output.err == ""
        assert json.loads(output.out) == {"operator": "[redacted]"}


@pytest.mark.parametrize("launch_channel", LAUNCH_CHANNELS)
def test_account_set_uses_explicit_dev_context_and_authenticated_actor(
    tmp_path, capsys, monkeypatch, launch_channel,
):
    monkeypatch.setenv("BRIDGE_SECRET_CHANNEL", launch_channel)
    runner = Mock()
    payload = {"changed": True, "dry_run": True, "environment": "dev"}
    exec_args = [
        *KUBE, "exec", "deployment/build-app", "--container", "app", "--",
        "python", "-m", "buildapp.account_policy", "set", "--env", "dev",
        "--user-id", str(USER), "--actor", "kubernetes:someone@example.com",
        "--tunnel-access", "on", "--dry-run",
    ]
    runner.run.side_effect = [
        subprocess.CompletedProcess(
            WHOAMI, 0, '{"status":{"userInfo":{"username":"someone@example.com"}}}', "",
        ),
        subprocess.CompletedProcess(exec_args, 0, json.dumps(payload), ""),
    ]
    code = main(
        ["--env", "dev", *ARGS, "--context", "dev-operator", "--tunnel-access", "on", "--dry-run"],
        home=tmp_path, runner=runner,
    )
    assert code == 0
    assert [call.args[0] for call in runner.run.call_args_list] == [WHOAMI, exec_args]
    assert json.loads(capsys.readouterr().out) == payload


def test_account_set_allows_type_only_and_uses_dev_context_environment(tmp_path, monkeypatch):
    monkeypatch.setenv("DEV_CONTEXT", "dev-operator")
    runner = Mock()
    runner.run.side_effect = [
        Mock(stdout='{"status":{"userInfo":{"username":"someone@example.com"}}}'),
        Mock(stdout='{"changed": true}'),
    ]
    assert main(["--env", "dev", *ARGS, "--type", "admin"], home=tmp_path, runner=runner) == 0
    assert runner.run.call_args_list[0].args[0] == WHOAMI
    assert runner.run.call_args_list[1].args[0][-2:] == ["--type", "admin"]


@pytest.mark.parametrize("options", [[], ["--dry-run"]])
def test_account_set_refuses_prod_before_running_any_command(tmp_path, capsys, options):
    runner = Mock()
    assert main(
        ["--env", "prod", *ARGS, "--type", "admin", *options], home=tmp_path, runner=runner,
    ) == 1
    assert "refused" in capsys.readouterr().err
    runner.run.assert_not_called()


@pytest.mark.parametrize("launch_channel", LAUNCH_CHANNELS)
def test_account_set_requires_context_and_valid_identity_before_exec(
    tmp_path, monkeypatch, capsys, launch_channel,
):
    monkeypatch.setenv("BRIDGE_SECRET_CHANNEL", launch_channel)
    monkeypatch.delenv("DEV_CONTEXT", raising=False)
    runner = Mock()
    args = ["--env", "dev", *ARGS, "--type", "admin"]
    assert main(args, home=tmp_path, runner=runner) == 1
    assert "account set requires an explicit dev Kubernetes context" in capsys.readouterr().err
    runner.run.assert_not_called()

    runner.run.return_value = Mock(stdout='{"status":{"userInfo":{}}}')
    assert main([*args, "--context", "dev-operator"], home=tmp_path, runner=runner) == 1
    assert "identity" in capsys.readouterr().err
    runner.run.assert_called_once_with(WHOAMI)


@pytest.mark.parametrize("options", [
    [],
    ["--tunnel-access", "maybe"],
    ["--build-webrtc", "maybe"],
    ["--build-tunnel", "off", "--tunnel-access", "on"],
    ["--user-id", "broken"],
    pytest.param(
        ["--context", "dev-operator", "--type", "admin", "--authorize-prod", *PROD_CONFIRM],
        id="dev-prod-confirmation",
    ),
])
def test_account_set_rejects_invalid_arguments(tmp_path, options):
    runner = Mock()
    runner.run.side_effect = AssertionError("invalid arguments reached the subprocess runner")
    with pytest.raises(SystemExit) as exit_info:
        main(["--env", "dev", *ARGS, *options], home=tmp_path, runner=runner)
    assert exit_info.value.code == 2
    runner.run.assert_not_called()


@pytest.mark.parametrize("launch_channel", LAUNCH_CHANNELS)
def test_account_lookup_refuses_dev_before_contacting_cluster(
    tmp_path, capsys, monkeypatch, launch_channel,
):
    monkeypatch.setenv("BRIDGE_SECRET_CHANNEL", launch_channel)
    monkeypatch.setattr("sys.stdin", StringIO("fixture@example.com\n"))
    runner = Mock()
    runner.run.side_effect = AssertionError("dev lookup reached the subprocess runner")
    args = ["--env", "dev", "account", "lookup", "--context", "dev-operator"]
    assert main(args, home=tmp_path, runner=runner) == 1
    assert "account lookup requires --env prod" in capsys.readouterr().err
    runner.run.assert_not_called()


@pytest.mark.parametrize(("extra", "message"), [
    (PROD_CONFIRM, "--authorize-prod"),
    (["--authorize-prod"], "--confirm-user-id"),
    (["--authorize-prod", "--confirm-user-id", str(uuid4())], "--confirm-user-id"),
    (["--authorize-prod", *PROD_CONFIRM, "--context", "dev-operator"], "context"),
])
def test_prod_set_refuses_before_contacting_cluster(tmp_path, capsys, extra, message):
    runner = Mock()
    assert main([*PROD_SET, *extra], home=tmp_path, runner=runner) == 1
    assert message in capsys.readouterr().err
    runner.run.assert_not_called()


def test_prod_set_refuses_implicit_context(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("DEV_CONTEXT", PROD_CONTEXT)
    runner = Mock()
    assert main([*PROD_SET[:-2], "--authorize-prod", *PROD_CONFIRM], home=tmp_path, runner=runner) == 1
    assert "context" in capsys.readouterr().err
    runner.run.assert_not_called()


@pytest.mark.parametrize("mode", [[], ["--dry-run"]])
def test_prod_set_forwards_confirmation_and_authenticated_actor(tmp_path, capsys, mode):
    runner = Mock()
    payload = {"changed": True, "environment": "prod", "dry_run": bool(mode)}
    runner.run.side_effect = [
        Mock(stdout='{"status":{"userInfo":{"username":"fixture-operator"}}}'),
        Mock(stdout=json.dumps(payload)),
    ]
    assert main([*PROD_SET, "--authorize-prod", *PROD_CONFIRM, *mode], home=tmp_path, runner=runner) == 0
    assert [call.args[0] for call in runner.run.call_args_list] == [
        PROD_WHOAMI,
        [*PROD_KUBE, "exec", "deployment/build-app", "--container", "app", "--",
         "python", "-m", "buildapp.account_policy", "set", "--env", "prod", "--user-id", str(USER),
         "--actor", "kubernetes:fixture-operator", "--authorize-prod", *PROD_CONFIRM, "--type", "admin", *mode],
    ]
    assert json.loads(capsys.readouterr().out) == payload


@pytest.mark.parametrize("launch_channel", LAUNCH_CHANNELS)
def test_prod_lookup_passes_email_only_on_exec_stdin(
    tmp_path, monkeypatch, capsys, caplog, launch_channel,
):
    monkeypatch.setenv("BRIDGE_SECRET_CHANNEL", launch_channel)
    email = "fixture@example.com"
    monkeypatch.setattr("sys.stdin", StringIO(email + "\n"))
    payload = {"environment": "prod", "user_id": str(USER), "active": True}
    runner = Mock()
    runner.run.return_value = Mock(stdout=json.dumps(payload))
    args = ["--env", "prod", "account", "lookup", "--context", PROD_CONTEXT]
    assert main(args, home=tmp_path, runner=runner) == 0
    runner.run.assert_called_once_with(
        [*PROD_KUBE, "exec", "-i", "deployment/build-app", "--container", "app", "--",
         "python", "-m", "buildapp.account_policy", "lookup", "--env", "prod"],
        input_text=email + "\n",
    )
    out = capsys.readouterr()
    assert json.loads(out.out) == payload
    assert email not in out.out + out.err + caplog.text
    assert str(USER) not in out.err + caplog.text
    assert list(tmp_path.iterdir()) == []


def test_prod_lookup_refuses_wrong_context(tmp_path, capsys):
    runner = Mock()
    assert main(["--env", "prod", "account", "lookup", "--context", "dev-operator"],
                home=tmp_path, runner=runner) == 1
    assert "context" in capsys.readouterr().err
    runner.run.assert_not_called()


@pytest.mark.parametrize("options", [
    ["--type", "member"],
    ["--build-webrtc", "off", "--build-tunnel", "on", "--dry-run"],
    ["--build-tunnel", "off"],
    ["--plan", "invite_preview", "--turn-limit-bytes", "25000000000", "--tunnel-limit", "0"],
    ["--plan", "default", "--turn-limit-bytes", "default", "--tunnel-limit", "default", "--dry-run"],
])
def test_set_forwards_independent_role_plan_and_limit_updates(tmp_path, options):
    runner = Mock()
    runner.run.side_effect = [
        Mock(stdout='{"status":{"userInfo":{"username":"fixture-operator"}}}'),
        Mock(stdout='{"changed":true}'),
    ]
    args = ["--env", "dev", *ARGS, "--context", "dev-operator", *options]
    assert main(args, home=tmp_path, runner=runner) == 0
    assert runner.run.call_args_list[1].args[0][-len(options):] == options
