"""Every replica builds the same queue: one deployed fingerprint key, never a random one."""

import base64
from types import SimpleNamespace

import pytest

from buildapp.db_test_support import in_memory_session_maker
from buildapp.webhook_queue_provider import KEY_FILE_ENV, load_fingerprint_key, webhook_queue_for_app


def write_key(tmp_path, raw: bytes) -> str:
    path = tmp_path / "fingerprint.key"
    path.write_bytes(base64.b64encode(raw) + b"\n")
    return str(path)


def test_the_key_comes_from_the_deployed_file(tmp_path, monkeypatch):
    monkeypatch.setenv(KEY_FILE_ENV, write_key(tmp_path, bytes(range(32))))
    assert load_fingerprint_key() == bytes(range(32))


@pytest.mark.parametrize("raw", [b"short", bytes(31), bytes(33)])
def test_a_wrong_length_key_is_refused(tmp_path, monkeypatch, raw):
    monkeypatch.setenv(KEY_FILE_ENV, write_key(tmp_path, raw))
    with pytest.raises(ValueError):
        load_fingerprint_key()


def test_a_missing_key_is_refused_never_invented(tmp_path, monkeypatch):
    monkeypatch.delenv(KEY_FILE_ENV, raising=False)
    with pytest.raises(ValueError):
        load_fingerprint_key()
    monkeypatch.setenv(KEY_FILE_ENV, str(tmp_path / "absent"))
    with pytest.raises(ValueError):
        load_fingerprint_key()


def test_the_app_builds_one_queue_and_keeps_it(tmp_path, monkeypatch):
    monkeypatch.setenv(KEY_FILE_ENV, write_key(tmp_path, bytes(range(32))))
    app = SimpleNamespace(state=SimpleNamespace(session_maker_class=in_memory_session_maker()))
    queue = webhook_queue_for_app(app)
    assert webhook_queue_for_app(app) is queue
