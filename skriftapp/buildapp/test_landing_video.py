"""The MP4 route, including browsers' initial two-byte probe and subsequent seeks."""

import pytest
from litestar import Litestar
from litestar.testing import TestClient

from buildapp.root_controller import RootController

FILM = "/landing/generated/day.mp4"
CONTENT = b"0123456789"


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setattr("buildapp.root_controller.LANDING_DIR", tmp_path)
    generated = tmp_path / "generated"
    generated.mkdir()
    for name in ("day.mp4", "day.webp"):
        (generated / name).write_bytes(CONTENT)
    with TestClient(Litestar([RootController])) as client:
        yield client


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
def test_partial_film(client, request_range, expected, content_range):
    response = client.get(FILM, headers={"Range": request_range})
    assert response.status_code == 206
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["content-type"] == "video/mp4"
    assert response.headers["content-range"] == content_range
    assert response.headers["content-length"] == str(len(expected))
    assert response.content == expected


@pytest.mark.parametrize("request_range", ["bytes=10-", "bytes=12-20", "bytes=-0"])
def test_unsatisfiable_range_gives_the_film_length(client, request_range):
    response = client.get(FILM, headers={"Range": request_range})
    assert response.status_code == 416
    assert response.headers["content-range"] == "bytes */10"
    assert response.content == b""


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Range": "bytes=0-1,4-5"},
        {"Range": "bytes=3-1"},
        {"Range": "bytes=-"},
        {"Range": "bytes=" + "8" * 4500 + "-"},
        {"Range": "bytes=2-", "If-Range": '"another-version"'},
    ],
)
def test_whole_film_for_missing_or_unsupported_ranges(client, headers):
    response = client.get(FILM, headers=headers)
    assert response.status_code == 200
    assert response.headers["accept-ranges"] == "bytes"
    assert "content-range" not in response.headers
    assert response.content == CONTENT


def test_poster_ignores_ranges(client):
    response = client.get("/landing/generated/day.webp", headers={"Range": "bytes=0-1"})
    assert response.status_code == 200
    assert "accept-ranges" not in response.headers
    assert response.content == CONTENT
