"""Where one service is on this computer.

    <root>/<id>/voice-kit.json     says that this folder is ours, which settings file it is for, and which bridge
    <root>/<id>/python, parts/     Python and its packages, shared by the versions
    <root>/<id>/versions/<n>/      our program, the settings as they were read, and links to its parts and the user's files
    <root>/<id>/current, previous  links to two of them
    <root>/<id>/state/             the log
"""
import fcntl, json, os
from contextlib import contextmanager
from pathlib import Path

from .trouble import INSTALL, Trouble

HOME = Path.home()
MARKER = "voice-kit.json"
BRIDGES = {"production": HOME / ".build", "dev": HOME / ".local/state/build-dev"}


def config_home(): return Path(os.environ.get("XDG_CONFIG_HOME") or HOME / ".config")
def data_home(): return Path(os.environ.get("XDG_DATA_HOME") or HOME / ".local/share")
def runtime(): return Path(os.environ["XDG_RUNTIME_DIR"])


class Place:
    def __init__(self, id, root=None):
        self.id = id
        self.root = Path(root).resolve() if root else data_home() / "build-voice"
        self.folder = self.root / id
        self.state, self.versions = self.folder / "state", self.folder / "versions"
        self.unit_name = f"build-voice-{id}.service"
        self.unit = config_home() / "systemd/user" / self.unit_name
        self.socket = runtime() / f"build-voice-{id}" / "service.sock"

    # What is remembered
    @property
    def about(self):
        try: return json.loads((self.folder / MARKER).read_text())
        except FileNotFoundError: return None

    def remember(self, **about):
        self.folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        write(self.folder / MARKER, json.dumps(about) + "\n")
        self.state.mkdir(exist_ok=True)

    @property
    def config(self): return Path(self.about["config"])

    @property
    def bridge(self): return Path(self.about["bridge"])

    # Versions
    def version(self, which):
        link = self.folder / which
        return Path(os.path.realpath(link)) if link.is_symlink() else None

    def point(self, which, version):
        link = self.folder / which
        if version is None: return link.unlink(missing_ok=True)
        new = link.with_name(f"{which}.new")
        new.unlink(missing_ok=True)
        new.symlink_to(version.relative_to(self.folder))
        new.rename(link)

    def next_version(self):
        numbers = [int(one.name) for one in self.versions.iterdir()] if self.versions.is_dir() else []
        return self.versions / str(max(numbers, default=0) + 1)

    def installed(self):
        """The version in use."""
        if self.about is None or not self.version("current"): raise Trouble(f'There is no service "{self.id}" in {self.root}.', INSTALL)
        return self.version("current")

    @contextmanager
    def alone(self):
        """One change at a time. The lock is on the folder with the units, so it leaves no file."""
        self.unit.parent.mkdir(parents=True, exist_ok=True)
        folder = os.open(self.unit.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            try: fcntl.flock(folder, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError: raise Trouble("Another voice-kit is at work. Try again when it has finished.", INSTALL) from None
            yield
        finally: os.close(folder)


def write(path, text, mode=0o600):
    """All of it or nothing."""
    new = path.with_name(f".{path.name}.new")
    new.unlink(missing_ok=True)
    with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode), "w") as file:
        file.write(text)
        file.flush()
        os.fsync(file.fileno())
    new.rename(path)


def drop_if_empty(*folders):
    for folder in folders:
        try: folder.rmdir()
        except OSError: pass
