"""The service while it runs: systemd's side of it, and what it says itself."""
import subprocess, time

from .http import Refused, ask
from .place import write
from .trouble import COMPUTER, WRONG, Trouble

LONGEST = 300   # Seconds until it is ready. Nemotron takes 30 to 70.
STILL = {"helpers": "what hears and what speaks don't start", "chat": "the chat server isn't there, or refuses what it is asked"}


def systemctl(*command, check=True):
    done = subprocess.run(["systemctl", "--user", "--quiet", *command], stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if check and done.returncode: raise Trouble(f"systemd refused: {done.stderr.strip() or ' '.join(command)}", COMPUTER)
    return done.returncode == 0


def use(place, version):
    """Runs this version from now on, and whenever the user logs in."""
    write(place.unit, (version / "unit").read_text(), 0o644)
    systemctl("daemon-reload")
    systemctl("enable", place.unit_name)
    systemctl("restart", place.unit_name)


def drop(place):
    if place.unit.exists(): systemctl("disable", "--now", place.unit_name)
    place.unit.unlink(missing_ok=True)
    systemctl("daemon-reload")
    systemctl("reset-failed", place.unit_name, check=False)


def state(where):
    """What it says of itself; None if it doesn't run."""
    try: return ask(where, "/state")
    except (OSError, Refused): return None


def busy(): return Trouble("Somebody is talking with it. Try again when the conversation is over.", WRONG)


def check_idle(where):
    if (state(where) or {}).get("talking"): raise busy()


def rest(where):
    """Makes sure that nobody is talking, and that no conversation begins in the next minute."""
    try: ask(where, "/rest", method="POST")
    except Refused as e:
        if e.status == 409: raise busy() from None
    except OSError: pass   # It doesn't run.


def wait_until_ready(where):
    until, now = time.monotonic() + LONGEST, None
    while time.monotonic() < until:
        now = state(where) or now
        if now and now["ready"]: return
        time.sleep(.5)
    why = STILL.get(now["waits_for"], "nobody knows why") if now else "it doesn't start"
    raise Trouble(f"The service isn't ready after {LONGEST:.0f} seconds: {why}.", WRONG)
