"""The commands. SETUP.md describes them for the user."""
import argparse, os, shutil, signal, sys
from pathlib import Path

from . import checks, registration, running, settings, unit, versions
from .packages import Packages, gigabytes
from .place import BRIDGES, MARKER, Place, config_home, drop_if_empty
from .settings import PATH
from .trouble import INSTALL, Trouble


def config_of(o): return Path(os.path.abspath(o.config)) if o.config else config_home() / f"build-voice/{o.id}.toml"


def check_all(place, config):
    """What a version needs before it is made. The settings, if everything is right."""
    wanted = settings.read(config, place.id)
    if not checks.run((*checks.BEFORE, *checks.FILES, checks.CHAT), wanted): raise Trouble("Nothing was changed.", INSTALL)
    return wanted


def make_version(place, wanted):
    packages = Packages(place.folder)
    download, installed = packages.sizes()
    print(f"Downloads {gigabytes(download)} of Python packages, which take {gigabytes(installed)} in {place.folder}." if download else "All packages are there already.", flush=True)
    packages.check_room()
    packages.make()
    return versions.make(place, packages, wanted)


def begin(place, version):
    """Has this version run, and waits until it can hold a conversation."""
    running.use(place, version)
    print("Starting. This takes up to a few minutes...", flush=True)
    running.wait_until_ready(versions.where(version))


# Install
def install(place, o):
    check_free(place)
    bridge = Path(os.path.abspath(o.bridge_folder)) if o.bridge_folder else BRIDGES[o.channel]
    registration.check(place, bridge)
    config = config_of(o)
    wanted = check_all(place, config)
    checks.memory(None)
    try:
        place.remember(config=str(config), bridge=str(bridge))
        version = make_version(place, wanted)
        place.point("current", version)
        begin(place, version)
        registration.add(place, version)
    except BaseException:
        print("It didn't work, so everything is being removed again.", flush=True)
        clear(place)
        raise
    print(f'Installed. Build can now offer "{wanted.name}".')


def check_free(place):
    if not PATH.fullmatch(str(place.folder)): raise Trouble(f"The name of this folder has characters that systemd can't have: {place.folder}", INSTALL)
    if place.folder.exists(follow_symlinks=False):
        if not (place.folder / MARKER).is_file(): raise Trouble(f"{place.folder} is there already, and voice-kit didn't make it.", INSTALL)
        if place.version("current"): raise Trouble(f'"{place.id}" is installed already. Use: voice-kit update {place.id}', INSTALL)
        clear(place)   # What is left of an install that was cut off.
    if place.unit.exists(follow_symlinks=False): raise Trouble(f"{place.unit} is there already. Choose another name for this service.", INSTALL)


# Update and back
def update(place, o):
    old = place.installed()
    running.check_idle(versions.where(old))   # The checks would make voice slow.
    config = config_of(o) if o.config else place.config
    wanted = check_all(place, config)
    new = place.next_version()
    try:
        make_version(place, wanted)
        change(place, old, new)
    except BaseException:
        tidy(place)
        raise
    place.remember(config=str(config), bridge=str(place.bridge))
    tidy(place)
    print(f"Updated. To go back: voice-kit back {place.id}")


def back(place, _):
    old, new = place.installed(), place.version("previous")
    if not new: raise Trouble("There is no earlier version to go back to.", INSTALL)
    change(place, old, new)
    print(f"Went back to version {versions.about(new)['kit']}, with the settings that it had. To undo this: voice-kit back {place.id}")


def change(place, old, new):
    """From one version to another while nobody is talking, and back again if the other doesn't work."""
    known = registration.is_ours(place, old) or not registration.file(place).exists(follow_symlinks=False)
    running.rest(versions.where(old))
    before = place.version("previous")
    try:
        place.point("current", new)
        place.point("previous", old)
        begin(place, new)
    except BaseException:
        print("It didn't work, so the version that was there is started again.", flush=True)
        place.point("current", old)
        place.point("previous", before)
        begin(place, old)
        raise
    if known: registration.add(place, new)


