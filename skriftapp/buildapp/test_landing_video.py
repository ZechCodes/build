"""The MP4 route, including browsers' initial two-byte probe and subsequent seeks."""

import pytest
from litestar import Litestar
from litestar.testing import TestClient

from buildapp.root_controller import RootController

FILM = "/landing/generated/_astro/day.1Ab-x93W.mp4"
PHONE = "/landing/generated/_astro/day-phone.r83f9_aP.mp4"
FILMS = (FILM, PHONE, FILM.replace("day", "evening"), PHONE.replace("day", "evening"))
POSTERS = tuple(film.replace(".mp4", ".webp") for film in FILMS)
CONTENT = b"0123456789"


@pytest.fixture
def client(monkeypatch, tmp_path):
    landing = tmp_path / "landing"
    monkeypatch.setattr("buildapp.root_controller.LANDING_DIR", landing)
    generated = landing / "generated/_astro"
    generated.mkdir(parents=True)
    for path in FILMS + POSTERS:
        (generated / path.rsplit("/", 1)[-1]).write_bytes(CONTENT)
    with TestClient(Litestar([RootController])) as client:
        yield client


@pytest.mark.parametrize("film", FILMS)
@pytest.mark.parametrize(
    ("request_range", "expected", "content_range"),
    [
        ("bytes=0-1", b"01", "bytes 0-1/10"),
        ("bytes=0-", CONTENT, "bytes 0-9/10"),
        ("bytes=5-", b"56789", "bytes 5-9/10"),
        ("bytes=7-20", b"789", "bytes 7-9/10"),
        ("bytes=-4", b"6789", "bytes 6-9/10"),
        ("bytes=-20", CONTENT, "bytes 0-9/10"),
    ],
)
def test_partial_film(client, film, request_range, expected, content_range):
    response = client.get(film, headers={"Range": request_range})
    assert response.status_code == 206
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert response.headers["content-type"] == "video/mp4"
    assert response.headers["content-range"] == content_range
    assert response.headers["content-length"] == str(len(expected))
    assert response.content == expected


@pytest.mark.parametrize("request_range", ["bytes=10-", "bytes=12-20", "bytes=-0"])
def test_unsatisfiable_range_gives_the_film_length(client, request_range):
    response = client.get(FILM, headers={"Range": request_range})
    assert response.status_code == 416
    assert "immutable" not in response.headers.get("cache-control", "")
    assert response.headers["content-range"] == "bytes */10"
    assert response.content == b""


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Range": "bytes=0-1,4-5"},
        {"Range": "bytes=3-1"},
        {"Range": "bytes=-"},
        {"Range": "bytes=bad-value"},
        {"Range": "seconds=1-2"},
        {"Range": "bytes=" + "8" * 4500 + "-"},
        {"Range": "bytes=2-", "If-Range": '"another-version"'},
    ],
)
def test_whole_film_for_missing_or_unsupported_ranges(client, headers):
    response = client.get(FILM, headers=headers)
    assert response.status_code == 200
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert "content-range" not in response.headers
    assert response.content == CONTENT


def test_plain_poster_is_not_immutable(client, tmp_path):
    (tmp_path / "landing/generated/day.webp").write_bytes(CONTENT)
    response = client.get("/landing/generated/day.webp")
    assert response.status_code == 200
    assert "immutable" not in response.headers.get("cache-control", "")


@pytest.mark.parametrize("poster", POSTERS)
def test_poster_ignores_ranges(client, poster):
    response = client.get(poster, headers={"Range": "bytes=0-1"})
    assert response.status_code == 200
    assert "accept-ranges" not in response.headers
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert response.content == CONTENT


@pytest.mark.parametrize(
    "path",
    [
        "generated/_astro/draft.mp4",
        "generated/_astro/day.mp4",
        "generated/day.mp4",
        "generated/_astro/day.MP4",
        "generated/_astro/app/day.1Ab-x93W.mp4",
        "day.1Ab-x93W.mp4",
        "generated/_astro/missing.mp4",
        "generated/_astro/%2e%2e/_astro/day.1Ab-x93W.mp4",
        "%2e%2e/day.1Ab-x93W.mp4",
    ],
)
def test_other_movie_paths_are_unavailable(client, tmp_path, path):
    landing = tmp_path / "landing"
    (landing / "generated/_astro/app").mkdir()
    for name in (
        "generated/_astro/draft.mp4",
        "generated/_astro/day.mp4",
        "generated/day.mp4",
        "generated/_astro/day.MP4",
        "generated/_astro/app/day.1Ab-x93W.mp4",
        "day.1Ab-x93W.mp4",
    ):
        (landing / name).write_bytes(CONTENT)
    (tmp_path / "day.1Ab-x93W.mp4").write_bytes(CONTENT)
    for headers in ({}, {"Range": "bytes=0-1"}):
        response = client.get("/landing/" + path, headers=headers)
        assert response.status_code == 404


@pytest.mark.parametrize(
    ("alias", "target"),
    [
        ("generated/_astro/day.1Ab-x93W.mp4", "other/day.1Ab-x93W.mp4"),
        ("generated/_astro/day.1Ab-x93W.mp4", "other/image.webp"),
        ("generated/_astro/day-phone.r83f9_aP.mp4", "generated/_astro/day.1Ab-x93W.mp4"),
        ("generated/_astro/day.1Ab-x93W.mp4", "../outside.mp4"),
        ("generated/_astro/alias.mp4", "generated/_astro/day.1Ab-x93W.mp4"),
        ("generated/_astro/alias.webp", "generated/_astro/day.1Ab-x93W.mp4"),
    ],
)
def test_movie_paths_cannot_be_symlinks(client, tmp_path, alias, target):
    landing = tmp_path / "landing"
    (landing / "other").mkdir()
    (landing / target).write_bytes(CONTENT)
    link = landing / alias
    link.unlink(missing_ok=True)
    link.symlink_to(landing / target)
    response = client.get("/landing/" + alias, headers={"Range": "bytes=0-1"})
    assert response.status_code == 404


def test_missing_film_returns_not_found(client, tmp_path):
    (tmp_path / "landing/generated/_astro/day-phone.r83f9_aP.mp4").unlink()
    assert client.get(PHONE, headers={"Range": "bytes=0-1"}).status_code == 404


@pytest.mark.parametrize("request_range", ["", "bytes=12-"])
@pytest.mark.asyncio
async def test_disconnect_closes_a_partly_sent_film(tmp_path, monkeypatch, request_range):
    import asyncio
    from pathlib import Path

    from buildapp.root_controller import _film_response

    path = tmp_path / "film.mp4"
    path.write_bytes(bytes(range(256)) * 1024)
    original_open = Path.open
    opened = []

    def track_open(self, *args, **kwargs):
        film = original_open(self, *args, **kwargs)
        opened.append(film)
        return film

    monkeypatch.setattr(Path, "open", track_open)
    response = _film_response(path, request_range)
    assert not opened
    first = asyncio.Event()
    start = 12 if request_range else 0

    async def receive():
        await first.wait()
        return {"type": "http.disconnect"}

    async def send(event):
        if event["type"] == "http.response.body":
            data = event["body"]
            assert 0 < len(data) <= 65536
            assert data[0] == start
            assert opened[0].tell() == start + len(data)
            first.set()
            await asyncio.Event().wait()

    app = response.to_asgi_response(app=None, request=None)
    await asyncio.wait_for(app({}, receive, send), timeout=3)
    assert first.is_set()
    assert opened[0].closed
