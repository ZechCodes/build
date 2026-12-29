"""The file that tells Build's bridge about the service, in the folder `voice.d` that all voice services share.

The bridge takes no service at all from a folder that others can use, or that holds too much.
"""
import json, os, stat

from . import unit, versions
from .deleting import drop_if_empty
from .place import BRIDGES, drop_halves, read, write
from .settings import NAME
from .trouble import REGISTER, Trouble

SERVICES, ENTRIES = 32, 128   # What the bridge takes. Entries are files of any kind, unfinished ones too.
LARGEST = 4096   # Bytes in one file.


def file(place, bridge=None): return (bridge or place.bridge) / "voice.d" / f"{place.id}.json"


def name_of(version): return versions.about(version)["name"]
def content(version): return {"version": 1, "name": name_of(version), "adapter": versions.adapter(version), **versions.where(version)}


# The folder
def check_folder(bridge):
    """Before anything in it is read, written or taken away."""
    folder = bridge / "voice.d"
    try: about = os.stat(folder, follow_symlinks=False)
    except FileNotFoundError: return
    if not stat.S_ISDIR(about.st_mode): raise Trouble(f"{folder} has to be a folder, not a link or a file.", REGISTER)
    if about.st_uid != os.getuid() or stat.S_IMODE(about.st_mode) != 0o700: raise Trouble(f"{folder} has to be yours alone. Run: chmod 700 '{folder}'", REGISTER)


def check_room(place, bridge, spare=1):
    """Is there room for this service among the others? `spare` is for the moment in which its file is written."""
    others = others_in(place, bridge)
    if sum(map(is_service, others)) >= SERVICES: raise Trouble(f"Build takes {SERVICES} voice services at most, and there are others enough in {bridge}/voice.d.", REGISTER)
    if len(others) + 1 + spare > ENTRIES: raise Trouble(f"Build takes {ENTRIES} files at most in {bridge}/voice.d, and there are too many. Delete those that you don't need.", REGISTER)


def others_in(place, bridge):
    folder = bridge / "voice.d"
    return [one for one in folder.iterdir() if one != file(place, bridge)] if folder.is_dir() and not folder.is_symlink() else []


def is_service(path): return path.name.endswith(".json")   # The bridge reads no others.
def ours(place): return file(place, place.bridge.resolve()) if place.about and is_ours(place) else None


def check_new(place, bridge, at):
    """Before anything is installed: can the service be added?"""
    if not bridge.is_dir(): raise Trouble(f"There is no Build bridge of yours in {bridge}.", REGISTER)
    check_folder(bridge)
    its = file(place, bridge.resolve())
    if its != ours(place) and its.exists(follow_symlinks=False): raise Trouble(f'Build already has another service "{place.id}". Choose another name for this one.', REGISTER)
    check_room(place, bridge)
    if at: check_address(place, bridge, at)


# Its address
def check_address(place, bridge, at):
    """Is it for this service alone? A service that is stopped has its address still, and so has one of the other bridge on this computer."""
    own = (file(place, bridge.resolve()), ours(place))
    for root in {one.resolve() for one in (bridge, *BRIDGES.values())}:
        for one in (*filter(is_service, others_in(place, root)), file(place, root)):
            if one not in own and same_address(parsed(one), at): raise shared(one)
        if at != {"socket": str(place.socket)} and of_older_bridge(root / "voice.json", at): raise shared(root / "voice.json")


def same_address(found, at):
    try: return bool(found) and all(key in found and plain(found[key]) == plain(value) for key, value in at.items())
    except ValueError: return False   # No file can have such a name.


def plain(value): return os.path.realpath(value) if isinstance(value, str) else value


def of_older_bridge(path, at):
    """Older bridges know one service, from a file that can be turned off. If it has our own socket, the user made it for this service, as in SETUP.md."""
    found = parsed(path)
    return same_address(found, at) and found.get("enabled") is True


def shared(path): return Trouble(f"The service in {path} has the same address. Choose another one for this service, or delete that file if you don't use it.", REGISTER)


def check_legacy(bridge, *addresses):
    """An enabled voice.json always expects EdgeInstant at its address."""
    for root in {one.resolve() for one in (bridge, *BRIDGES.values())}:
        legacy = root / "voice.json"
        if any(of_older_bridge(legacy, at) for at in addresses):
            raise Trouble(f"The legacy service in {legacy} uses this listener. Install Build v1 under a separate service ID and address.", REGISTER)


# The file
def parsed(path):
    """What a plain file holds. None if it is anything else, or says something twice."""
    try: found = json.loads((read(path) or b"").decode(), object_pairs_hook=once)
    except (ValueError, RecursionError): return None
    return found if isinstance(found, dict) else None


