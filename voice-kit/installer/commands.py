"""The commands. SETUP.md describes them for the user."""
import argparse, os, signal, sys
from dataclasses import replace
from pathlib import Path

from . import checks, logs, registration, running, settings, unit, versions
from .deleting import drop_if_empty
from .packages import Packages, gigabytes
from .place import BRIDGES, Place, config_home
from .trouble import INSTALL, Trouble


def config_of(o): return Path(os.path.abspath(o.config)) if o.config else config_home() / f"build-voice/{o.id}.toml"
def bridge_of(o): return Path(os.path.abspath(o.bridge_folder)) if o.bridge_folder else BRIDGES[o.channel]


def check_all(place, config, wanted=None):
    """What a version needs before it is made. The settings, if everything is right."""
    wanted = wanted or settings.read(config, place.id)
    checks.apart(place, config, wanted)
    if not checks.run((*checks.BEFORE, *checks.FILES, checks.CHAT), wanted): raise Trouble("Nothing was changed.", INSTALL)
    return wanted


def make_version(place, wanted):
    packages = Packages(place)
    download, installed = packages.sizes()
    print(f"Downloads {gigabytes(download)} of Python packages, which take {gigabytes(installed)} in {place.folder}." if download else "All packages are there already.", flush=True)
    packages.check_room()
    packages.make()
    return versions.make(place, packages, wanted)


def begin(place, version):
    """Has this version run, and waits until it can hold a conversation."""
    running.use(place, version)
    print("Starting. This takes up to a few minutes...", flush=True)
    running.wait_until_ready(place)


def after_failure(tidies, place):
    """What failed is more important than what then can't be tidied up."""
    try: tidies(place)
    except (Trouble, OSError) as e: print(f"Not everything could be tidied up: {said(e)}")


def can_stop(place, later):
    """After a failure: is it certain that nobody has begun to talk meanwhile? Otherwise it goes on, and the user is told what to do later."""
    try:
        unit.check_ours(place)
        running.rest_after_failure(place)
    except Trouble as e:
        print(f"It didn't work, but what runs now can't be stopped: {said(e)}\nSo it goes on, and nothing was deleted. When nobody is talking any more, run: {later}", flush=True)
        return False
    return True


# Install
def install(place, o):
    begun = was_cut_off(place)
    if begun: check_can_clear(place)
    else: checks.free(place)
    bridge, config = bridge_of(o), config_of(o)
    wanted = check_all(place, config)
    at = versions.at(place, wanted)
    if begun:
        registered = registration.managed_adapter(place)
        if registered not in (None, wanted.default_service_adapter):
            raise Trouble(f"Use adapter {registered} to finish the interrupted install before migrating it.", INSTALL)
    registration.check_new(place, bridge, at)
    if wanted.default_service_adapter == "build": registration.check_legacy(bridge, at)
    running.check_address(place, at)
    # Everything is right, so now what was begun can go.
    if begun: start_over(place)
    checks.memory(None)
    try:
        place.remember(config=str(config), bridge=str(bridge))
        version = make_version(place, wanted)
        # The packages took a while.
        registration.check_put(place, version)
        running.check_address(place, at)
        begin(place, version)
        registration.put(place, version)
        place.point("current", version)   # Now it is installed.
    except BaseException:
        if can_stop(place, f"voice-kit remove {place.id}"):
            print("It didn't work, so everything is being removed again.", flush=True)
            after_failure(clear, place)
        raise
    print(f'Installed. Build can now offer "{wanted.name}".')


def was_cut_off(place):
    """Is there an install that didn't come to its end, because of a power failure for one?"""
    if place.about and place.version("current"): raise Trouble(f'"{place.id}" is installed already. Use: voice-kit update {place.id}', INSTALL)
    return place.about is not None


def check_can_clear(place):
    """Before anything is stopped or deleted: is it all as voice-kit made it, and is nobody talking?"""
    for one in place.not_ours(): raise Trouble(f"{one} isn't voice-kit's. Move it elsewhere first.", INSTALL)
    check_only_ours(place)
    running.check_idle(place)


def start_over(place):
    print("The last install was cut off, so it starts over.", flush=True)
    running.rest(place)
    clear(place)
    checks.free(place)


