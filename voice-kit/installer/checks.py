"""What has to be right before the service can run. Each check raises Trouble, or returns a remark or nothing."""
import hashlib, json, os, platform, shutil, stat, subprocess, tarfile
from dataclasses import dataclass
from pathlib import Path

from chat_protocol import InvalidReply
from native_profile import read_profile

from . import chat, registration, running, unit, versions
from .packages import PARTS
from .place import Place
from .settings import PATH
from .trouble import COMPUTER, INSTALL, PROFILE, SETTINGS, SPEECH, WRONG, Trouble

JAIL = Path(__file__).resolve().parent.parent / "service/jail.sh"
LATE = 1.5     # Seconds behind the user that are worth telling. About half a second is usual.
MEMORY = 9 << 30   # Nemotron takes 5.5 GB while it is loaded, and 2.5 GB to unpack it.
# The files that we tried, as sha256sum lists them. Others may work.
TRIED = {name: checksum for checksum, name in (line.split() for line in """
283638054c44f6794e74fe9af9048d78a6d9d6c058c12131856c7859a62ac9cd  nemotron
4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d  model.safetensors
f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687  tokenizer.json
""".strip().splitlines())}
IN_NEMOTRON = {"model_config.yaml", "model_weights.ckpt"}
HOW = {"uv": "docs.astral.sh/uv", "bwrap": "the package bubblewrap", "systemctl": "systemd", "nice": "the package coreutils"}


# The computer
def computer(_):
    if (platform.system(), platform.machine()) != ("Linux", "x86_64"): raise Trouble("The service needs Linux on an x86-64 processor.", COMPUTER)
    if os.getuid() == 0: raise Trouble("Don't run voice-kit as root. It is for one user, the one that Build runs as.", COMPUTER)
    for name, source in HOW.items():
        if not shutil.which(name): raise Trouble(f"{name} isn't installed. It comes with {source}.", COMPUTER)
    if running.systemctl("show-environment", check=False) is None: raise Trouble("systemd doesn't run services for this user.", COMPUTER)


def sandbox(_):
    done = subprocess.run([JAIL, "/usr/bin/true"], stdin=subprocess.DEVNULL, capture_output=True)
    if done.returncode: raise Trouble("bwrap can't make a sandbox. On this computer, users may not be allowed to make namespaces.", COMPUTER)


def memory(_):
    free = next(int(line.split()[1]) << 10 for line in Path("/proc/meminfo").read_text().splitlines() if line.startswith("MemAvailable"))
    if free < MEMORY: raise Trouble(f"Only {free >> 30} GB of memory is free. The service takes up to {MEMORY >> 30} GB while it starts, and 4 GB later.", COMPUTER)


# The user's files
def plain_file(file, what):
    """Links are followed for Nemotron's file only: the sandbox sees nothing but the folder of the others."""
    try: about = os.stat(file, follow_symlinks=False)
    except FileNotFoundError: raise Trouble(f"{what} is missing: {file}", SPEECH) from None
    except OSError: raise Trouble(f"{what} can't be read: {file}", SPEECH) from None
    if not stat.S_ISREG(about.st_mode): raise Trouble(f"{what} has to be a plain file, not a link or a folder: {file}", SPEECH)
    if not os.access(file, os.R_OK): raise Trouble(f"{what} can't be read: {file}", SPEECH)


def tried(file, name):
    with open(file, "rb") as data: same = hashlib.file_digest(data, "sha256").hexdigest() == TRIED[name]
    return None if same else f"{file.name} isn't the file that we tried"


def nemotron(settings):
    file = settings.speech.resolve()
    plain_file(file, "Nemotron's file")
    try:
        with tarfile.open(file) as archive: inside = {os.path.basename(one.name) for one in archive}
    except (tarfile.TarError, EOFError): inside = set()
    if not inside >= IN_NEMOTRON: raise Trouble(f"This isn't a whole .nemo file: {file}", SPEECH)
    return tried(file, "nemotron")


def speech(settings):
    folder = settings.voice_folder.resolve()
    for name, what in (("model.safetensors", "Pocket's model"), ("tokenizer.json", "Pocket's tokenizer"), (f"{settings.voice}.safetensors", f'The voice "{settings.voice}"')):
        plain_file(folder / name, what)
    return tried(folder / "model.safetensors", "model.safetensors") or tried(folder / "tokenizer.json", "tokenizer.json")


