"""HTTP configuration uses temporary homes and never loads TLS key contents."""

import json
import os
from pathlib import Path
from unittest.mock import Mock

import pytest

from buildctl.bridge import Bridge
from buildctl.cli import main
from buildctl.http_settings import saved_http_status
from buildctl.registry import load_registry
from buildctl.runtime import BuildctlError

REGISTRY = Path(__file__).parents[1] / "environments.toml"
SHA = "a" * 40


@pytest.fixture
def configured(tmp_path):
    env = load_registry(REGISTRY, tmp_path)["dev"]
    env.state_root.mkdir(parents=True)
    cert, key = env.state_root / "cert.pem", env.state_root / "key.pem"
    cert.touch(mode=0o600)
    key.touch(mode=0o600)
    values = {
        "bind": "127.0.0.1:9443",
        "origin": "https://bridge.example:9443",
        "tls_cert": str(cert),
        "tls_key": str(key),
        "allowed_origins": ["https://dev.getbuild.ing", "https://localhost:8443"],
    }
    write_config(env, values)
    return env, values


def write_config(env, values):
    path = env.state_root / "http.toml"
    path.write_text(
        "\n".join(f"{key} = {json.dumps(value)}" for key, value in values.items())
    )
    path.chmod(0o600)
    return path


def test_absent_config_strips_inherited_http_without_creating_state(tmp_path):
    env = load_registry(REGISTRY, tmp_path)["dev"]
    inherited = {"BRIDGE_HTTP_ENABLED": "true", "BRIDGE_HTTP_TLS_KEY": "ignored"}
    child = env.bridge_env(inherited)
    assert not any(key.startswith("BRIDGE_HTTP_") for key in child)
    assert inherited["BRIDGE_HTTP_ENABLED"] == "true"
    assert not env.state_root.exists()


def test_configured_environment_and_install(configured, monkeypatch):
    env, values = configured
    original_open = Path.open

    def refuse_key_read(path, *args, **kwargs):
        assert path != Path(values["tls_key"]), "buildctl must never open the TLS key"
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", refuse_key_read)
    expected = {
        "BRIDGE_HTTP_ENABLED": "true",
        "BRIDGE_HTTP_BIND": values["bind"],
        "BRIDGE_HTTP_ORIGIN": values["origin"],
        "BRIDGE_HTTP_TLS_CERT": values["tls_cert"],
        "BRIDGE_HTTP_TLS_KEY": values["tls_key"],
        "BRIDGE_HTTP_ALLOWED_ORIGINS": ",".join(values["allowed_origins"]),
    }
    child = env.bridge_env({"BRIDGE_HTTP_BIND": "ignored", "KEEP": "yes"})
    assert {
        key: value for key, value in child.items() if key.startswith("BRIDGE_HTTP_")
    } == expected
    assert child["KEEP"] == "yes"
    binary = env.binary_dir / SHA / "build-bridge"
    binary.parent.mkdir(parents=True)
    binary.write_text("fake executable; never run")
    binary.chmod(0o700)
    runner, service = Mock(), Mock()
    runner.run.return_value.returncode = 0
    runner.run.return_value.stderr = ""
    runner.capture.return_value.returncode = 0
    bridge = Bridge(env, runner, env.home, service=service)
    bridge.verify = Mock(return_value={"relay": "authenticated"})
    bridge.activate(SHA)
    install = runner.capture.call_args
    assert install.args[0] == [str(binary), "install-service", "--skip-linger"]
    assert all(install.kwargs["env"][key] == value for key, value in expected.items())


def test_optional_allowlist_and_ipv6(configured):
    env, values = configured
    values.pop("allowed_origins")
    values["bind"] = "[::1]:9443"
    values["origin"] = "https://[::1]:9443"
    write_config(env, values)
    child = env.bridge_env({})
    assert child["BRIDGE_HTTP_BIND"] == "[::1]:9443"
    assert "BRIDGE_HTTP_ALLOWED_ORIGINS" not in child


def test_allowlist_accepts_one_trailing_slash_for_bridge_canonicalization(configured):
    env, values = configured
    values["allowed_origins"] = ["HTTPS://App.Example:443/", "https://[::1]:8443/"]
    write_config(env, values)

    child = env.bridge_env({})
    assert child["BRIDGE_HTTP_ALLOWED_ORIGINS"] == ",".join(values["allowed_origins"])


