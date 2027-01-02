"""Public how-to pages share their source with readers of the repository."""

from pathlib import Path

import pytest
from litestar import Litestar
from litestar.testing import TestClient

from buildapp import landing_content
from buildapp.root_controller import RootController, render_docs_page

GUIDES = Path(__file__).resolve().parents[2] / "docs/how-to"
TUNNEL_DISCLOSURE = (
    "Cloudflare tunnels encrypt traffic in transit, but TLS terminates at "
    "Cloudflare’s edge, not at your Build bridge."
)


@pytest.mark.parametrize("channel", ["dev", "prod"])
def test_docs_link_to_the_published_guides(channel):
    page = render_docs_page("https://example.test", build_channel=channel)
    assert 'id="how-to"' in page
    assert ">How-to</h2>" in page
    assert 'href="/docs/transcription"' in page
    assert 'href="/docs/cloudflare-tunnel"' in page
    assert 'href="/docs/run-on-a-server"' in page
    assert 'href="/docs/tailscale"' in page
    assert 'href="/docs/voice-agent"' in page
    for source in GUIDES.glob("*.md"):
        assert f'href="/docs/{source.stem}"' in page


def test_tailscale_guide_starts_with_the_connection_check_before_optional_https():
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        response = client.get("/docs/tailscale")
        assert response.status_code == 200
        html = response.text
        text = " ".join(html.split())
        assert "<h1>Use Build with Tailscale</h1>" in html
        for label in ("WebRTC", "TURN", "Transport unknown"):
            assert html.index(f"<strong>{label}</strong>") < html.index(
                "tailscale cert"
            )
        assert "Use <strong>bridge 0.2.18 or later</strong> on Linux or Mac" in text
        assert "If you use 0.2.17 or earlier, update first." in text
        assert "press <strong>Add Direct HTTPS</strong>" in text
        assert "press <strong>Test and save</strong>" in text
        public_name = (
            "<strong>Requesting a certificate makes this computer’s full DNS name public"
            "</strong> in certificate transparency logs."
        )
        assert text.index(public_name) < text.index(
            "<strong>Get certificate, test and save</strong>"
        )
        assert "press <strong>Turn on automatic renewal</strong>" in text
        assert (
            "tailscale cert --cert-file=cert.pem --key-file=key.pem \\\n"
            "  --min-validity=720h bridge.tailNNNN.ts.net &amp;&amp;\n"
            "chmod 600 key.pem"
        ) in html
        assert "connections help" in html
        assert "connections test" in html
        assert "connections edit ID --enable --accept-direct" in html
        assert "connections reload" in html
        assert "connections disable ID --confirm-last-route" in html
        assert "install-service" not in html
        assert "connections profile add" in html
        assert "--ca " in html
        assert "Each browser or phone must also trust" in html
        assert "--bind 100.101.102.103:9443" in html
        assert "<code>https://bridge.tailNNNN.ts.net:9443</code>" in html
        assert "Add by URL" in html
        assert "Build WebRTC" in html
        assert "Remove saved HTTPS address" in html
        assert "Views and actions" not in html
        assert TUNNEL_DISCLOSURE in text


def test_tunnel_guide_explains_privacy_before_setup_and_renders_configuration():
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        response = client.get("/docs/cloudflare-tunnel")
        assert response.status_code == 200
        html = response.text
        text = " ".join(html.split())
        assert text.index(TUNNEL_DISCLOSURE) < text.index("<h2>")
        assert ("The CLI calls this listener Direct HTTPS. " + TUNNEL_DISCLOSURE) in text
        assert html.index("WebRTC") < html.index("<h2>")
        assert '<pre><code class="language-bash">' in html
        assert "0.2.17" in html
        assert "connections help" in html
        assert "connections test" in html
        assert "connections add" in html
        assert "--accept-direct" in html
        assert "connections reload" in html
        assert "connections disable ID --confirm-last-route" in html
        assert "install-service" not in html
        assert "--direct-termination --accept-direct" not in html
        assert "Automatic skips personal tunnels" in text
        assert (
            "During the invite-only alpha, each account can use up to three Build tunnels. "
            "This limit applies to the alpha only and may change."
        ) in text
        assert "On a Linux computer running the bridge" in text
        assert "Macs can use WebRTC, Tailscale or a personal tunnel." in text
        assert "Set up Build HTTPS tunnel" in text
        assert "Automatic can use a ready Build tunnel" in text
        assert "--bind 127.0.0.1:9443" in html
        assert "--origin https://bridge.example.com" in html
        assert "--ca " in html
        assert "connections edit ID --ca" in html
        assert "keeps serving" in html
        assert "root.pem" in html
        assert "Build WebRTC" in html
        assert "Remove saved HTTPS address" in html
        assert "Views and actions" not in html
        assert "Add by URL" in html


