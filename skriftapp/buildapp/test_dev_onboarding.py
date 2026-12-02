"""Dev onboarding never offers or serves production installers or artifacts."""
import asyncio

import pytest
import yaml
from litestar import Litestar
from litestar.testing import TestClient
from skrift.config import get_settings

from buildapp import releases
from buildapp.controllers import BuildController
from buildapp.invite_mail import send_invite_email
from buildapp.root_controller import RootController


@pytest.fixture(params=[
    {"build_channel": "dev", "public_url": "https://staging.example.test"},
    {"public_url": "https://getbuild.ing"},
    {"build_channel": "production", "public_url": "https://getbuild.ing"},
], ids=["renamed-dev", "missing-channel", "unknown-channel"])
def nonprod_origin(tmp_path, monkeypatch, request):
    config = request.param.copy()
    public_url = config.pop("public_url")
    config["email"] = {"public_base_url": public_url}
    (tmp_path / "app.yaml").write_text(yaml.safe_dump(config))
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SKRIFT_ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "disposable-channel-test-secret")
    get_settings.cache_clear()
    try:
        yield public_url
    finally:
        get_settings.cache_clear()


@pytest.fixture()
def dev_client(nonprod_origin):
    with TestClient(Litestar([BuildController, RootController])) as client:
        yield client


def test_nonprod_metadata_withholds_all_installation_paths(dev_client):
    response = dev_client.get("/app/downloads", params={"build_channel": "prod"})
    assert response.status_code == 200
    payload = response.json()
    for key in ("install_command", "install_script_url", "desktop_install_command",
                "desktop_install_script_url", "releases_url", "desktop_releases_url", "checksums_url"):
        assert payload[key] is None
    assert payload["platforms"] == []
    assert "source-built" in payload["installation_notice"]
    assert payload["docs_url"] == "/docs#setup"


@pytest.mark.parametrize("path", ["/install.sh", "/install-desktop.sh",
                         *[f"/app/downloads/{key}" for key in releases.DOWNLOADABLE]])
def test_dev_routes_never_deliver_prod_installer_or_release(dev_client, monkeypatch, path):
    original_read = type(releases.INSTALL_SCRIPT_FILE).read_text
    installer_reads = []

    def record_read(path, *args, **kwargs):
        if path in (releases.INSTALL_SCRIPT_FILE, releases.DESKTOP_INSTALL_SCRIPT_FILE):
            installer_reads.append(path)
        return original_read(path, *args, **kwargs)

    monkeypatch.setattr(type(releases.INSTALL_SCRIPT_FILE), "read_text", record_read)
    response = dev_client.get(path, follow_redirects=False)
    assert response.status_code == 404
    assert "location" not in response.headers
    assert installer_reads == []


def test_legacy_dev_token_caller_gets_no_install_command(dev_client):
    response = dev_client.post("/app/downloads/token")
    assert response.status_code == 201
    assert response.json()["install_command"] is None


def test_dev_invite_withholds_prod_install_and_pairing_instructions(nonprod_origin, email_backend):
    invite_url = f"{nonprod_origin}/invite/test"
    sent = send_invite_email(email_backend, "dev@example.test", invite_url, nonprod_origin)
    assert asyncio.run(sent) is True
    (message,) = email_backend.sent
    for body in (message.text_body, message.html_body):
        assert invite_url in body
        assert "source-built" in body
        assert "separate" in body
        assert "curl" not in body
        assert "install.sh" not in body
        assert "enter the pairing code" not in body
        assert "Your agents run on your machine from there." not in body
        assert "Reply to this email." in body


def test_dev_docs_withhold_production_installers(dev_client, monkeypatch):
    monkeypatch.setattr("buildapp.landing_content.load_content", lambda: {"harnesses": []})
    response = dev_client.get("/docs")
    assert response.status_code == 200
    assert "source-built" in response.text
    assert "separate" in response.text
    assert "curl" not in response.text
    assert "install.sh" not in response.text
