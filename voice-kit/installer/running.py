"""The service while it runs: systemd's side of it, and what it says itself. Another program at its address is left alone."""
import errno, socket, subprocess, time

from . import unit, versions
from .http import Refused, ask
from .place import drop_halves, write
from .trouble import COMPUTER, SETTINGS, WRONG, Trouble

LONGEST = 300   # Seconds until it is ready. Nemotron takes 30 to 70.
UNSURE = 10     # Seconds in which it may answer after all.
PAUSE = .5
STILL = {"helpers": "what hears and what speaks don't start", "chat": "the chat server isn't there, or refuses what it is asked"}


# systemd
def systemctl(*command, check=True):
    """What it prints, or None if it failed."""
    done = subprocess.run(["systemctl", "--user", "--quiet", *command], stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if check and done.returncode: raise Trouble(f"systemd refused: {done.stderr.strip() or ' '.join(command)}", COMPUTER)
    return None if done.returncode else done.stdout.strip()


def shown(place, what): return systemctl("show", "--value", "-p", what, place.unit_name)


def runs(place): return shown(place, "ActiveState") in ("active", "reloading", "deactivating")
def is_off(place): return shown(place, "ActiveState") in ("inactive", "failed")   # Not while systemd waits to start it again.
def at_login(place): return place.unit.parent / "default.target.wants" / place.unit_name   # What has it start with the user's session.


def check_name(place):
    """Before the first install. systemd may know a unit of this name that has no file, or has it elsewhere."""
    if place.unit.exists(follow_symlinks=False) or shown(place, "LoadState") != "not-found":
        raise Trouble(f"There is another {place.unit_name} already. Choose another name for this service.", SETTINGS)


def use(place, version):
    """Runs this version from now on, and whenever the user logs in."""
    unit.check_ours(place)
    if unit.version_of(place) != version: write(place.unit, (version / "unit").read_text(), 0o644)
    systemctl("daemon-reload")
    systemctl("enable", place.unit_name)
    systemctl("restart", place.unit_name)


def drop(place):
    unit.check_ours(place)
    if not is_off(place): systemctl("stop", place.unit_name)
    if place.unit.exists(): systemctl("disable", place.unit_name)
    place.unit.unlink(missing_ok=True)
    if at_login(place).is_symlink(): at_login(place).unlink()   # The unit's file was gone already.
    drop_halves(place.unit)
    systemctl("daemon-reload")
    systemctl("reset-failed", place.unit_name, check=False)


# Its address
def check_address(place, at):
    """Before it is started there: does anything else use this port or socket?"""
    here = runs(place)
    if here: check_own_folder(place)
    # systemd makes it for a service with a port too.
    elif place.socket.parent.exists(follow_symlinks=False): raise Trouble(f"{place.socket.parent} is used by something else. Choose another name for this service.", SETTINGS)
    if "port" in at and not (here and at == address(place)): check_port(at["port"])


def check_own_folder(place):
    """systemd takes it away with all that is in it when the service stops."""
    folder = place.socket.parent
    for one in folder.iterdir() if folder.is_dir() else ():
        if one != place.socket or "port" in address(place): raise Trouble(f"{one} isn't voice-kit's, and would be deleted when the service stops. Move it elsewhere first.", SETTINGS)


def check_port(port):
    with socket.socket() as one:
        one.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try: one.bind(("127.0.0.1", port))
        except OSError as e:
            if e.errno != errno.EADDRINUSE: raise
            raise Trouble(f'Another program uses port {port}. Choose another "port" in [service].', SETTINGS) from None


def address(place):
    """Where the version answers that systemd runs."""
    return versions.where(unit.version_of(place) or place.installed())


# What it says
def state(place):
    """What it says of itself. None if it doesn't answer, or if something else does."""
    try: found = ask(address(place), "/state")
    except (OSError, Refused): return None
    return found if isinstance(found, dict) and found.get("service") == place.id else None


def check_protocol(version):
    """A v1 registration needs v1 readiness from the listener it will use."""
    if versions.adapter(version) != "build": return
    try:
        ready = ask(versions.where(version), "/readyz", timeout=1)
    except (OSError, Refused):
        ready = None
    majors = ready.get("versions") if isinstance(ready, dict) else None
    if not isinstance(majors, list) or not any(type(major) is int and major == 1 for major in majors):
        raise Trouble("The listener did not report Build voice service v1 readiness.", WRONG)


def busy(): return Trouble("Somebody is talking with it. Try again when the conversation is over.", WRONG)


class Unsure(Trouble): pass


def unsure(place):
    return Unsure(f"The service runs but doesn't answer, so somebody may be talking with it. If you know that nobody is, stop it first: systemctl --user stop {place.unit_name}. "
                   f"Or remove it whatever it does: voice-kit remove {place.id} --even-if-talking", WRONG)


def check_idle(place):
    if not runs(place): return
    now = state(place)
    if not now: raise unsure(place)
    if now["talking"]: raise busy()


def rest(place):
    """Makes sure that nobody is talking, and that no conversation begins in the next minute."""
    check_idle(place)
    if not runs(place): return
    try: ask(address(place), "/rest", method="POST")
    except Refused as e: raise (busy() if e.status == 409 else unsure(place)) from None
    except OSError: raise unsure(place) from None


def rest_after_failure(place):
    """As `rest`, for a version that may not have come far. One that never listened for longer than a moment can't be in a conversation."""
    until = time.monotonic() + UNSURE
    while True:
        try: return rest(place)
        except Unsure:
            if time.monotonic() >= until: raise
        time.sleep(PAUSE)


def wait_until_ready(place):
    until, now = time.monotonic() + LONGEST, None
    while time.monotonic() < until:
        now = state(place) or now
        if now and now["ready"]:
            check_protocol(unit.version_of(place) or place.installed())
            return
        time.sleep(PAUSE)
    why = STILL.get(now["waits_for"], "nobody knows why") if now else "it doesn't start"
    raise Trouble(f"The service isn't ready after {LONGEST:.0f} seconds: {why}.", WRONG)