INVALID_VALUES = [
    ("origin", "http://bridge.example"),
    ("origin", "https://bridge.example/path"),
    ("origin", "https://bridge.example/"),
    ("origin", "https://*.example"),
    ("origin", "https://bridge.example:0"),
    ("origin", "https://user@bridge.example"),
    ("origin", "https://bridge.example?query"),
    ("origin", "https://bridge.example#fragment"),
    ("origin", "https://bridge.example:\\bad"),
    ("origin", 42),
    ("bind", "*:9443"),
    ("bind", "127.0.0.1:0"),
    ("bind", "localhost:9443"),
    ("bind", "::1:9443"),
    ("bind", "127.0.0.1:65536"),
    ("bind", 42),
    ("tls_cert", "/outside/cert.pem"),
    ("tls_key", "/outside/key.pem"),
    ("tls_cert", "cert.pem"),
    ("tls_key", "key.pem"),
    ("tls_key", 42),
    ("unknown", "value"),
    ("allowed_origins", ["*"]),
    ("allowed_origins", ["http://app.example"]),
    ("allowed_origins", ["https://app.example/path"]),
    ("allowed_origins", ["https://app.example//"]),
    ("allowed_origins", ["https://app.example/?query"]),
    ("allowed_origins", "https://app.example"),
    ("allowed_origins", []),
    ("allowed_origins", ["https://app.example"] * 17),
    ("allowed_origins", [42]),
]


@pytest.mark.parametrize("field,value", INVALID_VALUES)
def test_invalid_settings_refused_before_mutation(configured, field, value):
    env, values = configured
    values[field] = value
    write_config(env, values)
    assert_refused_without_mutation(env)


def assert_refused_without_mutation(env):
    before = sorted(env.home.rglob("*"))
    runner, service = Mock(), Mock()
    bridge = Bridge(env, runner, env.home, service=service)
    for operation in (
        bridge.deploy,
        bridge.rollback,
        bridge.pair,
        lambda: bridge.activate(SHA),
    ):
        with pytest.raises(BuildctlError):
            operation()
    runner.run.assert_not_called()
    runner.pair.assert_not_called()
    assert service.mock_calls == []
    assert before == sorted(env.home.rglob("*"))


@pytest.mark.parametrize("field", ["bind", "origin", "tls_cert", "tls_key"])
def test_missing_required_setting(configured, field):
    env, values = configured
    values.pop(field)
    write_config(env, values)
    assert_refused_without_mutation(env)


@pytest.mark.parametrize("field", ["tls_cert", "tls_key", "http.toml"])
def test_symlink_refused(configured, field):
    env, values = configured
    path = env.state_root / "http.toml" if field == "http.toml" else Path(values[field])
    target = env.state_root / "original"
    path.rename(target)
    path.symlink_to(target)
    assert_refused_without_mutation(env)


@pytest.mark.parametrize("name", ["http.toml", "key.pem"])
@pytest.mark.parametrize("mode", [0o644, 0o400, 0o700])
def test_permissions_must_be_0600(configured, name, mode):
    env, _ = configured
    (env.state_root / name).chmod(mode)
    assert_refused_without_mutation(env)


def test_config_owner_must_match_current_user(configured, monkeypatch):
    env, _ = configured
    monkeypatch.setattr(
        os, "getuid", lambda: (env.state_root / "http.toml").stat().st_uid + 1
    )
    assert_refused_without_mutation(env)


@pytest.mark.parametrize("name", ["http.toml", "cert.pem", "key.pem"])
def test_nonregular_files_refused(configured, name):
    env, _ = configured
    path = env.state_root / name
    path.unlink()
    path.mkdir(mode=0o600)
    assert_refused_without_mutation(env)


def test_malformed_toml_is_plain_buildctl_error(configured):
    env, _ = configured
    (env.state_root / "http.toml").write_text("bind = [")
    assert_refused_without_mutation(env)