# Update and back
def update(place, o):
    check_can_change(place)
    config = config_of(o) if o.config else place.config
    wanted = settings.read(config, place.id)
    wanted = update_adapter(place, wanted, o.migrate_adapter)
    check_chat_change(place, wanted, o.migrate_chat or o.migrate_adapter)
    check_all(place, config, wanted)
    try: new = make_version(place, wanted)
    except BaseException:
        after_failure(tidy, place)
        raise
    change(place, new, {**place.about, "config": str(config)})
    print(f"Updated. To go back: voice-kit back {place.id}")


def update_adapter(place, wanted, migrate):
    current = place.installed()
    installed = versions.adapter(current)
    registered = registration.managed_adapter(place)
    selected = wanted.adapter or installed
    if migrate and not wanted.adapter:
        raise Trouble('Set "adapter" in [service] before using --migrate-adapter.', INSTALL)
    if selected != installed or registered not in (None, selected):
        if not migrate:
            raise Trouble(f"Set the intended [service] adapter, then run: voice-kit update {place.id} --migrate-adapter", INSTALL)
        if not registration.is_free(place):
            raise Trouble("The registration is managed separately. Install a service under a separate ID and address.", INSTALL)
        if wanted.adapter == "build":
            registration.check_legacy(place.bridge, versions.where(current), versions.at(place, wanted))
    if wanted.chat_adapter == "openai" and selected != "build":
        raise Trouble('Set adapter = "build" in [service] and use --migrate-adapter to switch from EdgeInstant.', INSTALL)
    return replace(wanted, adapter=selected)


def check_chat_change(place, wanted, migrate):
    current = versions.settings(place.installed())
    before = current.get("chat_adapter", "dory")
    changed_model = "model" in current and current["model"] != wanted.model
    if not migrate and (before != wanted.chat_adapter or changed_model):
        raise Trouble(f"To change the chat adapter or model, run: voice-kit update {place.id} --migrate-chat", INSTALL)


def back(place, _):
    check_can_change(place)
    new = place.version("previous")
    if not new: raise Trouble("There is no earlier version to go back to.", INSTALL)
    change(place, new, place.about)
    print(f"Went back to version {versions.about(new)['kit']}, with the settings that it had. To undo this: voice-kit back {place.id}")


def check_can_change(place):
    place.installed()
    unit.check_ours(place)
    registration.check_folder(place.bridge)
    running.check_idle(place)   # The checks would make voice slow.


def change(place, new, about):
    """From one version to another while nobody is talking, and back again if the other doesn't work. No version goes before one is known to run."""
    was, entry, users = (place.installed(), place.version("previous"), place.about), registration.held(place), registration.UsersName(place, new)
    try: ours = check_change(place, new, users)
    except BaseException:
        after_failure(tidy, place)
        raise
    try: switch(place, new, was[0], about, ours, users)
    except BaseException:
        if can_stop(place, f"voice-kit update {place.id}"):
            # On a full disk it can't be written, and needn't be if it is as it was.
            bring_back(place, was, ours and registration.held(place) != entry and registration.is_free(place), users)
            after_failure(tidy, place)
        raise
    tidy(place)


def bring_back(place, was, ours, users):
    print("It didn't work, so the version that was there is started again.", flush=True)
    try: switch(place, *was, ours, users)
    except (Trouble, OSError) as e:
        raise Trouble(f"The version that was there couldn't be brought back: {said(e)} Nothing was deleted. When that is put right, run: voice-kit update {place.id}", INSTALL) from None


def check_change(place, new, users):
    """The last checks, and the service rests from here on. False if Build is led to something that isn't ours: that stays so."""
    ours = registration.is_free(place)
    current = place.installed()
    if versions.adapter(new) != versions.adapter(current) and not ours:
        raise Trouble("The registration is managed separately. Install a service under a separate ID and address.", INSTALL)
    if versions.adapter(new) == "build":
        registration.check_legacy(place.bridge, versions.where(current), versions.where(new))
    if ours: registration.check_put(place, new, users.now())
    else:
        print(f"{registration.file(place)} leads to something else, so it stays as it is.")
        registration.check_address(place, place.bridge, versions.where(new))
    running.check_address(place, versions.where(new))
    running.rest(place)
    return ours


def switch(place, version, previous, about, ours, users):
    """What says which version is in use comes last. Whatever is right already isn't written again: that works on a full disk too."""
    begin(place, version)
    if ours: registration.put(place, version, users)
    place.remember(**about)
    place.point("previous", previous)
    place.point("current", version)


