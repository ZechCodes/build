"""The file that tells Build's bridge about the service."""
import json, os, stat

from . import versions
from .place import drop_if_empty, write
from .trouble import REGISTER, Trouble

MOST = 32   # Services that a bridge takes.


def file(place): return place.bridge / "voice.d" / f"{place.id}.json"


def content(version): return {"version": 1, "name": versions.about(version)["name"], "adapter": "edgeinstant", **versions.where(version)}


def check(place, bridge):
    """Before anything is installed: can the service be added?"""
    if not bridge.is_dir(): raise Trouble(f"There is no Build bridge of yours in {bridge}.", REGISTER)
    folder = bridge / "voice.d"
    if (folder / f"{place.id}.json").exists(follow_symlinks=False): raise Trouble(f'Build already has another service "{place.id}". Choose another name for this one.', REGISTER)
    if not folder.exists(follow_symlinks=False): return
    about = os.stat(folder, follow_symlinks=False)
    if not stat.S_ISDIR(about.st_mode) or about.st_uid != os.getuid() or about.st_mode & 0o077:
        raise Trouble(f"{folder} has to be a folder of yours alone. Run: chmod 700 '{folder}'", REGISTER)
    if len(list(folder.glob("*.json"))) >= MOST: raise Trouble(f"Build already has {MOST} voice services, and takes no more.", REGISTER)


def add(place, version):
    file(place).parent.mkdir(mode=0o700, exist_ok=True)
    write(file(place), json.dumps(content(version)) + "\n")


def is_ours(place, version):
    """Does it still lead to this version? The user may have changed the name."""
    try: found = json.loads(file(place).read_text())
    except (OSError, ValueError): return False
    ours = content(version)
    return isinstance(found, dict) and {**found, "name": ours["name"]} == ours


def remove(place, version):
    """False if the file is there, but isn't ours."""
    if is_ours(place, version): file(place).unlink()
    drop_if_empty(file(place).parent)
    return not file(place).exists(follow_symlinks=False)
