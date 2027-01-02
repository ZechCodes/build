"""Verified practical content for the public landing page and its documentation.

The story is a static build. Facts that can drift -- harness status, repository
visibility, merged work -- are rendered here from the same release table as the app
and a small, reviewable snapshot. A private repository never turns local commit
messages into pretend public activity.

The homepage asks for exactly two of these at request time (``render_homepage_slots``);
everything else on it is baked into the generated document.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from html import escape
from pathlib import Path
from typing import Any

from markdown_it import MarkdownIt

from buildapp import releases
from buildapp.build_channel import BuildChannel
from buildapp.landing_page import fill_slots, read_landing_file

CONTENT_FILE_NAME = "content.json"
ACTIVITY_FRAGMENT_NAME = "activity-section.html"
DOCS_PATH = "/docs"
GUIDE_DIR = Path(__file__).resolve().parents[2] / "docs/how-to"
ARTICLES_PATH = "/articles"
ARTICLE_DIR = Path(__file__).resolve().parents[2] / "docs/articles"
PRIVACY_PATH = "/privacy"

_CONNECTION_PATHS = """<p>WebRTC encrypts traffic end to end between your app and bridge, including through TURN.</p>
  <p>For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends.</p>
  <p>Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge. To use hosted HTTPS, your account needs tunnel access and your bridge must be set up for it.</p>"""


def load_content() -> dict[str, Any]:
    return json.loads(read_landing_file(CONTENT_FILE_NAME))


def render_homepage_slots() -> dict[str, str]:
    """The two values the generated homepage cannot carry: the activity feed, which
    is only as current as the last refresh, and the repository link."""
    content = load_content()
    repository_url = content["source"]["repository_url"]
    return {
        "activity_section": _render_activity_section(content["activity"], repository_url),
        "repository_url": escape(repository_url, quote=True),
    }


@dataclass(frozen=True)
class MarkdownPage:
    title: str
    summary: str
    source: str

    def render(self, *, back_href: str, back_label: str) -> str:
        article = MarkdownIt("commonmark", {"html": False}).render(self.source)
        return f"""<main class="public-doc content-container guide">
  <a class="doc-back" href="{back_href}"><span aria-hidden="true">←</span> {back_label}</a>
  {article}
</main>"""


def published_guides() -> dict[str, MarkdownPage]:
    return _published_pages(GUIDE_DIR)


def published_articles() -> dict[str, MarkdownPage]:
    return _published_pages(ARTICLE_DIR)


def _published_pages(directory: Path) -> dict[str, MarkdownPage]:
    """Only docs/how-to/ and docs/articles/ are public. Start each page with a plain # title and intro."""
    pages = {}
    for path in sorted(directory.glob("*.md")):
        if not re.fullmatch(r"[a-z0-9-]+", path.stem) or path.is_symlink() or not path.is_file():
            continue
        source = path.read_text(encoding="utf-8")
        heading, _, body = source.partition("\n")
        if heading.startswith("# ") and heading[2:].strip() and body.strip():
            summary = body.strip().partition("\n\n")[0]
            pages[path.stem] = MarkdownPage(heading[2:].strip(), summary, source)
    return pages


def _render_how_to() -> str:
    links = "".join(
        f'<li><a href="{DOCS_PATH}/{slug}"><strong>{escape(guide.title)}</strong>'
        f'<span>{escape(guide.summary)}</span></a></li>'
        for slug, guide in published_guides().items()
    )
    if not links:
        return ""
    return f"""<section id="how-to" aria-labelledby="how-to-title">
    <h2 id="how-to-title">How-to</h2>
    <ul class="guide-list">{links}</ul>
  </section>"""


def render_docs_body(public_base_url: str, *, build_channel: BuildChannel) -> str:
    if build_channel != "prod":
        return _render_dev_docs_body()
    host_install_command = escape(releases.install_command(public_base_url))
    desktop_install_command = escape(
        releases.install_command(public_base_url, desktop=True)
    )
    harnesses = "\n".join(
        '<li><div><strong>{name}</strong><span class="status status--{status}">'
        "{status}</span></div><p>{detail}</p></li>".format(
            name=escape(harness["name"]),
            status=escape(harness["status"]),
            detail=escape(harness["detail"]),
        )
        for harness in load_content()["harnesses"]
    )
    return f"""<main class="public-doc content-container">
  <a class="doc-back" href="/" aria-label="Build home"><img src="/landing/brand-mark.svg" alt="">build</a>
  <h1>Build documentation</h1>
  {_render_how_to()}
  <section id="setup" aria-labelledby="setup-title">
    <h2 id="setup-title">Set up a host</h2>
    <p>Install the Build bridge on the computer that holds your projects and runs your coding agents. The bridge runs on Apple silicon and Intel Macs and on Linux (x86-64 or ARM64).</p>
    <p class="install-command"><code>{host_install_command}</code></p>
    <p>The optional desktop app runs on Apple silicon Macs and on Linux (x86-64 or ARM64).</p>
    <p class="install-command"><code>{desktop_install_command}</code></p>
    <p>Installer downloads are public. You need invite-only alpha access to pair and use a host. Sign in to the app, then pair the host using the code and fingerprint printed by the bridge.</p>
    <a class="primary-action" href="/app/">Open alpha setup</a>
  </section>
  <section id="architecture" aria-labelledby="architecture-title">
    <h2 id="architecture-title">Connection architecture</h2>
    <p>The app server handles authentication, device registration, and WebRTC rendezvous.</p>
    {_CONNECTION_PATHS}
    <p>Your coding agents, workspaces, terminals, and Git operations run on the paired host.</p>
    <a href="/privacy">Read the storage and transport details</a>
  </section>
  <section id="harnesses" aria-labelledby="harnesses-title">
    <h2 id="harnesses-title">Coding harness integrations</h2>
    <p>Harnesses must already be installed and authenticated on the host. Build selects among the integrations the connected bridge reports.</p>
    <ul class="integration-list">{harnesses}</ul>
  </section>
</main>"""