def tidy(place):
    """Drops versions that are neither in use nor the one to go back to, and the packages that only those had."""
    kept = [version for version in (place.version("current"), place.version("previous"), unit.version_of(place)) if version]
    for version in place.numbered():
        if version not in kept: place.delete(version)
    Packages(place).drop_unused(kept)


# Remove
def remove(place, o):
    if place.about is None: raise place.missing()
    check_only_ours(place)
    if not o.even_if_talking: running.rest(place)
    config, left = place.config, clear(place)
    print(f"Removed. Your settings ({config}), the speech files and the chat server are still there: delete them yourself if you don't need them.")
    for one in left: print(f"{one} is still there too, because it holds something that voice-kit didn't make.")


def check_only_ours(place):
    """What goes when the service stops and is taken away."""
    unit.check_ours(place)
    registration.check_folder(place.bridge)
    if running.runs(place): running.check_own_folder(place)


def clear(place):
    """Takes away everything that was installed, however far it got. What stays because it isn't ours: files and folders."""
    left = []
    if place.about:
        running.drop(place)
        if not registration.remove(place): left.append(registration.file(place))
    if not place.erase(): left.append(place.folder)
    drop_if_empty(place.usual, running.at_login(place).parent)   # A folder that the user named with --folder stays, even an empty one.
    return left


# Doctor
def doctor(place, o):
    """Before the service is installed, and when it doesn't work."""
    begun, here = place.about is not None, place.version("current") is not None
    config = config_of(o) if o.config or not begun else place.config
    good = checks.run(checks.BEFORE, None)
    wanted = None
    try:
        wanted = settings.read(config, place.id)
        checks.apart(place, config, wanted)
        print("ok  Settings")
    except Trouble as e:
        print(f"--  {e}")
        good = False
    if wanted:
        installed = versions.adapter(place.installed()) if here else None
        registered = registration.managed_adapter(place) if here else None
        print(f"    Adapter: {installed or wanted.adapter or 'edgeinstant'}")
        if registered not in (None, installed):
            print(f"    The registration uses {registered}. Set the intended [service] adapter and run: voice-kit update {place.id} --migrate-adapter")
        if installed and wanted.adapter and wanted.adapter != installed:
            print(f"    Settings request {wanted.adapter}. To migrate: voice-kit update {place.id} --migrate-adapter")
        good &= checks.run(checks.FILES, wanted)
        if here and (running.state(place) or {}).get("talking"): print("    Chat server: not tried, because somebody is talking.")
        else: good &= checks.run([checks.CHAT], wanted)
    if here: good &= checks.run(checks.AFTER, place)
    elif begun: print(f"    The last install was cut off. To start over: voice-kit install {place.id}")
    else: good &= checks.run(checks.NEW, checks.New(place, bridge_of(o), wanted and versions.at(place, wanted), wanted and wanted.default_service_adapter))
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
        if name == "update":
            one.add_argument("--migrate-adapter", action="store_true", help="allow the adapter in the settings to replace the installed adapter")
            one.add_argument("--migrate-chat", action="store_true", help="allow the chat adapter or named model in the settings to replace the installed one")
        if name in ("install", "doctor"):
            one.add_argument("--channel", choices=BRIDGES, default="production", help="which of Build's bridges on this computer it is for")
            one.add_argument("--bridge-folder", help="the folder of the bridge, if it is another one")
        if name == "remove": one.add_argument("--even-if-talking", action="store_true", help="don't ask the service whether somebody is talking")
    logs.add_arguments(commands, service_id)
    return p.parse_args()


def said(e): return e.args[0] if isinstance(e, Trouble) else f"{e.strerror or e}{f' ({e.filename})' if e.filename else ''}."


def stop(*_): sys.exit("voice-kit: stopped.")


def main():
    o = arguments()
    os.umask(0o077)
    for one in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP): signal.signal(one, stop)   # What was begun is undone.
    if o.command == "logs": return logs.run(o)
    try:
        if "XDG_RUNTIME_DIR" not in os.environ: raise Trouble("voice-kit needs a login of the user that Build runs as, with systemd.", INSTALL)
        place, (command, _) = Place(o.id, o.folder), COMMANDS[o.command]
        place.check_folder()
        if command is doctor: return doctor(place, o)
        with place.alone(): command(place, o)
        return 0
    except Trouble as e: print(f"voice-kit: {e}")
    except OSError as e: print(f"voice-kit: {said(e)}")
    return 1
