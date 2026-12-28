"""The file that tells Build's bridge about the service, in the folder `voice.d` that all voice services share.

The bridge takes no service at all from a folder that others can use, or that holds too much.
"""
import json, os, stat

from . import versions
from .place import drop_halves, drop_if_empty, write
from .trouble import REGISTER, Trouble

SERVICES, ENTRIES = 32, 128   # What the bridge takes. Entries are files of any kind, unfinished ones too.


def file(place, bridge=None): return (bridge or place.bridge) / "voice.d" / f"{place.id}.json"


def content(version): return {"version": 1, "name": versions.about(version)["name"], "adapter": "edgeinstant", **versions.where(version)}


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
    if sum(one.suffix == ".json" for one in others) >= SERVICES: raise Trouble(f"Build takes {SERVICES} voice services at most, and there are others enough in {bridge}/voice.d.", REGISTER)
    if len(others) + 1 + spare > ENTRIES: raise Trouble(f"Build takes {ENTRIES} files at most in {bridge}/voice.d, and there are too many. Delete those that you don't need.", REGISTER)


def others_in(place, bridge):
    folder = bridge / "voice.d"
    return [one for one in folder.iterdir() if one != file(place, bridge)] if folder.is_dir() else []


def check_new(place, bridge, at):
    """Before anything is installed: can the service be added?"""
    if not bridge.is_dir(): raise Trouble(f"There is no Build bridge of yours in {bridge}.", REGISTER)
    check_folder(bridge)
    if file(place, bridge).exists(follow_symlinks=False): raise Trouble(f'Build already has another service "{place.id}". Choose another name for this one.', REGISTER)
    check_room(place, bridge)
    for one in others_in(place, bridge):
        if at and at.items() <= (parsed(one) or {}).items(): raise Trouble(f"The service in {one} has the same address. Choose another one for this service.", REGISTER)


# The file
def parsed(path):
    """What a plain file holds. None if it is anything else."""
    try: found = json.loads(path.read_text()) if path.is_file() and not path.is_symlink() else None
    except (OSError, ValueError): return None
    return found if isinstance(found, dict) else None


def leads_to(place, *made):
    """Is it as we made it for one of these? The user may have changed the name."""
    found = parsed(file(place))
    return bool(found) and any({**found, "name": ""} == {**content(one), "name": ""} for one in made)


def is_ours(place): return leads_to(place, *place.whole())


def is_free(place):
    """Can we write it? Not if somebody put something of their own there."""
    return not file(place).exists(follow_symlinks=False) or is_ours(place)


def check_put(place, version):
    """Before anything is changed: can the file lead to this version? False if it does already."""
    check_folder(place.bridge)
    if not is_free(place): raise Trouble(f"{file(place)} isn't as voice-kit made it, so it stays as it is.", REGISTER)
    if parsed(file(place)) == content(version): return False
    check_room(place, place.bridge)
    return True


def put(place, version):
    if not check_put(place, version): return
    file(place).parent.mkdir(mode=0o700, exist_ok=True)
    write(file(place), json.dumps(content(version)) + "\n")


def remove(place):
    """False if there is a file that isn't ours: that stays."""
    check_folder(place.bridge)
    if is_ours(place): file(place).unlink()
    drop_halves(file(place))
    drop_if_empty(file(place).parent)
    return not file(place).exists(follow_symlinks=False)


def check(place):
    """Does Build know the version in use?"""
    check_folder(place.bridge)
    check_room(place, place.bridge, spare=0)
    if not leads_to(place, place.installed()): raise Trouble(f"Build doesn't know this service: {file(place)} is missing, or leads elsewhere.", REGISTER)
    about = os.stat(file(place), follow_symlinks=False)
    if about.st_uid != os.getuid() or stat.S_IMODE(about.st_mode) not in (0o600, 0o400) or about.st_nlink != 1:
        raise Trouble(f"Build doesn't take {file(place)}: it has to be a file of yours alone, without a second name. Run: chmod 600 '{file(place)}'", REGISTER)