def profile(settings):
    if not settings.profile: return
    if settings.chat_adapter == "openai":
        try:
            read_profile(settings.profile)
        except (InvalidReply, OSError):
            raise Trouble("The native prompt needs a private format 1 JSON file with instructions.", PROFILE) from None
        return
    from one_profile import text_of
    from prompts import Broken, read
    try: read("own", text_of(settings.profile)).counted(None)
    except Broken as e: raise Trouble(str(e), PROFILE) from None


# An installed service
def installed(place):
    version = place.installed()
    for name in PARTS:
        if not (version / name / "bin/python").exists(): raise Trouble(f'The packages for "{name}" are gone. Remove the service and install it again.', INSTALL)
    unit.check_ours(place)
    if not place.unit.exists(): raise Trouble(f"{place.unit} is missing. Run: voice-kit update {place.id}", INSTALL)
    if unit.version_of(place) != version: raise Trouble(f"The last update was cut off. Run: voice-kit update {place.id}", INSTALL)
    return f"version {versions.about(version)['kit']}"


def runs(place):
    version = place.installed()
    now = running.state(place)
    if not now: raise Trouble(f"The service doesn't run. Start it with: systemctl --user start {place.unit_name}", WRONG)
    if now["waits_for"]: raise Trouble(f"The service isn't ready: {running.STILL[now['waits_for']]}.", WRONG)
    if versions.settings(version)["profile"] and not now["own_profile"]: raise Trouble("Your own prompt can't be used, so the last good one is, or the one that comes with the service.", PROFILE)
    if now["talking"]: return "somebody is talking with it"
    running.check_protocol(version)


def hearing(place):
    """Whether it kept up with the user the last time. The service writes that down when a conversation ends."""
    last = last_heard(place.state)
    if not last: return "no conversation yet"
    behind = f"up to {last['behind']:.1f} seconds behind in the last conversation"
    if last["losses"]: raise Trouble(f"What hears was {behind}, and some of what was said was lost. Other work kept the processor too busy.", WRONG)
    return f"{behind}, so voice answered late" if last["behind"] >= LATE else None


def last_heard(state):
    for name in ("log.jsonl", "log.jsonl.1"):
        try: lines = (state / name).read_text().splitlines()
        except FileNotFoundError: continue
        for line in reversed(lines):
            if '"listened"' not in line: continue
            try: return json.loads(line)
            except ValueError: continue   # It was cut off.
    return None


# Before the first install
@dataclass(frozen=True)
class New:
    place: Place
    bridge: Path
    at: dict | None   # Its address, if the settings can be read.
    adapter: str | None = None


def free(place):
    """Nothing has its name, or is where it would be."""
    if not PATH.fullmatch(str(place.folder)): raise Trouble(f"The name of this folder has characters that systemd can't have: {place.folder}", INSTALL)
    if place.folder.exists(follow_symlinks=False) and not place.is_empty(): raise Trouble(f"{place.folder} is there already, and voice-kit didn't make it.", INSTALL)
    running.check_name(place)


def address(new):
    if new.at: running.check_address(new.place, new.at)


def registration_for(new):
    registration.check_new(new.place, new.bridge, new.at)
    if new.at and new.adapter == "build": registration.check_legacy(new.bridge, new.at)


def apart(place, config, wanted):
    """What the user keeps is never where voice-kit or systemd clean up."""
    files = [config, wanted.speech, wanted.voice_folder, *([wanted.profile] if wanted.profile else []), *([Path(wanted.chat["socket"])] if "socket" in wanted.chat else [])]
    for folder, whose in ((place.folder, "voice-kit"), (place.socket.parent, "this service")):
        for file in files:
            if is_in(file, folder): raise Trouble(f"{file} has to be somewhere else: {folder} is for {whose} alone.", SETTINGS)


def is_in(file, folder): return folder in (file, *file.parents) or folder.resolve() in (file.resolve(), *file.resolve().parents)


BEFORE = (("Computer", computer), ("Sandbox", sandbox))
FILES = (("Nemotron's file", nemotron), ("Pocket's files", speech), ("Prompt", profile))
CHAT = ("Chat server", lambda settings: chat.check(settings))
MEMORY_CHECK = ("Memory", memory)
NEW = (("Name", lambda new: free(new.place)), ("Address", address), ("Build", registration_for))
AFTER = (("Installed service", installed), ("Running service", runs), ("Hearing", hearing), ("Build", registration.check))


def run(checks, about):
    """Shows how each check went. False if one found trouble."""
    good = True
    for name, check in checks:
        try: remark = check(about)
        except Trouble as e:
            print(f"--  {name}: {e}")
            good = False
        else: print(f"ok  {name}{f' ({remark})' if remark else ''}")
    return good