def tidy(place):
    """Drops versions that are neither in use nor the one to go back to, and the packages that only those had."""
    kept = [version for version in (place.version("current"), place.version("previous")) if version]
    for version in place.versions.iterdir():
        if version not in kept: shutil.rmtree(version)
    Packages(place.folder).drop_unused(kept)


# Remove
def remove(place, _):
    if place.about is None: raise Trouble(f'There is no service "{place.id}" in {place.root}.', INSTALL)
    version, config = place.version("current"), place.config
    if version: running.rest(versions.where(version))
    left = clear(place)
    print(f"Removed. Your settings ({config}), the speech files and the chat server are still there: delete them yourself if you don't need them.")
    if left: print(f"{left} is still there too, because it leads to something else.")


def clear(place):
    """Takes away everything that was installed, however far it got. What isn't ours and was left: a file, or None."""
    version, left = place.version("current"), None
    if unit.is_ours(place): running.drop(place)
    if version and not registration.remove(place, version): left = registration.file(place)
    if place.folder.exists(): shutil.rmtree(place.folder)
    drop_if_empty(place.root, place.unit.parent / "default.target.wants")
    return left


# Doctor
def doctor(place, o):
    """Before the service is installed, and when it doesn't work."""
    here = place.about is not None
    config = config_of(o) if o.config or not here else place.config
    good = checks.run(checks.BEFORE, None)
    try: wanted = settings.read(config, place.id)
    except Trouble as e:
        print(f"--  {e}")
        good = False
    else:
        print("ok  Settings")
        good &= checks.run(checks.FILES, wanted)
        busy = here and place.version("current") and (running.state(versions.where(place.version("current"))) or {}).get("talking")
        if busy: print("    Chat server: not tried, because somebody is talking.")
        else: good &= checks.run([checks.CHAT], wanted)
    good &= checks.run(checks.AFTER, place) if here else checks.run([checks.MEMORY_CHECK], None)
    print("Everything is right." if good else "Something has to be put right first.")
    return 0 if good else 1


COMMANDS = {"install": (install, "install a service"), "doctor": (doctor, "say what is missing or wrong"), "update": (update, "use this version of voice-kit, and the settings as they are now"),
            "back": (back, "use the version and the settings from before the last update"), "remove": (remove, "take the service away again")}


def service_id(text):
    if not settings.ID.fullmatch(text) or text == "legacy": raise argparse.ArgumentTypeError("a name has up to 32 small letters, digits, dashes and underscores, and begins with a letter")
    return text


def arguments():
    p = argparse.ArgumentParser(prog="voice-kit", description="Build's voice service on this computer.")
    commands = p.add_subparsers(dest="command", required=True)
    for name, (_, about) in COMMANDS.items():
        one = commands.add_parser(name, help=about)
        one.add_argument("id", type=service_id, help='the name of the service, such as "desk"')
        one.add_argument("--folder", help="where services are installed, if not in ~/.local/share/build-voice")
        if name in ("install", "doctor", "update"): one.add_argument("--config", help="the settings file, if not ~/.config/build-voice/NAME.toml")
        if name == "install":
            one.add_argument("--channel", choices=BRIDGES, default="production", help="which of Build's bridges on this computer it is for")
            one.add_argument("--bridge-folder", help="the folder of the bridge, if it is another one")
    return p.parse_args()


def stop(*_): sys.exit("voice-kit: stopped.")


def main():
    o = arguments()
    os.umask(0o077)
    for one in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP): signal.signal(one, stop)   # What was begun is undone.
    try:
        if "XDG_RUNTIME_DIR" not in os.environ: raise Trouble("voice-kit needs a login of the user that Build runs as, with systemd.", INSTALL)
        place, (command, _) = Place(o.id, o.folder), COMMANDS[o.command]
        if command is doctor: return doctor(place, o)
        with place.alone(): command(place, o)
        return 0
    except Trouble as e:
        print(f"voice-kit: {e}")
        return 1
