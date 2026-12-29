"""The user's settings file. SETUP.md has an example."""
import os, re, stat, tomllib
from dataclasses import dataclass
from pathlib import Path

from .trouble import SETTINGS, Trouble

LARGEST = 1 << 16
ID = re.compile(r"[a-z][a-z0-9_-]{0,31}")
NAME = re.compile(r"[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9._-])?")
VOICE = re.compile(r"[a-z0-9_-]{1,64}")
NATIVE_ADDRESS = re.compile(r"http://127\.0\.0\.1:([0-9]{1,5})/v1")
ADDRESS = re.compile(r"http://(?:127\.0\.0\.1|localhost):(\d{1,5})(?:/v1)?/?")
PATH = re.compile(r"/[\w ./+@,=~-]*")   # Others mean something to systemd.
PORTS = range(1024, 65536)
# What each table can have. The words after "/" can be left out.
KNOWN = {"stt": "adapter file", "chat": "model / adapter socket url base_url tools", "tts": "adapter folder voice", "prompts": "/ profile file", "service": "/ name port adapter"}
ADAPTERS = {"stt": "nemotron", "tts": "pocket"}
SERVICE_ADAPTERS = ("edgeinstant", "build")


@dataclass(frozen=True)
class Settings:
    speech: Path            # Nemotron's file
    voice_folder: Path      # Pocket's model, its tokenizer and the voices
    voice: str
    chat: dict              # {"socket": path} or {"port": number}
    model: str
    profile: Path | None    # The user's own; None is the one that comes with the service.
    port: int | None        # Of the service; None is a private socket.
    name: str               # What Build calls the service.
    adapter: str | None = None  # Omitted settings inherit the installed adapter on update.
    chat_adapter: str = "openai"
    chat_tools: bool = True

    @property
    def default_service_adapter(self):
        return self.adapter or ("build" if self.chat_adapter == "openai" else "edgeinstant")


def wrong(what): return Trouble(f"Settings: {what}", SETTINGS)


def read(file, id):
    tables = checked(parsed(file))
    chat, prompts, service = tables["chat"], tables["prompts"], tables["service"]
    name = service.get("name", f"{id.capitalize()} voice")
    if not NAME.fullmatch(name): raise wrong("the service's name can have 64 letters, digits, spaces, dots, dashes and underscores.")
    if not VOICE.fullmatch(tables["tts"]["voice"]): raise wrong('"voice" in [tts] is the name of a file without ".safetensors", such as "alba".')
    backend = chat.get("adapter", "openai")
    model = chat["model"]
    if not model.strip() or len(model.encode()) > 256 or not model.isprintable():
        raise wrong('"model" in [chat] must be a nonempty model ID of at most 256 bytes.')
    if backend == "openai" and service.get("adapter") == "edgeinstant":
        raise wrong('Native chat requires "build" in [service].')
    return Settings(path(tables["stt"]["file"], '"file" in [stt]'), path(tables["tts"]["folder"], '"folder" in [tts]'), tables["tts"]["voice"],
                    place_of(chat, backend), model, own_profile(prompts), port(service["port"], '"port" in [service]') if "port" in service else None,
                    name, service.get("adapter"), backend, chat.get("tools", True))


def parsed(file):
    try:
        about = os.stat(file)
        if not stat.S_ISREG(about.st_mode): raise wrong(f"{file} isn't a file.")
        if about.st_uid != os.getuid() or about.st_mode & 0o077: raise wrong(f"{file} has to be yours alone. Run: chmod 600 '{file}'")
        if about.st_size > LARGEST: raise wrong(f"{file} is too long.")
        return tomllib.loads(Path(file).read_text())
    except FileNotFoundError: raise wrong(f"there is no file {file}.") from None
    except tomllib.TOMLDecodeError as e: raise wrong(f"{file} isn't valid TOML: {e}.") from None
    except (OSError, UnicodeDecodeError): raise wrong(f"{file} can't be read.") from None


def checked(tables):
    """Every table as it should be: nothing unknown, nothing missing, and the right kind of value."""
    if tables.pop("version", None) != 1: raise wrong('the first line has to be "version = 1".')
    if unknown := tables.keys() - KNOWN.keys(): raise wrong(f"there is no table [{min(unknown)}].")
    return {name: checked_table(name, tables.get(name, {})) for name in KNOWN}


def checked_table(name, table):
    needed, _, optional = (keys.split() for keys in KNOWN[name].partition("/"))
    if not isinstance(table, dict): raise wrong(f"[{name}] has to be a table.")
    if unknown := table.keys() - {*needed, *optional}: raise wrong(f'there is no "{min(unknown)}" in [{name}].')
    for key in needed:
        if key not in table: raise wrong(f'"{key}" is missing in [{name}].')
    for key, value in table.items():
        kind, called = {"port": (int, "number"), "tools": (bool, "boolean")}.get(key, (str, "text"))
        if type(value) is not kind: raise wrong(f'"{key}" in [{name}] has to be a {called}.')
    if name == "service":
        if "adapter" in table and table["adapter"] not in SERVICE_ADAPTERS:
            raise wrong('"adapter" in [service] has to be "edgeinstant" or "build".')
    elif name == "chat":
        if table.get("adapter", "openai") not in ("openai", "dory"):
            raise wrong('"adapter" in [chat] has to be "openai" or "dory".')
    elif table.get("adapter") != ADAPTERS.get(name): raise wrong(f'"adapter" in [{name}] has to be "{ADAPTERS[name]}": it is the only one yet.')
    return table


def path(text, what):
    if not PATH.fullmatch(text): raise wrong(f"{what} has to be a whole path that begins with /, without quotes, colons and other special characters.")
    return Path(os.path.normpath(text))


def port(number, what):
    if number not in PORTS: raise wrong(f"{what} has to be from {PORTS[0]} to {PORTS[-1]}.")
    return number


def place_of(chat, backend):
    """Where the chat server answers: on this computer, and nowhere else."""
    if backend == "dory":
        key, pattern, example = "url", ADDRESS, "http://127.0.0.1:8080"
        if {"tools", "base_url"} & chat.keys():
            raise wrong('Dory uses "socket" or "url" in [chat] and supports tools.')
    else:
        key, pattern, example = "base_url", NATIVE_ADDRESS, "http://127.0.0.1:8080/v1"
        if "url" in chat:
            raise wrong('Use "base_url" for native chat in [chat].')
    if ("socket" in chat) == (key in chat): raise wrong(f'[chat] needs either "socket" or "{key}".')
    if key in chat:
        if not (found := pattern.fullmatch(chat[key])): raise wrong(f'"{key}" in [chat] has to be on this computer, such as "{example}".')
        return {"port": port(int(found[1]), f'the port of "{key}" in [chat]')}
    socket, runtime = path(chat["socket"], '"socket" in [chat]'), Path(os.environ["XDG_RUNTIME_DIR"])
    # The service sees no other folder in which a server could make a new socket later.
    if runtime not in socket.parent.parents: raise wrong(f'"socket" in [chat] has to be in a folder of its own in {runtime}.')
    return {"socket": str(socket)}


def own_profile(prompts):
    if "file" not in prompts:
        if prompts.get("profile", "standard") != "standard": raise wrong('"profile" in [prompts] can only be "standard". For your own, use "file".')
        return None
    if "profile" in prompts: raise wrong('[prompts] has either "profile" or "file".')
    return path(prompts["file"], '"file" in [prompts]')
