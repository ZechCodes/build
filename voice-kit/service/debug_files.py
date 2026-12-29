"""Private directory descriptors shared by the debug writer and log commands."""
import fcntl
import os
import stat
from collections.abc import Callable
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path

FILE_LIMIT = 20_000_000
LOG_DIRECTORY = "logs"
NAMES = ("voice.jsonl", "voice.jsonl.1", "voice.jsonl.2")

SAFE_OPEN = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
DIRECTORY = SAFE_OPEN | os.O_RDONLY | os.O_DIRECTORY


class UnsafeLog(OSError):
    """A path or file fell outside the private log layout."""


def _trusted_ancestor(info):
    writable = info.st_mode & 0o022
    sticky = info.st_mode & stat.S_ISVTX
    return info.st_uid in (0, os.geteuid()) and (not writable or sticky)


def _private_directory(fd):
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise UnsafeLog()


@contextmanager
def open_directory(path: Path, *, private=False):
    """Open each component without following links. The last is owned by us."""
    if path.anchor != "/" or len(path.parts) == 1 or ".." in path.parts:
        raise UnsafeLog()
    directory = os.open("/", DIRECTORY)
    try:
        for name in path.parts[1:]:
            child = os.open(name, DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
            if not _trusted_ancestor(os.fstat(directory)):
                raise UnsafeLog()
        info = os.fstat(directory)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise UnsafeLog()
        if private:
            _private_directory(directory)
        yield directory
    finally:
        os.close(directory)


@contextmanager
def lock_family(root, name, *, exclusive=False, create=False):
    """Use the same advisory directory lock as the bridge, without a lock file."""
    with ExitStack() as stack:
        try:
            base = stack.enter_context(open_directory(root))
            if create:
                with suppress(FileExistsError):
                    os.mkdir(name, mode=0o700, dir_fd=base)
            directory = os.open(name, DIRECTORY, dir_fd=base)
        except FileNotFoundError:
            if create:
                raise
            yield None
            return
        stack.callback(os.close, directory)
        _private_directory(directory)
        lock = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        fcntl.flock(directory, lock | fcntl.LOCK_NB)
        yield directory


def _private_file(info, limit):
    return (stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_uid == os.geteuid() and info.st_nlink == 1 and info.st_size <= limit)


def inspect(directory, name, limit=FILE_LIMIT):
    try:
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not _private_file(info, limit):
        raise UnsafeLog()
    return info


def identity(info):
    return info.st_dev, info.st_ino


@contextmanager
def open_file(directory, name, expected, *, flags=os.O_RDONLY, limit=FILE_LIMIT):
    """Keep the descriptor anchored in the checked directory and verify its file."""
    if expected is None:
        flags |= os.O_CREAT | os.O_EXCL
    file = os.open(name, flags | SAFE_OPEN, mode=0o600, dir_fd=directory)
    try:
        actual = os.fstat(file)
        if not _private_file(actual, limit):
            raise UnsafeLog()
        if expected is not None and (identity(actual), actual.st_size) != (identity(expected), expected.st_size):
            raise UnsafeLog()
        yield file
    finally:
        os.close(file)


def check_line_boundary(file, size):
    if size and os.pread(file, 1, size - 1) != b"\n":
        raise UnsafeLog()


def _rotate(directory, family):
    if family[2] is not None:
        os.unlink(NAMES[2], dir_fd=directory)
    if family[1] is not None:
        os.rename(NAMES[1], NAMES[2], src_dir_fd=directory, dst_dir_fd=directory)
    os.rename(NAMES[0], NAMES[1], src_dir_fd=directory, dst_dir_fd=directory)


def _write_line(file, record, previous_size, live):
    pending = memoryview(record)
    try:
        while pending:
            written = os.write(file, pending)
            if not written:
                raise OSError()
            pending = pending[written:]
    except OSError:
        with suppress(OSError):
            os.ftruncate(file, previous_size)
        raise
    if not live():
        os.ftruncate(file, previous_size)


def append(state_root: Path, record: bytes, live: Callable[[], bool], limit=FILE_LIMIT):
    """Append one filtered line on the writer thread, rolling back a stale write."""
    if not live():
        return
    if not record.endswith(b"\n") or record.count(b"\n") != 1 or len(record) > limit:
        raise UnsafeLog()
    with lock_family(state_root, LOG_DIRECTORY, exclusive=True, create=True) as directory:
        family = [inspect(directory, name, limit) for name in NAMES]
        if not live():
            return
        active = family[0]
        previous_size = active.st_size if active is not None else 0
        flags = os.O_RDWR | os.O_APPEND
        with open_file(directory, NAMES[0], active, flags=flags, limit=limit) as file:
            check_line_boundary(file, previous_size)
            if previous_size + len(record) <= limit:
                if live():
                    _write_line(file, record, previous_size, live)
                return
        if live():
            _rotate(directory, family)
            with open_file(directory, NAMES[0], None, flags=flags, limit=limit) as file:
                if live():
                    _write_line(file, record, 0, live)
