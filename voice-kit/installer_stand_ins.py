"""Stand-ins for the tests of the installer: a chat server, the service, and the programs `uv`, `systemctl` and `bwrap`."""
import contextlib, io, json, os, shutil, signal, sys, tarfile, tempfile, threading, unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import TCPServer, ThreadingMixIn, UnixStreamServer
from unittest import mock

KIT = Path(__file__).resolve().parent
sys.path[:0] = [str(KIT), str(KIT / "service")]
from installer import commands, place, running, versions  # noqa: E402

CALL, ANSWER = 'search(kind="task", status="in review")', "One task is in review: Paint the fence."
SETTINGS = """version = 1
[stt]
adapter = "nemotron"
file = "{models}/ears.nemo"
[chat]
adapter = "dory"
socket = "{runtime}/dory/server.sock"
model = "dory"
[tts]
adapter = "pocket"
folder = "{models}/english"
voice = "alba"
"""
# Each writes down what it was asked, and does as much of it as the installer relies on.
PROGRAMS = {
    "uv": """echo "$*" >> "$BASE/uv.log"; env > "$BASE/uv.env"
: > "$TMPDIR/uv-setuptools.lock"; chmod 666 "$TMPDIR/uv-setuptools.lock"   # As the real one: it stays.
[[ -e $BASE/uv.stops ]] && { kill -TERM $PPID; sleep .2; }
[[ -e $BASE/uv.fails ]] && exit 1
mkdir -p "$UV_CACHE_DIR/wheels"
if [[ $1 == venv ]]; then
  python=$UV_PYTHON_INSTALL_DIR/cpython/bin/python; mkdir -p "$(dirname "$python")"; touch "$python"
  mkdir -p "${@: -1}/bin"; ln -s "$python" "${@: -1}/bin/python"
fi""",
    # A unit runs while $BASE/active/NAME exists. $BASE/known/NAME is one that systemd knows without a file.
    "systemctl": """echo "$*" >> "$BASE/systemctl.log"; shift 2
units=$XDG_CONFIG_HOME/systemd/user; wants=$units/default.target.wants
[[ -e $BASE/systemctl.fails && $1 == "$(< "$BASE/systemctl.fails")" ]] && { echo "not today" >&2; exit 1; }
case $1 in
  enable) mkdir -p "$wants"; ln -sf "$XDG_CONFIG_HOME/systemd/user/$2" "$wants/$2";;
  disable) rm -f "$wants/$2";;
  restart) mkdir -p "$BASE/active"; touch "$BASE/active/$2";;
  stop) rm -f "$BASE/active/$2";;
  show) case $4 in
    ActiveState) [[ -e $BASE/active/$5 ]] && echo active || echo inactive;;
    LoadState) [[ -e $units/$5 || -e $BASE/active/$5 || -e $BASE/known/$5 ]] && echo loaded || echo not-found;;
  esac;;
esac""",
    "bwrap": '[[ -e $BASE/bwrap.fails ]] && exit 1; exit 0'}


class OnSocket(ThreadingMixIn, UnixStreamServer):
    daemon_threads = True


class OnPort(ThreadingMixIn, TCPServer):
    daemon_threads = allow_reuse_address = True


