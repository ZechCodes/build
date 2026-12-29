"""One version of the service: our program and links to what it needs. It isn't changed once it is made."""
import json, shutil
from pathlib import Path

from . import unit
from .packages import PARTS

SOURCE = Path(__file__).resolve().parent.parent
FOR_TESTS = ("test_", "stand_ins")


def program():
    """The files that are installed, relative to `service/`."""
    service = SOURCE / "service"
    files = [*service.glob("*.py"), *service.glob("*.sh"), service / "profiles/plain.json"]
    return sorted(file.relative_to(service) for file in files if not file.name.startswith(FOR_TESTS))


def make(place, packages, wanted):
    version = place.next_version()
    for file in program():
        to = version / "service" / file
        to.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(SOURCE / "service" / file, to)
    for name in PARTS: (version / name).symlink_to(packages.part(name))
    # The names under which the program looks for them.
    (version / "nemotron.nemo").symlink_to(wanted.speech.resolve())
    (version / "speech-model").symlink_to(wanted.voice_folder.resolve())
    (version / "settings.json").write_text(json.dumps(
        {"service": place.id, "at": at(place, wanted), "chat": wanted.chat, "voice": wanted.voice,
         "profile": wanted.profile and str(wanted.profile), "adapter": wanted.default_service_adapter,
         "chat_adapter": wanted.chat_adapter, "model": wanted.model, "chat_tools": wanted.chat_tools}))
    (version / "about.json").write_text(json.dumps({"kit": (SOURCE / "VERSION").read_text().strip(), "name": wanted.name}))
    # The last: a version without it was cut off.
    (version / "unit").write_text(unit.text(place, version, wanted))
    return version


def at(place, wanted): return {"port": wanted.port} if wanted.port else {"socket": str(place.socket)}


def about(version): return json.loads((version / "about.json").read_text())


def settings(version): return json.loads((version / "settings.json").read_text())


def where(version): return settings(version)["at"]


def adapter(version): return settings(version).get("adapter", "edgeinstant")