def once(pairs):
    if len(dict(pairs)) < len(pairs): raise ValueError("a name is there twice")
    return dict(pairs)


def as_text(about): return json.dumps(about, sort_keys=True)   # For Python alone, 1 and true are the same.


def leads_to(place, *made):
    """Is it as we made it for one of these? The user may have changed the name."""
    return matches(parsed(file(place)), made)


def matches(found, made):
    return bool(found) and "name" in found and any(as_text({**found, "name": ""}) == as_text({**content(one), "name": ""}) for one in made)


def is_ours(place): return leads_to(place, *place.whole())


def managed_adapter(place):
    entry = parsed(file(place))
    return entry["adapter"] if matches(entry, place.whole()) else None


def is_free(place):
    """Can we write it? Not if somebody put something of their own there."""
    return not file(place).exists(follow_symlinks=False) or is_ours(place)


def held(place): return read(file(place))


# Whether Build takes it, whoever made it
def is_name(name): return isinstance(name, str) and bool(NAME.fullmatch(name))
def is_private(about): return about.st_uid == os.getuid() and stat.S_IMODE(about.st_mode) in (0o600, 0o400)


def check_file(place):
    path, again = file(place), f"Run: voice-kit update {place.id}"
    about = os.stat(path, follow_symlinks=False)
    if about.st_nlink != 1: raise Trouble(f"Build doesn't take {path}: it has to be a file without a second name. {again}", REGISTER)
    if not is_private(about): raise Trouble(f"Build doesn't take {path}: it has to be yours alone. Run: chmod 600 '{path}'", REGISTER)
    if about.st_size > LARGEST: raise Trouble(f"Build doesn't take {path}: it can have {LARGEST} bytes at most. {again}", REGISTER)
    if not is_name(parsed(path)["name"]): raise Trouble(f"Build doesn't take {path}: the name in it can have 64 letters, digits, spaces, dots, dashes and underscores. {again}", REGISTER)


# Writing it
def given(place):
    found = parsed(file(place))
    return found.get("name") if found and is_ours(place) else None


class UsersName:
    """The name that the user gave it there, if they did. They may do that while a version starts, too."""

    def __init__(self, place, new):
        self.place, self.seen = place, given(place)
        self.theirs = self.seen if is_name(self.seen) and self.seen not in self.came_with_a_version(new) else None

    def came_with_a_version(self, new):
        """With the version in use, or with one that was cut off."""
        place = self.place
        in_use, others = (place.version("current"), unit.version_of(place)), (place.version("previous"), new)
        return [name_of(one) for one in place.whole() if one in in_use or one not in others]

    def now(self):
        found = given(self.place)
        if is_name(found) and found != self.seen: self.seen = self.theirs = found
        return self.theirs


def wanted(version, name): return {**content(version), **({"name": name} if name else {})}


def is_right(place, version, name):
    if parsed(file(place)) != wanted(version, name): return False
    try: check_file(place)
    except Trouble: return False
    return True


def check_put(place, version, name=None):
    """Before anything is changed: can the file lead to this version, and to no other service?"""
    check_folder(place.bridge)
    if not is_free(place): raise Trouble(f"{file(place)} isn't as voice-kit made it, so it stays as it is.", REGISTER)
    check_address(place, place.bridge, versions.where(version))
    if versions.adapter(version) == "build": check_legacy(place.bridge, versions.where(version))
    if not is_right(place, version, name): check_room(place, place.bridge)


def put(place, version, users=None):
    """`users`: the name that the user gave it. It is looked up as late as possible, because they may be giving it one now."""
    check_put(place, version, users and users.now())
    file(place).parent.mkdir(mode=0o700, exist_ok=True)
    name = users and users.now()
    if is_right(place, version, name): return
    entry = wanted(version, name)
    if users: users.seen = entry["name"]   # Before it is written, because it may be cut off right after that.
    write(file(place), json.dumps(entry) + "\n")


def remove(place):
    """False if there is a file that isn't ours: that stays."""
    check_folder(place.bridge)
    if is_ours(place): file(place).unlink()
    drop_halves(file(place))
    drop_if_empty(file(place).parent)
    return not file(place).exists(follow_symlinks=False)


def check(place):
    """Does Build know the version in use, and take its file?"""
    check_folder(place.bridge)
    check_room(place, place.bridge, spare=0)
    if not leads_to(place, place.installed()): raise Trouble(f"Build doesn't know this service: {file(place)} is missing, or leads elsewhere.", REGISTER)
    check_file(place)
    check_address(place, place.bridge, versions.where(place.installed()))