class Server:
    """Answers with what `answer(path, body)` gives: a status and something to say."""

    def __init__(self, socket):
        socket.parent.mkdir(mode=0o700)
        self.listen({"socket": str(socket)})

    def listen(self, at):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                length = int(self.headers.get("Content-Length", 0))
                status, said = outer.answer(self.path, json.loads(self.rfile.read(length)) if length else None)
                said = json.dumps(said).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(said)))
                self.end_headers()
                self.wfile.write(said)

            do_POST = do_GET
            def log_message(self, *_): pass

        self.server = OnSocket(at["socket"], Handler) if "socket" in at else OnPort(("127.0.0.1", at["port"]), Handler)
        threading.Thread(target=self.server.serve_forever, args=(.01,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ChatServer(Server):
    def __init__(self, socket):
        self.asked, self.says = [], [CALL, ANSWER]
        self.answers = {"/health": (200, {"status": "ok"}), "/v1/models": (200, {"data": [{"id": "dory"}]}),
                        "/props": (200, {"total_slots": 2, "default_generation_settings": {"n_ctx": 16384}})}
        super().__init__(socket)

    def answer(self, path, body):
        if path in self.answers: return self.answers[path]
        self.asked.append(body)
        return 200, {"choices": [{"message": {"content": self.says[(len(self.asked) - 1) % 2]}}]}


class Installed(Server):
    """The service, which listens while systemd runs its unit. A version called "broken" never gets ready."""
    all = []

    def __init__(self, socket, unit):
        self.name, self.unit, self.folder = unit.stem.removeprefix("build-voice-"), unit, socket.parent
        self.talking, self.asked, self.at, self.kit, self.fails = False, [], None, None, {}
        self.all.append(self)

    def version(self): return Path(self.unit.read_text().split("VOICE_MODELS=")[1].split('"')[0])

    def follow(self, restarted):
        """After each command to systemd."""
        if restarted: self.close()
        up = (Path(os.environ["BASE"]) / "active" / self.unit.name).exists()
        wanted = (self.at or versions.where(self.version())) if up else None   # A changed unit counts from the next start.
        if wanted == self.at: return
        self.close()
        if wanted: self.open(wanted)

    def open(self, at):
        self.folder.mkdir(mode=0o700)   # systemd makes it for every service.
        self.at, self.kit = at, versions.about(self.version())["kit"]
        self.listen(at)

    def close(self):
        """systemd takes its folder away, with all that is in it."""
        if not self.at: return
        super().close()
        shutil.rmtree(self.folder)
        self.at = None

    def answer(self, path, _):
        self.asked.append(path)
        if path in self.fails: return self.fails[path], ""
        if path == "/rest": return (409, "") if self.talking else (200, "")
        broken = "broken" in self.kit
        if path == "/readyz" and versions.adapter(self.version()) == "build":
            if broken or self.talking: return 503, {"state": "busy" if self.talking else "starting"}
            return 200, {"versions": [1], "features": ["tools", "context", "announcements"]}
        return 200, {"service": self.name, "ready": not (broken or self.talking), "talking": self.talking, "waits_for": "helpers" if broken else None, "own_profile": False}


def followed(systemctl):
    def run(*command, **more):
        said = systemctl(*command, **more)
        for one in Installed.all: one.follow(command == ("restart", one.unit.name))
        return said
    return run


class OneComputer(unittest.TestCase):
    """A made-up user with their files, a bridge and a chat server. Nothing outside a temporary folder is touched."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="kit-")
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.config, self.bridge, self.runtime = self.base / "config", self.base / "bridge", self.base / "run"
        self.settings, self.unit = self.config / "build-voice/desk.toml", self.config / "systemd/user/build-voice-desk.service"
        self.entry, self.folder = self.bridge / "voice.d/desk.json", self.base / "data/build-voice/desk"
        for one in (self.settings.parent, self.unit.parent, self.bridge, self.runtime, self.base / "tmp", self.base / "bin", self.base / "models/english"): one.mkdir(parents=True, mode=0o700)
        self.make_files()
        self.kit("1.0")
        self.patch(mock.patch.dict(os.environ, BASE=str(self.base), XDG_CONFIG_HOME=str(self.config), XDG_DATA_HOME=str(self.base / "data"),
                                   XDG_RUNTIME_DIR=str(self.runtime), TMPDIR=str(self.base / "tmp"), PATH=f"{self.base}/bin:{os.environ['PATH']}"))
        os.environ.pop("UV_CACHE_DIR", None)
        self.patch(mock.patch.object(running, "LONGEST", .6), mock.patch.dict(place.BRIDGES, production=self.bridge, dev=self.base / "dev"), mock.patch.object(commands.checks, "MEMORY", 0))
        for one in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP): self.addCleanup(signal.signal, one, signal.getsignal(one))
        self.addCleanup(os.umask, os.umask(0o022))
        self.chat = ChatServer(self.runtime / "dory/server.sock")
        self.service = Installed(self.runtime / "build-voice-desk/service.sock", self.unit)
        for one in (self.chat, self.service): self.addCleanup(one.close)
        self.addCleanup(Installed.all.clear)
        self.patch(mock.patch.object(running, "systemctl", followed(running.systemctl)))

    def patch(self, *patches):
        for one in patches:
            one.start()
            self.addCleanup(one.stop)

    def make_files(self):
        for name, does in PROGRAMS.items():
            (self.base / "bin" / name).write_text(f"#!/usr/bin/bash\n{does}\n")
            (self.base / "bin" / name).chmod(0o755)
        models = self.base / "models"
        with tarfile.open(models / "ears.nemo", "w") as archive:
            for name in ("model_config.yaml", "model_weights.ckpt"): archive.addfile(tarfile.TarInfo(f"./{name}"))
        for name in ("model", "alba"): (models / f"english/{name}.safetensors").write_text("weights")
        (models / "english/tokenizer.json").write_text("{}")
        self.set(SETTINGS.format(models=models, runtime=self.runtime))

    def set(self, text):
        self.settings.write_text(text)
        self.settings.chmod(0o600)

    def kit(self, version):
        """The kit as if it were of this version."""
        source = self.base / f"kit-{version}"
        source.mkdir()
        (source / "service").symlink_to(KIT / "service")
        (source / "VERSION").write_text(version)
        self.patch(mock.patch.object(versions, "SOURCE", source))

    def run_kit(self, *words):
        """How it ended, and what it said."""
        said = io.StringIO()
        with mock.patch.object(sys, "argv", ["voice-kit", *words]), contextlib.redirect_stdout(said):
            try: code = commands.main()
            except SystemExit as e: code = e.code
        return code, said.getvalue()

    def works(self, *words):
        code, said = self.run_kit(*words)
        self.assertEqual(code, 0, said)
        return said

    def fails(self, why, *words):
        code, said = self.run_kit(*words)
        self.assertNotIn(code, (0, None), said)
        self.assertIn(why, said)
        return said

    def files(self, *folders):
        """All that is there, with what it holds. What the stand-ins wrote down for themselves is left out."""
        found = {}
        for folder in folders or (self.config, self.bridge, self.base / "data"):
            for one in folder.rglob("*"):
                found[str(one)] = os.readlink(one) if one.is_symlink() else one.read_bytes() if one.is_file() else None
        return found

    def running_version(self): return versions.about(self.folder / "current")["kit"]