def test_status_exposes_only_public_http_configuration(configured, capsys):
    env, values = configured
    runner = Mock()
    runner.run.return_value.stdout = "inactive"
    runner.run.return_value.returncode = 3
    assert (
        main(
            ["--env", "dev", "bridge", "status"],
            runner=runner,
            home=env.home,
            registry_path=REGISTRY,
        )
        == 0
    )
    output = capsys.readouterr().out
    assert json.loads(output)["http"] == {
        "configured": True,
        "origin": values["origin"],
        "bind": values["bind"],
    }
    assert "pem" not in output
    (env.state_root / "http.toml").unlink()
    assert (
        main(
            ["--env", "dev", "bridge", "status"],
            runner=runner,
            home=env.home,
            registry_path=REGISTRY,
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out)["http"] == {"configured": False}


@pytest.mark.parametrize(
    "case",
    [
        "enabled",
        "imported",
        "disabled",
        "hosted",
        "malformed",
        "bad_revision",
        "insecure",
        "symlink",
    ],
)
def test_status_uses_saved_connections_when_present(configured, capsys, case):
    env, legacy = configured
    saved = env.state_root / "connections.json"
    settings = {
        **legacy,
        "bind": "127.0.0.1:10443",
        "origin": "https://saved.example:10443",
        "tls_cert": "/private/cert.pem",
        "tls_key": "/private/key.pem",
    }
    route = {
        "id": "557463ea-2769-4eca-bc4c-586c9e35c759",
        "settings": settings,
        "enabled": case != "disabled",
        "ca": "/private/ca.pem",
    }
    document = {
        "version": 1,
        "revision": 0 if case == "bad_revision" else 1,
        "mode": "hosted" if case == "hosted" else "personal",
        "direct": [] if case == "hosted" else [route],
    }
    if case == "imported":
        document["imported_environment"] = list(range(32))
        route["imported"] = True
        route["ca"] = None
    if case == "symlink":
        saved.symlink_to("missing-connection-settings")
    else:
        saved.write_text("broken JSON" if case == "malformed" else json.dumps(document))
        saved.chmod(0o644 if case == "insecure" else 0o600)

    runner = Mock()
    runner.run.return_value.stdout = "inactive"
    runner.run.return_value.returncode = 3
    assert (
        main(
            ["--env", "dev", "bridge", "status"],
            runner=runner,
            home=env.home,
            registry_path=REGISTRY,
        )
        == 0
    )
    output = capsys.readouterr().out
    status = json.loads(output)["http"]
    if case in {"enabled", "imported"}:
        assert status == {
            "configured": True,
            "origin": settings["origin"],
            "bind": settings["bind"],
        }
    elif case in {"disabled", "hosted"}:
        assert status == {"configured": False}
    else:
        assert status["configured"] is False
        assert "connections.json" in status["error"]
    assert legacy["origin"] not in output
    assert "pem" not in output
    assert str(env.state_root) not in output

    # The service environment still supports rollback to a legacy binary.
    assert env.bridge_env({})["BRIDGE_HTTP_ORIGIN"] == legacy["origin"]


def test_prod_still_refused(tmp_path):
    env = load_registry(REGISTRY, tmp_path)["prod"]
    with pytest.raises(BuildctlError, match="authorization"):
        env.bridge_env({})
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("field", ["origin", "allowed_origins"])
@pytest.mark.parametrize(
    "host",
    [
        "bad_host",
        "localhost.",
        "127.1",
        "a..b",
        "-a.example",
        "a-.example",
        "a" * 64 + ".example",
        ".".join(["a" * 63] * 4),
        "0x7f.0.0.1",
        "127。0。0。1",
        "127.00.0.1",
        "2130706433",
        "example.123",
        "[::1]garbage",
    ],
)
def test_invalid_origin_host(configured, field, host):
    env, values = configured
    origin = "https://" + host
    values[field] = [origin] if field == "allowed_origins" else origin
    write_config(env, values)
    assert_refused_without_mutation(env)
    with pytest.raises(BuildctlError, match="host"):
        env.bridge_env({})


@pytest.mark.parametrize("field", ["origin", "allowed_origins"])
@pytest.mark.parametrize(
    "host", ["localhost", "127.0.0.1", "[::1]", "dev.getbuild.ing", "foo.ts.net"]
)
def test_valid_origin_host(configured, field, host):
    env, values = configured
    origin = "https://" + host
    values[field] = [origin] if field == "allowed_origins" else origin
    write_config(env, values)
    assert env.bridge_env({})["BRIDGE_HTTP_" + field.upper()] == origin


@pytest.mark.parametrize(
    "origin",
    ["https://" + "a" * 2041, "https://app.example\u0080", "https://app.example:"],
)
def test_origin_bounds_and_controls(configured, origin):
    env, values = configured
    values["origin"] = origin
    write_config(env, values)
    assert_refused_without_mutation(env)


@pytest.mark.parametrize("failure", ["host", "syntax", "symlink", "tls_path"])
def test_http_errors_offer_recovery_without_echoing_config(configured, failure):
    env, values = configured
    path = env.state_root / "http.toml"
    if failure == "host":
        values["origin"] = "https://secret_value"
        write_config(env, values)
    elif failure == "syntax":
        path.write_text('secret_value = "one"\nsecret_value = "two"')
    elif failure == "symlink":
        path.rename(env.state_root / "config-original")
        path.symlink_to(env.state_root / "config-original")
    else:
        values["tls_key"] = "secret_value"
        write_config(env, values)
    with pytest.raises(BuildctlError) as result:
        env.bridge_env({})
    message = str(result.value)
    assert str(path) in message
    assert "fix it or move it aside to omit the legacy HTTPS environment" in message
    assert "build-bridge connections" in message
    assert "secret_value" not in message
    if failure == "tls_path":
        assert "HTTP TLS paths must be absolute paths;" in message
    assert_refused_without_mutation(env)


def test_status_reports_invalid_http_and_remains_usable(configured, capsys):
    env, values = configured
    values["origin"] = "https://secret_value"
    write_config(env, values)
    runner = Mock()
    runner.run.return_value.stdout = "inactive"
    runner.run.return_value.returncode = 3
    assert (
        main(
            ["--env", "dev", "bridge", "status"],
            runner=runner,
            home=env.home,
            registry_path=REGISTRY,
        )
        == 0
    )
    captured = capsys.readouterr()
    status = json.loads(captured.out)
    assert status["http"]["configured"] is False
    assert "host" in status["http"]["error"]
    assert "fix it or move it aside" in status["http"]["error"]
    assert "build-bridge connections" in status["http"]["error"]
    assert status["state"] == "inactive"
    assert captured.err == ""
    assert "secret_value" not in captured.out
    assert not (env.state_root / "buildctl.lock").exists()


@pytest.mark.parametrize("field", ["origin", "allowed_origins"])
@pytest.mark.parametrize(
    "origin",
    [
        "https://a\u200db.com",
        "https://a\u200cb.com",
        "https://bücher.example",
        "https://xn--bcher-kva.example",
        "https://XN--abc.example",
        "https://a\uff0eb",
        "https://app.example/é",
        "https://app.example?é",
        "https://app.example#é",
    ],
)
def test_ascii_only_origins(configured, field, origin):
    env, values = configured
    values[field] = [origin] if field == "allowed_origins" else origin
    write_config(env, values)
    with pytest.raises(BuildctlError) as result:
        env.bridge_env({})
    assert (
        "HTTP origin host must be an ASCII DNS name, IPv4 or bracketed IPv6 address"
        in str(result.value)
    )
    assert origin not in str(result.value)
    assert_refused_without_mutation(env)


def test_nonascii_rejected_before_urlsplit(monkeypatch):
    from buildctl.http_settings import validate_origin

    parser = Mock(
        side_effect=AssertionError("non-ASCII input must not reach URL parsing")
    )
    monkeypatch.setattr("buildctl.http_settings.urlsplit", parser)
    with pytest.raises(BuildctlError, match="ASCII DNS name"):
        validate_origin("https://a\u200db.com")
    parser.assert_not_called()


def test_status_with_multiple_named_routes_hides_certificate_profiles(configured):
    env, legacy = configured
    routes = [
        {
            "id": f"557463ea-2769-4eca-bc4c-586c9e35c75{i}",
            "named": True,
            "direct_termination": True,
            "settings": {
                **legacy,
                "origin": f"https://saved.example:844{i}",
                "bind": f"127.0.0.1:844{i}",
            },
            "enabled": i > 0,
        }
        for i in range(3)
    ]
    saved = env.state_root / "connections.json"
    document = {
        "version": 1,
        "revision": 2,
        "mode": "hosted",
        "direct": routes,
        "profiles": [],
    }
    saved.write_text(json.dumps(document))
    saved.chmod(0o600)

    result = saved_http_status(env)
    assert result["configured"]
    assert [r["origin"] for r in result["addresses"]] == [
        route["settings"]["origin"] for route in routes[1:]
    ]
    assert "pem" not in json.dumps(result)