def _render_dev_docs_body() -> str:
    return f"""<main class="public-doc content-container">
  <a class="doc-back" href="/">Build home</a>
  <h1>Dev documentation</h1>
  {_render_how_to()}
  <section id="setup" aria-labelledby="setup-title">
    <h2 id="setup-title">Dev host setup</h2>
    <p>{escape(releases.DEV_INSTALLATION_NOTICE)}</p>
    <p>Ask the dev stack operator for the reviewed source-build workflow before setting
    up a host. Keep the dev binary separate from your production binary and use the
    dev channel with its own state. Production installers are unavailable on this site.</p>
    <a class="primary-action" href="/app/">Open dev app</a>
  </section>
  <section id="architecture" aria-labelledby="architecture-title">
    <h2 id="architecture-title">Connection architecture</h2>
    {_CONNECTION_PATHS}
    <a href="/privacy">Read the storage and transport details</a>
  </section>
</main>"""


def render_privacy_body() -> str:
    return f"""<main class="public-doc content-container">
  <a class="doc-back" href="/" aria-label="Build home"><img src="/landing/brand-mark.svg" alt="">build</a>
  <h1>Architecture and privacy</h1>
  <p>Build stores the account and device records needed to authenticate you, approve a host, and establish a connection. Device records include the host's registered identity and connection status.</p>
  <h2>Connection diagnostics</h2>
  <p>The hosted Build service stores content-free transport diagnostics: session, account, and device identifiers; connection timestamps; the current and first carrying path (relay, direct, or TURN); and counters for carrying, TURN, and lost-channel events. These diagnostic rows remain as transport history after the associated account or device is deleted.</p>
  <h2>Optional browser notifications</h2>
  <p>If you enable browser push notifications, the hosted Build service stores the browser's push endpoint and its p256dh and auth encryption keys with your account. Unsubscribing removes that endpoint for the signed-in account.</p>
  <h2>Where agent work runs</h2>
  <p>Coding agents execute on your paired host. The browser uses the bridge connection to work with those workspaces, terminals, files, diffs, and Git operations.</p>
  <h2>How a browser reaches a host</h2>
  {_CONNECTION_PATHS}
  <p>The app and relay coordinate WebRTC negotiation. Direct WebRTC exposes each peer's IP address to the other. When WebRTC uses Cloudflare TURN, TURN relays DTLS ciphertext and can observe connection metadata such as source IP, timing, and traffic size.</p>
  <h2>Provider boundary</h2>
  <p>The hosted Build service does not receive or store your coding-harness credentials. Each harness is installed and authenticated on the host, and its own provider terms and data handling still apply.</p>
  <a href="/docs#architecture">Read the setup and connection guide</a>
</main>"""


def _render_activity_section(activity: dict[str, Any], repository_url: str) -> str:
    """The whole "built in the open" section, or nothing: an empty feed on a
    landing page says less than no feed."""
    rows = _render_activity(activity)
    if not rows:
        return ""
    return fill_slots(
        read_landing_file(ACTIVITY_FRAGMENT_NAME),
        {"activity": rows, "repository_url": escape(repository_url, quote=True)},
    )


def _render_activity(activity: dict[str, Any]) -> str:
    entries = [
        entry
        for entry in activity["entries"]
        if entry.get("release_status") == "merged_not_released"
        and all(
            entry.get(field)
            for field in ("summary", "category", "merged_at", "source_url")
        )
    ][:5]
    if not entries:
        return ""
    rows = "\n".join(_render_activity_entry(entry) for entry in entries)
    return f'<ol class="activity-list">{rows}</ol>'


def _render_activity_entry(entry: dict[str, str]) -> str:
    return (
        "<li>"
        f'<a href="{escape(entry["source_url"], quote=True)}">{escape(entry["summary"])}</a>'
        f'<span>{escape(entry["category"])}</span>'
        f'<time datetime="{escape(entry["merged_at"], quote=True)}">{escape(entry["merged_at"][:10])}</time>'
        '<span class="merge-status">Merged, not necessarily released</span>'
        "</li>"
    )
