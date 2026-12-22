"""Build diagnostics use synthetic subprocess results, never a real compiler."""

import json
from pathlib import Path
import subprocess
import sys
from time import process_time
from unittest.mock import Mock
from urllib.parse import quote

import pytest

from buildctl.bridge import install_diagnostics
from buildctl.runtime import BuildctlError, Runner, diagnostic_tail, redact

CARGO = [
    "nice",
    "-n",
    "10",
    "cargo",
    "build",
    "--release",
    "--locked",
    "--bin",
    "build-bridge",
]
STATE_ROOT = Path("/fixture/state")
DIAGNOSTIC_PROBE_TIMEOUT = 10


def install_diagnostic_tail(text):
    return install_diagnostics(text.encode("utf-8"), state_roots=(STATE_ROOT,))[0]


def worker_diagnostic_tail(text):
    return diagnostic_tail(text.encode("utf-8"), state_roots=(STATE_ROOT,))


def cargo_diagnostic_tail(text):
    return diagnostic_tail(text.encode("utf-8"), state_roots=(STATE_ROOT,), cargo=True)


DIAGNOSTIC_TAILS = [install_diagnostic_tail, worker_diagnostic_tail, cargo_diagnostic_tail]


@pytest.mark.parametrize("redactor", [redact, install_diagnostic_tail])
@pytest.mark.parametrize(("channel", "visible"), [
    ("dev", "dev"),
    ("prod", "prod"),
    ("fixture-unknown-channel", "[redacted]"),
])
def test_only_public_launch_channel_values_skip_redaction(monkeypatch, redactor, channel, visible):
    monkeypatch.setenv("BRIDGE_SECRET_CHANNEL", channel)
    monkeypatch.setenv("BRIDGE_SESSION_SECRET", "fixture-launch-credential")
    monkeypatch.setenv("BRIDGE_API_TOKEN", "fixture-api-credential")
    monkeypatch.setenv("BRIDGE_PRIVATE_KEY", "fixture-key-material")

    assert redactor(
        f"channel {channel}: fixture-launch-credential fixture-api-credential fixture-key-material"
    ) == f"channel {visible}: [redacted] [redacted] [redacted]"


@pytest.mark.parametrize("redactor", [redact, install_diagnostic_tail])
def test_other_credential_variables_can_still_mask_a_channel_name(monkeypatch, redactor):
    monkeypatch.setenv("BRIDGE_SECRET_CHANNEL", "dev")
    monkeypatch.setenv("BRIDGE_SESSION_SECRET", "dev")

    assert redactor("channel dev") == "channel [redacted]"


def test_inherited_credentials_keep_separate_masks_when_adjacent(monkeypatch):
    monkeypatch.setenv("BRIDGE_SESSION_SECRET", "fixture-alpha")
    monkeypatch.setenv("BRIDGE_API_TOKEN", "sample-beta")
    monkeypatch.setenv("BRIDGE_OTHER_SECRET", "sample-multiline\ncontinuation")

    assert redact("fixture-alphafixture-alphasample-beta / sample-multiline\ncontinuation") == (
        "[redacted][redacted][redacted] / [redacted]"
    )


