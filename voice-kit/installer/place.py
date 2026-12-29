"""Where one service is on this computer.

    <root>/<id>/voice-kit.json     says that this folder is ours, which settings file it is for, and which bridge
    <root>/<id>/python, parts/     Python and its packages, shared by the versions
    <root>/<id>/versions/<n>/      our program, the settings as they were read, and links to its parts and the user's files
    <root>/<id>/current, previous  links to two of them
    <root>/<id>/state/             the log
"""
import fcntl, json, os, re, secrets, stat
from contextlib import contextmanager
from pathlib import Path

from . import deleting
from .trouble import INSTALL, Trouble

HOME = Path.home()
MARKER = "voice-kit.json"
MADE_FOR = "# Made by voice-kit, for {folder}. `voice-kit remove {id}` takes it away."   # The first line of each unit.
LINKS = ("current", "previous")
MADE = (*LINKS, "versions", "parts", "python", "cache", "state")   # What voice-kit puts beside it.
SHARED = ("versions", "parts", "python")   # Each holds one folder for every version or package.
LONGEST = 1 << 16   # Bytes. No file that voice-kit reads here is nearly as long.
BRIDGES = {"production": HOME / ".build", "dev": HOME / ".local/state/build-dev"}


def config_home(): return Path(os.environ.get("XDG_CONFIG_HOME") or HOME / ".config")
def data_home(): return Path(os.environ.get("XDG_DATA_HOME") or HOME / ".local/share")
def runtime(): return Path(os.environ["XDG_RUNTIME_DIR"])


class Place:
    def __init__(self, id, root=None, *, resolve_root=True):
        self.id = id
        self.unit_name = f"build-voice-{id}.service"
        self.unit = config_home() / "systemd/user" / self.unit_name
        self.usual = data_home() / "build-voice"
        root = Path(root) if root else self.root_in_use()
        # Installation compares real paths. Log commands verify the original components instead.
        self.root = root.resolve() if resolve_root else root.absolute()
        self.folder = self.root / id
        self.state, self.versions = self.folder / "state", self.folder / "versions"

    @property
    def socket(self): return runtime() / f"build-voice-{self.id}" / "service.sock"

    def root_in_use(self):
        """Where the service was installed, as its unit says. Whether the unit is ours is checked before anything is changed."""
        begins, ends = MADE_FOR.format(folder="\n", id=self.id).split("\n")
        first = os.fsdecode(read(self.unit) or b"").split("\n")[0]
        folder = Path(first.removeprefix(begins).removesuffix(ends))
        named = first == f"{begins}{folder}{ends}" and folder.is_absolute() and folder.name == self.id
        return folder.parent if named else self.usual

    def check_folder(self):
        """Before anything in it is believed or deleted: a link leads to what may be another service's."""
        for one in (self.folder, *(self.folder / name for name in MADE if name not in LINKS)): deleting.check_no_link(one)
        for folder in (self.folder / name for name in SHARED):
            for one in folder.iterdir() if folder.is_dir() else (): deleting.check_no_link(one)

    def delete(self, one): deleting.delete(self.folder, one)

    # What is remembered
    @property
    def about(self):
        found = read(self.folder / MARKER)
        return found and json.loads(found)

    def remember(self, **about):
        self.folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        if about != self.about: write(self.folder / MARKER, json.dumps(about) + "\n")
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
        if version == self.version(which): return
        if version is None: return link.unlink()
        with in_place_of(link) as new: new.symlink_to(version.relative_to(self.folder))

    def numbered(self): return [one for one in self.versions.iterdir() if one.name.isdecimal()] if self.versions.is_dir() else []

    def next_version(self): return self.versions / str(max((int(one.name) for one in self.numbered()), default=0) + 1)

    def whole(self):
        """The versions that were made to the end. Their unit comes last."""
        return [one for one in self.numbered() if (one / "unit").is_file()]

    def installed(self):
        """The version in use."""
        if self.about is None or not self.version("current"): raise self.missing()
        return self.version("current")

    def missing(self): return Trouble(f'There is no service "{self.id}" in {self.root}. If you installed it in another folder, name that folder with --folder.', INSTALL)

    def is_empty(self):
        return self.folder.is_dir() and not self.folder.is_symlink() and set(self.folder.iterdir()) == set(halves(self.folder / MARKER))

    def not_ours(self):
        """What somebody else put in its folder."""
        made = {self.folder / name for name in (*MADE, MARKER)}
        return sorted(set(self.folder.iterdir()) - made - {one for path in made for one in halves(path)})

    def erase(self):
        """Takes away what voice-kit made in its folder. False if something else is in there: that stays."""
        for name in MADE: self.delete(self.folder / name)
        drop_halves(*(self.folder / name for name in (*MADE, MARKER)))
        (self.folder / MARKER).unlink(missing_ok=True)
        deleting.drop_if_empty(self.folder)
        return not self.folder.exists()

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


@contextmanager
def in_place_of(path):
    """A new name beside `path`. What is made there takes its place, or goes if anything fails."""
    new = path.with_name(f"{half(path)}{secrets.token_hex(8)}")
    try:
        yield new
        new.rename(path)
    finally: new.unlink(missing_ok=True)


def half(path): return f".{path.name}.voice-kit-"


def halves(path):
    """Those that exist. A name that only begins like ours is somebody else's."""
    return [one for one in path.parent.glob(f"{half(path)}*") if re.fullmatch("[0-9a-f]{16}", one.name.removeprefix(half(path)))]


def drop_halves(*paths):
    """What a voice-kit that was killed didn't finish."""
    for path in paths:
        for one in halves(path): one.unlink()


def read(path):
    """What a plain file holds. None if there is none, or something else: a link leads elsewhere, and a pipe may never end."""
    try: file = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError: return None
    try: found = os.read(file, LONGEST + 1) if stat.S_ISREG(os.fstat(file).st_mode) else None
    finally: os.close(file)
    return found if found is not None and len(found) <= LONGEST else None


def write(path, text, mode=0o600):
    """All of it or nothing."""
    with in_place_of(path) as new, open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode), "w") as file:
        file.write(text)
        file.flush()
        os.fsync(file.fileno())
