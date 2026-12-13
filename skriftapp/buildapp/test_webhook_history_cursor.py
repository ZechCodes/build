"""Opaque history cursors: a position the server issued, bound to who asked for
which page, so a cursor never moves between hooks, scopes, methods or pairings."""

from datetime import datetime, timezone
from uuid import uuid4

import pytest

from buildapp.webhook_history_cursor import CursorConflict, HistoryCursors, Position

KEY = bytes(range(32, 64))
BINDING = ("calls", "device-1", 0, 1796126400123456, "hook-1")
POSITION = Position(datetime(2026, 12, 1, 12, 0, 0, 123456, tzinfo=timezone.utc), uuid4())


def test_a_cursor_round_trips_its_exact_position():
    cursors = HistoryCursors(KEY)
    assert cursors.open(BINDING, cursors.issue(BINDING, POSITION)) == POSITION


def test_a_cursor_is_opaque_url_safe_text():
    cursor = HistoryCursors(KEY).issue(BINDING, POSITION)
    assert POSITION.row_id.hex not in cursor
    assert set(cursor) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.")


@pytest.mark.parametrize(
    "other",
    [
        ("hooks", "device-1", 0, 1796126400123456, "hook-1"),
        ("calls", "device-2", 0, 1796126400123456, "hook-1"),
        ("calls", "device-1", 1, 1796126400123456, "hook-1"),
        ("calls", "device-1", 0, 1796126400123457, "hook-1"),
        ("calls", "device-1", 0, 1796126400123456, "hook-2"),
        ("calls", "device-1", 0, 1796126400123456, None),
    ],
)
def test_a_cursor_issued_for_another_binding_conflicts(other):
    cursors = HistoryCursors(KEY)
    with pytest.raises(CursorConflict):
        cursors.open(other, cursors.issue(BINDING, POSITION))


def test_a_cursor_under_another_key_conflicts():
    cursor = HistoryCursors(bytes(32)).issue(BINDING, POSITION)
    with pytest.raises(CursorConflict):
        HistoryCursors(KEY).open(BINDING, cursor)


def _flip(text: str, index: int) -> str:
    replacement = "A" if text[index] != "A" else "B"
    return text[:index] + replacement + text[index + 1:]


@pytest.mark.parametrize("index", [0, 5, -1])
def test_a_changed_character_conflicts(index):
    cursors = HistoryCursors(KEY)
    cursor = cursors.issue(BINDING, POSITION)
    with pytest.raises(CursorConflict):
        cursors.open(BINDING, _flip(cursor, index))


def test_a_non_canonical_encoding_of_a_valid_cursor_conflicts():
    cursors = HistoryCursors(KEY)
    payload, tag = cursors.issue(BINDING, POSITION).split(".")
    with pytest.raises(CursorConflict):
        cursors.open(BINDING, f"{payload}.{tag}=")


@pytest.mark.parametrize("garbage", ["", ".", "a.b", "not a cursor", "x" * 600, "é.é"])
def test_garbage_conflicts(garbage):
    with pytest.raises(CursorConflict):
        HistoryCursors(KEY).open(BINDING, garbage)


def test_the_key_must_be_strong():
    with pytest.raises(ValueError):
        HistoryCursors(b"short")
