from unittest.mock import Mock

import pytest

from buildctl.cli import main


def test_secrets_execs_launch_binary_without_loading_registry(monkeypatch):
    execute = Mock()
    monkeypatch.setenv("BRIDGE_SECRET_BRIDGE", "/launch/bin/build-bridge")
    monkeypatch.setattr("os.execv", execute)
    assert main(["--env", "prod", "secrets", "get", "--id", "sec_fixture"]) == 0
    execute.assert_called_once_with(
        "/launch/bin/build-bridge",
        ["/launch/bin/build-bridge", "secrets", "get", "--env", "prod", "--id", "sec_fixture"],
    )


def test_secrets_missing_launch_fails_closed(monkeypatch, capsys):
    monkeypatch.delenv("BRIDGE_SECRET_BRIDGE", raising=False)
    assert main(["--env", "dev", "secrets", "get", "--id", "sec_fixture"]) == 1
    assert capsys.readouterr().err == "unauthorized\n"


def test_secrets_malformed_arguments_use_fixed_diagnostic(capsys):
    with pytest.raises(SystemExit) as result:
        main(["--env", "dev", "secrets", "get", "--unexpected", "private-request"])
    assert result.value.code == 2
    assert capsys.readouterr().err == "invalid_arguments\n"


@pytest.mark.parametrize(
    ("args", "forwarded"),
    [
        (
            [
                "stage-task", "--stdin", "--target", "comment", "--draft-id", "draft-id",
                "--request-id", "request-id", "--name", "fixture label", "--task-id", "task-id",
                "--ttl-seconds", "60",
            ],
            [
                "stage-task", "--env", "prod", "--stdin", "--target", "comment",
                "--draft-id", "draft-id", "--request-id", "request-id", "--name", "fixture label",
                "--task-id", "task-id", "--ttl-seconds", "60",
            ],
        ),
        (
            ["stage-status", "--request-id", "request-id"],
            ["stage-status", "--env", "prod", "--request-id", "request-id"],
        ),
    ],
)
def test_stage_forwards_only_metadata_to_launch_binary(monkeypatch, args, forwarded):
    binary = "/launch/bin/build-bridge"
    execute = Mock()
    monkeypatch.setenv("BRIDGE_SECRET_BRIDGE", binary)
    monkeypatch.setenv("BRIDGE_SECRET_STAGE_TOKEN", "synthetic-stage-marker")
    monkeypatch.setattr("os.execv", execute)
    assert main(["--env", "prod", "secrets", *args]) == 0
    execute.assert_called_once_with(binary, [binary, "secrets", *forwarded])


@pytest.mark.parametrize("extra", [["--value", "input-marker"], ["--file", "input-marker"]])
def test_stage_rejects_value_sources_without_forwarding(monkeypatch, capsys, extra):
    execute = Mock()
    monkeypatch.setattr("os.execv", execute)
    with pytest.raises(SystemExit) as result:
        main([
            "--env", "dev", "secrets", "stage-task", "--stdin", "--target", "new_body",
            "--draft-id", "draft-id", "--request-id", "request-id", "--name", "label", *extra,
        ])
    assert result.value.code == 2
    assert capsys.readouterr() == ("", "invalid_arguments\n")
    execute.assert_not_called()


def test_stage_missing_draft_id_uses_fixed_argument_error(capsys):
    with pytest.raises(SystemExit) as result:
        main([
            "--env", "dev", "secrets", "stage-task", "--stdin", "--target", "new_body",
            "--request-id", "00000000-0000-4000-8000-000000000002", "--name", "fixture label",
        ])
    assert result.value.code == 2
    assert capsys.readouterr() == ("", "invalid_arguments\n")
