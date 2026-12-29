"""Python and the packages of each program, exactly those in `locks/`. Nothing is looked up or chosen here, and nothing is shared with other programs."""
import contextlib, hashlib, json, os, shutil, subprocess, tempfile
from pathlib import Path

from .deleting import check_no_link
from .trouble import COMPUTER, INSTALL, Trouble

LOCKS = Path(__file__).resolve().parent.parent / "locks"
PYPI, TORCH = "https://pypi.org/simple", "https://download.pytorch.org/whl/cpu"   # The second has the builds for the processor only.
FROM = {"front": PYPI, "ears": PYPI, "ears-cpu": TORCH, "speech": PYPI, "speech-cpu": TORCH}
PARTS = {"front": ("front",), "ears": ("ears-cpu", "ears"), "speech": ("speech-cpu", "speech")}
SOURCE_ONLY = "antlr4-python3-runtime"   # Its makers offer no wheel. It is plain Python, and built with the locked setuptools.
SIZES = json.loads((LOCKS / "sizes.json").read_text())   # {"front": {"download": bytes, "installed": bytes}, ..., "python": {...}}
PYTHON = SIZES["python"]["version"]
DONE = "voice-kit-done"
SPARE = 1 << 30


class Packages:
    def __init__(self, place):
        folder, self.delete = place.folder, place.delete
        self.folder, self.python = folder / "parts", folder / "python" / PYTHON
        self.own_cache = folder / "cache"

    def part(self, name):
        locks = b"".join((LOCKS / f"{one}.txt").read_bytes() for one in (*PARTS[name], "build"))
        return self.folder / f"{name}-{hashlib.sha256(locks + PYTHON.encode()).hexdigest()[:12]}"

    def missing(self): return [name for name in PARTS if not (self.part(name) / DONE).exists()]

    def sizes(self):
        """What is still to be downloaded, and how much it takes in the end."""
        wanted = [SIZES[name] for name in (*self.missing(), *(() if self.python.exists() else ("python",)))]
        return sum(one["download"] for one in wanted), sum(one["installed"] for one in wanted)

    def check_room(self):
        there = next(folder for folder in self.folder.parents if folder.exists())
        needed, free = 2 * self.sizes()[1] + SPARE, shutil.disk_usage(there).free   # A package is there twice until the cache is dropped.
        if free < needed: raise Trouble(f"There is too little room in {there}: {gigabytes(needed)} is needed, and {gigabytes(free)} is free.", COMPUTER)

    def make(self):
        """What is missing. One after the other: each is mostly downloads, and the largest takes a lot of memory."""
        check_no_link(self.own_cache)
        self.own_cache.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.mkdtemp(dir=self.own_cache)   # uv leaves lock files there that anybody could write to.
        try:
            for name in self.missing(): self.make_part(name)
        finally:
            with contextlib.suppress(OSError): self.delete(self.own_cache)

    def make_part(self, name):
        part = self.part(name)
        self.delete(part)   # One that was cut off.
        self.uv("venv", "--quiet", "--managed-python", "--python", PYTHON, part)
        for lock in PARTS[name]:
            self.uv("pip", "install", "--quiet", "--no-deps", "--require-hashes", "--only-binary", ":all:", "--no-binary", SOURCE_ONLY,
                    "--build-constraints", LOCKS / "build.txt", "--compile-bytecode", "--default-index", FROM[lock],
                    "--python", part / "bin/python", "-r", LOCKS / f"{lock}.txt")
        (part / DONE).touch()

    def uv(self, *command):
        """Without the user's own settings for uv, which may name other places to download from."""
        kept = {key: value for key, value in os.environ.items() if not key.startswith(("UV_", "PIP_", "VIRTUAL_ENV", "PYTHON"))}
        its = {"UV_NO_CONFIG": "1", "UV_PYTHON_INSTALL_DIR": str(self.python), "UV_CACHE_DIR": os.environ.get("UV_CACHE_DIR") or str(self.own_cache),
               "TMPDIR": self.temporary}
        if subprocess.run(["uv", *map(str, command)], env=kept | its, stdin=subprocess.DEVNULL).returncode:
            raise Trouble("The packages couldn't be installed. The reason is above.", INSTALL)

    def drop_unused(self, versions):
        """Parts that none of these versions has, and what only those needed."""
        used = {Path(os.path.realpath(version / name)) for version in versions for name in PARTS}
        pythons = {python for part in used for python in Path(os.path.realpath(part / "bin/python")).parents}
        for one in (*self.folder.iterdir(), *self.python.parent.iterdir()):
            if Path(os.path.realpath(one)) not in used | pythons: self.delete(one)


def gigabytes(size): return f"{size / 1e9:.1f} GB"