def test_inherited_credentials_mask_overlapping_occurrences_on_large_input(monkeypatch):
    size = 512 * 1024
    monkeypatch.setenv("BRIDGE_SESSION_SECRET", "x" * (size // 5))
    monkeypatch.setenv("BRIDGE_API_TOKEN", "x" * (size // 9))
    text = "x" * size + " operation failed"

    start = process_time()
    assert redact(text) == "[redacted] operation failed"
    assert process_time() - start < 1.5


def test_failed_build_shows_only_last_40_redacted_stderr_lines(monkeypatch):
    monkeypatch.setenv("HOME", str(STATE_ROOT.parent))
    stderr = "\n".join(f"compiler message {index}" for index in range(60))
    stderr += (
        "\ntoken=synthetic-diagnostic-secret\nerror: unresolved import\n"
        " --> src/bin/relay.rs:10:7\n"
        " --> /opt/rust/registry/crate/src/lib.rs:12:9\n"
        f" --> {STATE_ROOT}/.buildctl-build-fixture/source/bridge/src/main.rs:18:5\n"
        f'note: could not read "{STATE_ROOT}/private device/identity.json"\n'
        f"note: see /opt/logs/compiler.txt; could not read {STATE_ROOT}/private-state/config.json\n"
        "note: see https://bridge.example.invalid/app/#/pair/fixture-pairing-code\n"
        "note: could not open ~/state/private-home-relative/config.json\n"
    )
    result = subprocess.CompletedProcess(CARGO, 101, b"stdout must stay hidden", stderr.encode())
    run = Mock(return_value=result)
    monkeypatch.setattr("buildctl.runtime.subprocess.run", run)
    with pytest.raises(BuildctlError) as caught:
        Runner().run(CARGO, diagnostics=True, diagnostic_roots=(STATE_ROOT,))
    output = str(caught.value)
    assert run.call_args.kwargs["text"] is False
    assert "error: unresolved import" in output
    assert "compiler message 0\n" not in output
    assert "compiler message 28\n" not in output
    assert "compiler message 29\n" in output
    assert " --> src/bin/relay.rs:10:7" in output
    assert " --> /opt/rust/registry/crate/src/lib.rs:12:9" in output
    assert " --> [redacted]/bridge/src/main.rs:18:5" in output
    assert "/opt/logs/compiler.txt" in output
    assert "stdout must stay hidden" not in output
    assert all(fragment not in output for fragment in (
        "synthetic-diagnostic-secret", str(STATE_ROOT), "private device", "private-state",
        "fixture-pairing-code", "private-home-relative",
    ))


@pytest.mark.parametrize("prefix", ["-I", "-L", "\x1b[1m", "0"])
@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_diagnostics_find_state_paths_after_letters_and_digits(prefix, redactor):
    output = redactor(f"error: could not read {prefix}{STATE_ROOT}/fixture-private\n")

    assert str(STATE_ROOT) not in output
    assert "fixture-private" not in output
    assert f"{prefix}[redacted]" in output


def test_successful_build_diagnostics_stay_quiet(monkeypatch, capsys):
    result = subprocess.CompletedProcess(CARGO, 0, b"build stdout", b"build warning")
    monkeypatch.setattr("buildctl.runtime.subprocess.run", Mock(return_value=result))
    assert Runner().run(CARGO, diagnostics=True).returncode == 0
    assert capsys.readouterr() == ("", "")


def test_other_command_failure_still_suppresses_diagnostics(monkeypatch):
    result = subprocess.CompletedProcess(["git"], 1, "", "private response")
    monkeypatch.setattr("buildctl.runtime.subprocess.run", Mock(return_value=result))
    with pytest.raises(BuildctlError) as caught:
        Runner().run(["git"])
    assert "private response" not in str(caught.value)


@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_oversized_diagnostic_line_is_omitted_after_detection(redactor):
    output = redactor('password="' + "x" * 100000 + '\ncontinued-value"\nerror: useful diagnostic\n')
    assert "oversized" in output
    assert "continued-value" not in output
    assert "error: useful diagnostic" in output
    assert len(output) < 4096


def test_diagnostics_hide_secret_value_on_following_line():
    output = worker_diagnostic_tail(
        "identity_private_key_b64:\nsynthetic-next-line-value\nerror: broken build\n"
    )
    assert "synthetic-next-line-value" not in output
    assert "error: broken build" in output


@pytest.mark.parametrize(
    "template",
    [
        "token={first}",
        "{first}",
        "password='{first}'",
        'password="{first} {second}"',
        "Authorization: Bearer {first}",
        "identity_private_key_b64:\n{first} {second}",
        "https://{first}:{second}@bridge.example.invalid/status",
        "/fixture/state/{first}/{second}",
        "password='{first} {second} https://bridge.example.invalid/{third}'",
        'password="{first} {second} /fixture/state/{third}"',
        "token=https://{first}:{second};{third}@bridge.example.invalid/status",
        "identity_file=/fixture/state/{first} {second}/private-{third}",
    ],
)
@pytest.mark.parametrize(
    ("layout", "location_fragments"),
    [
        ("{secret}", ()),
        ("{url}/{encoded_secret}", ("location-user", "location-value", "location-host.invalid", "url-path-tag")),
        ("{secret} {url}", ("location-user", "location-value", "location-host.invalid", "url-path-tag")),
        ("{url} {secret}", ("location-user", "location-value", "location-host.invalid", "url-path-tag")),
        ("{quoted_path}", ("state-location-tag", "state-leaf-tag")),
        ("{secret} {path}/state-leaf-tag", ("state-location-tag", "state-leaf-tag")),
        ("{path}/state-leaf-tag {secret}", ("state-location-tag", "state-leaf-tag")),
    ],
)
@pytest.mark.parametrize(
    ("first", "second", "third"),
    [
        ("piece-alpha-173", "piece-beta-592", "piece-gamma-084"),
        ("sample_17-quad", "sample_29-pent", "sample_36-hex"),
    ],
)
@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_diagnostics_hide_every_credential_fragment(
    template, layout, location_fragments, first, second, third, redactor, monkeypatch,
):
    secret = template.format(first=first, second=second, third=third)
    if template == "{first}":
        monkeypatch.setenv("FIXTURE_SECRET", first)
    path = "/fixture/state/state-location-tag"
    input_line = layout.format(
        secret=secret,
        url="https://location-user:location-value@location-host.invalid/url-path-tag",
        encoded_secret=quote(secret, safe=""),
        path=path,
        quoted_path=json.dumps(f"{path}/{secret}/state-leaf-tag"),
    )
    output = redactor(f"{input_line}\nerror: permission denied\n")

    assert "error: permission denied" in output
    assert all(fragment not in output for fragment in (first, second, third, *location_fragments))


@pytest.mark.parametrize(
    "stderr",
    [
        'token=fixture-initial password="fixture-opening\nfixture-continuation"',
        "Bearer Bearer\nfixture-continuation",
    ],
)
def test_install_diagnostics_detect_overlapping_multiline_fields(stderr):
    output = install_diagnostic_tail(f"{stderr}\nerror: permission denied\n")

    assert "fixture-" not in output
    assert "error: permission denied" in output


@pytest.mark.parametrize("quote", ["'", '"'], ids=["single", "double"])
def test_install_diagnostics_do_not_end_closed_credential_on_failure_prefix(quote):
    stderr = "\n".join([
        f"password={quote}fixture-opening",
        "install failed: fixture-value",
        f"fixture-continuation{quote}",
        "install failed: cannot write service unit",
    ])
    output = install_diagnostic_tail(stderr)

    assert "fixture-" not in output
    assert output.endswith("install failed: cannot write service unit")


def test_install_diagnostics_mask_to_end_without_terminal_failure_record():
    output = install_diagnostic_tail(
        'password="fixture-opening\n'
        'install failed: fixture-interior\n'
        'fixture-continuation\n'
    )

    assert output.splitlines() == ["password=[redacted]", "[redacted]", "[redacted]"]


def test_install_diagnostics_process_dense_oversized_line_promptly():
    # Run only the formatter in a child so a slowdown fails within the timeout.
    result = subprocess.run(
        [sys.executable, "-c", """
from time import process_time

from buildctl.bridge import install_diagnostics

field = "token=fixture-credential "
line = field * (512 * 1024 // len(field)) + "x" * (512 * 1024 % len(field))
stderr = line + ' password="fixture-opening\\nfixture-continuation"\\n'
start = process_time()
output, _ = install_diagnostics((stderr + "install failed: cannot write service unit").encode())
elapsed = process_time() - start
assert elapsed < 0.9, f"formatter used {elapsed:.3f}s of CPU time"
print(output)
"""],
        capture_output=True, text=True, timeout=DIAGNOSTIC_PROBE_TIMEOUT, check=True,
    )

    assert result.stdout.splitlines() == [
        "[oversized diagnostic line omitted]",
        "[redacted]",
        "install failed: cannot write service unit",
    ]


@pytest.mark.parametrize(
    "pattern",
    [
        "a.", ".", "/./", "0://", "token=fixture secret:fixture password=fixture ",
        "Bearer fixture ", 'password="fixture" identity=\'fixture\' ',
        "eyJ-", "-----BEGIN ", "-----END ", "x",
        "install failed; not installing; ",
    ],
    ids=[
        "dotted-schemes", "dotted-paths", "slash-paths", "invalid-schemes", "fields", "bearer",
        "quotes", "jwt", "private-key-begin", "private-key-end", "inherited", "recovery",
    ],
)
@pytest.mark.parametrize("width", [512 * 1024, 128], ids=["oversized-line", "short-lines"])
@pytest.mark.parametrize("mode", ["install", "worker", "cargo"])
def test_diagnostic_detectors_finish_on_large_input(pattern, width, mode):
    result = subprocess.run(
        [sys.executable, "-c", """
import os
import sys
from pathlib import Path
from time import process_time

from buildctl.bridge import install_diagnostics
from buildctl.runtime import diagnostic_tail

pattern, width, mode = sys.argv[1], int(sys.argv[2]), sys.argv[3]
line = pattern * (width // len(pattern))
line += "x" * (width - len(line))
if pattern == "x":
    os.environ["FIXTURE_SECRET"] = pattern * (width // 2)
diagnostics = (line + "\\n") * (512 * 1024 // width)
if pattern == "-----END ":
    diagnostics = "-----BEGIN PRIVATE KEY-----\\n" + diagnostics + "-----END PRIVATE KEY-----\\n"
start = process_time()
stderr = (diagnostics + "install failed: cannot write service unit").encode()
if mode == "install":
    output, _ = install_diagnostics(stderr)
elif mode == "worker":
    output = diagnostic_tail(stderr)
else:
    output = diagnostic_tail(stderr, state_roots=(Path("/fixture/state"),), cargo=True)
elapsed = process_time() - start
assert elapsed < 1.5, f"formatter used {elapsed:.3f}s of CPU time"
print(output.splitlines()[-1])
""", pattern, str(width), mode],
        capture_output=True, text=True, timeout=DIAGNOSTIC_PROBE_TIMEOUT, check=True,
    )

    assert result.stdout.splitlines() == ["install failed: cannot write service unit"]


@pytest.mark.parametrize("quote", ["'", '"'], ids=["single", "double"])
@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_diagnostics_hide_quoted_path_when_opener_is_outside_tail(quote, redactor):
    lines = [
        f"{quote}/fixture/state/opening",
        f"fixture-secret-continuation{quote}",
        *(["diagnostic note"] * 38),
        "install failed: cannot write service unit",
    ]

    output = redactor("\n".join(lines))

    assert "fixture-secret-continuation" not in output
    assert len(output.splitlines()) == 40
    assert output.endswith("install failed: cannot write service unit")


@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_diagnostics_hide_private_key_when_begin_marker_is_outside_tail(redactor):
    label = "PRIVATE KEY"
    lines = [
        f"-----BEGIN {label}-----",
        *(["fixture-private-key-content"] * 41),
        f"-----END {label}-----",
        "install failed: cannot write service unit",
    ]

    output = redactor("\n".join(lines))

    assert output.splitlines() == ["[redacted]"] * 39 + [lines[-1]]


@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_diagnostics_merge_overlapping_inherited_values_across_line_boundary(redactor, monkeypatch):
    lines = [
        "fixture-edge", "fixture-link", "fixture-edge", "fixture-link", "fixture-edge",
        *(["diagnostic note"] * 37),
        "install failed: cannot write service unit",
    ]
    monkeypatch.setenv("FIXTURE_SECRET", "\n".join(lines[:3]))

    output = redactor("\n".join(lines))

    assert output.splitlines() == ["[redacted]", "[redacted]", *lines[5:]]


@pytest.mark.parametrize(("opener", "closer"), [
    ('password="fixture-opening', 'fixture-continuation"'),
    ("password='fixture-opening", "fixture-continuation'"),
    ('"/fixture/state/fixture-opening', 'fixture-continuation"'),
    ("'/fixture/state/fixture-opening", "fixture-continuation'"),
])
@pytest.mark.parametrize("filler", [1, 2, 5, 10, 20, 24])
@pytest.mark.parametrize("redactor", DIAGNOSTIC_TAILS)
def test_diagnostics_hide_multiline_fragments_at_tail_cutoffs(opener, closer, filler, redactor):
    lines = [
        opener,
        *["fixture-interior"] * 24,
        closer,
        *["diagnostic note"] * (39 - filler),
        "error: broken build",
    ]

    output = redactor("\n".join(lines))

    assert "fixture-" not in output
    assert len(output.splitlines()) == 40
    assert output.endswith("error: broken build")


def test_install_diagnostics_hide_jwt_after_internal_segment_boundary():
    output = install_diagnostic_tail(
        "status marker-eyJfixture.fixturePayload.fixtureSignature is invalid\n"
        "install failed: cannot write service unit\n"
    )

    assert output.splitlines() == [
        "status marker-[redacted] is invalid",
        "install failed: cannot write service unit",
    ]
