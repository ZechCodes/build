"""Public articles share their source with readers of the repository."""

from litestar import Litestar
from litestar.testing import TestClient

from buildapp.root_controller import RootController, render_docs_page


def test_voice_article_links_to_the_kit_and_its_setup_guide():
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        response = client.get("/articles/talk-to-build")
        assert response.status_code == 200
        html = response.text
        assert "<title>Talk to your coding agents — Build</title>" in html
        assert 'class="doc-back" href="/"' in html
        assert 'href="https://github.com/ZechCodes/build-voice-kit"' in html
        assert 'href="/docs/voice-agent"' in html
        assert (
            "Build’s hosted HTTPS uses a Cloudflare tunnel. Cloudflare tunnels encrypt "
            "traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge."
        ) in " ".join(html.split())
        assert client.get("/docs/voice-agent").status_code == 200


def test_articles_and_guides_keep_separate_addresses():
    assert "talk-to-build" not in render_docs_page("https://example.test", build_channel="prod")
    with TestClient(app=Litestar(route_handlers=[RootController])) as client:
        for path in ("/docs/talk-to-build", "/articles/voice-agent", "/articles/missing"):
            assert client.get(path).status_code == 404
