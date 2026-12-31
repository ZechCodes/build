"""The dev TURN report runs only in the hosted dev app."""

import json
from unittest.mock import Mock

import pytest

from buildctl.cli import main


REPORT = ["turn", "report"]
DEV_REPORT = ["--env", "dev", *REPORT]


@pytest.mark.parametrize(("context", "month", "expected_context"), [
    ([], [], "dev-operator"),
    (["--context", "other-dev-operator"], ["--month", "2026-12"], "other-dev-operator"),
])
def test_dev_turn_report_reads_the_app_database(
    tmp_path, capsys, monkeypatch, context, month, expected_context,
):
    monkeypatch.setenv("DEV_CONTEXT", "dev-operator")
    payload = {
        "month": "2026-12",
        "accounts": [{"account_id": "81dc4b8d-7551-44e0-a39b-117c5241d412", "egress_bytes": 1800}],
        "untagged_bytes": 1400, "median_egress_bytes": 1800, "max_egress_bytes": 1800,
        "max_reporting_delay_seconds": 300, "estimated": True,
    }
    runner = Mock()
    runner.run.return_value.stdout = json.dumps(payload)

    assert main([*DEV_REPORT, *month, *context], home=tmp_path, runner=runner) == 0

    runner.run.assert_called_once_with([
        "kubectl", "--context", expected_context,
        "--namespace", "build-dev", "exec", "deployment/build-app", "--container", "app",
        "--", "python", "-m", "buildapp.turn_usage", "report", *month,
    ])
    assert json.loads(capsys.readouterr().out) == payload


@pytest.mark.parametrize("args", [
    ["--env", "prod", *REPORT, "--context", "do-nyc1-production-hosting"],
    DEV_REPORT,
])
def test_turn_report_requires_dev_and_an_explicit_context(tmp_path, monkeypatch, args):
    monkeypatch.delenv("DEV_CONTEXT", raising=False)
    runner = Mock()
    assert main(args, home=tmp_path, runner=runner) == 1
    runner.run.assert_not_called()


@pytest.mark.parametrize("month", ["2026-1", "2026-00", "2026-13", "0000-01", "9999-12", "2026-01-01"])
def test_invalid_turn_report_month_rejected_locally(tmp_path, month):
    runner = Mock()
    with pytest.raises(SystemExit) as exit_info:
        main([*DEV_REPORT, "--context", "dev", "--month", month], home=tmp_path, runner=runner)
    assert exit_info.value.code == 2
    runner.run.assert_not_called()


@pytest.mark.parametrize("stdout", ["raw provider failure", '["raw provider failure"]'])
def test_turn_report_hides_invalid_output(tmp_path, capsys, stdout):
    runner = Mock()
    runner.run.return_value.stdout = stdout
    assert main([*DEV_REPORT, "--context", "dev"], home=tmp_path, runner=runner) == 1
    output = capsys.readouterr()
    assert output.out == ""
    assert "could not read the TURN usage result" in output.err
    assert "raw provider failure" not in output.err