def test_server_guide_is_public_and_covers_headless_service_setup():
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        response = client.get("/docs/run-on-a-server")
        assert response.status_code == 200
        html = response.text
        assert "<h1>Run Build on a server</h1>" in html
        assert 'href="/docs#how-to"' in html
        assert "curl -fsSL https://getbuild.ing/install.sh | sh" in html
        assert 'href="https://github.com/ZechCodes/build/blob/main/docs/using.md#pi-and-opencode-on-linux-and-macos"' in html
        assert "ca-certificates" in html
        assert "0.2.17" in html
        text = " ".join(html.split())
        assert "Keep running after logout: turned on." in text
        assert "Keep running after logout: skipped, as you asked." in text
        assert "Warning: couldn't keep the bridge running after logout." in text
        assert "<pre><code>loginctl enable-linger\n</code></pre>" in html
        assert "<code>sudo loginctl enable-linger &lt;username&gt;</code>" in html
        assert "<code>loginctl disable-linger</code>" in html
        assert "journalctl --user -u build-bridge.service" in html
        assert "BUILD_BRIDGE_SKIP_LINGER=1 sh" in html
        assert "install-service --skip-linger" in html
        assert "uninstall-service" in html


@pytest.mark.parametrize("guide", ["voice-agent", "transcription"])
def test_voice_guides_explain_where_hosted_https_terminates(guide):
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        response = client.get(f"/docs/{guide}")
        assert response.status_code == 200
        assert (
            "On hosted HTTPS, audio is encrypted in transit, but TLS terminates at "
            "Cloudflare’s edge, not at your Build bridge."
        ) in " ".join(response.text.split())


def test_transcription_guide_is_public_and_links_back():
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        response = client.get("/docs/transcription")
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/html")
        html = response.text
        assert "<title>Set up transcription — Build</title>" in html
        assert '<link rel="stylesheet" href="/landing/cinematic.css">' in html
        assert 'href="/docs#how-to"' in html
        assert "<h1>Set up transcription</h1>" in html
        assert html.index("<strong>Built in</strong>") < html.index("<strong>Command</strong>")
        assert "<code>{audio}</code>" in html
        assert "<ol>" in html
        for path in ("/docs/using", "/docs/transcription.md", "/docs/how-to/transcription"):
            assert client.get(path).status_code == 404


def test_only_guide_markdown_supplies_the_listing_and_page(monkeypatch, tmp_path):
    monkeypatch.setattr(landing_content, "GUIDE_DIR", tmp_path)
    (tmp_path / "example.md").write_text(
        '# One & two\n\nRead **this**.\n\n<script>alert(1)</script>\n'
    )
    (tmp_path / "draft.txt").write_text("Unpublished")
    index = render_docs_page("https://example.test", build_channel="prod")
    assert "One &amp; two" in index
    assert 'href="/docs/example"' in index
    assert "/docs/draft" not in index
    assert "/docs/transcription" not in index
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        page = client.get("/docs/example").text
        assert "<title>One &amp; two — Build</title>" in page
        assert "<strong>this</strong>" in page
        assert "<script>" not in page
        assert client.get("/docs/draft").status_code == 404


def test_missing_or_unpublished_guides_leave_no_empty_list(monkeypatch, tmp_path):
    directory = tmp_path / "how-to"
    directory.mkdir()
    monkeypatch.setattr(landing_content, "GUIDE_DIR", directory)
    (directory / "unfinished.md").write_text("# Title only\n")
    other = tmp_path / "other.md"
    other.write_text("# Outside\n\nOther documentation.")
    (directory / "link.md").symlink_to(other)
    assert 'id="how-to"' not in render_docs_page("https://example.test", build_channel="prod")
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        assert client.get("/docs/link").status_code == 404
        assert client.get("/docs/unfinished").status_code == 404
