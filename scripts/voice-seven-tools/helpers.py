"""The programs a mode needs besides EdgeIn, each in a sandbox without a network. They stay loaded between conversations."""
import asyncio, json, os, struct
from pathlib import Path

from ears import KINDS, NAMES

HERE = Path(__file__).resolve().parent
MODELS = Path(os.environ.get("VOICE_MODELS") or Path.home() / ".local/share/build-voice-seven-tools")
RATE = 24_000
AT_ONCE = .5     # Longer pieces than this were held back for a while (`near.py`).
CAUGHT_UP = 1.0  # Seconds behind at which Parakeet keeps up again, and none of such a piece is left.


def chosen_ears(state):
    """What `ears` in the state folder names; Parakeet if it isn't there or names nothing that is known."""
    try: name = (state / "ears").read_text().strip().lower() if state else ""
    except (OSError, ValueError): name = ""
    return name if name in KINDS else "parakeet"


class Helpers:
    """Parakeet or Nemotron, which every such mode listens with. A mode's own helpers add their programs and what reads from them."""

    NEEDS = ("ears",)
    MISSING = "What voice listens with isn't installed. Run setup.sh first."

    def __init__(self, note, state=None):
        """`state`: the folder where the program keeps its settings."""
        self.note, self.programs, self.reading = note, [], []
        self.conversation, self.listener = 0, None
        self.sent = self.heard = 0  # Samples of this conversation: given to Parakeet, and listened to by it.
        self.came_late = 0.0        # Seconds of it that were held back and then given all at once.
        self.kind, self.names = chosen_ears(state), []

    def choose(self, mode):
        """The mode that they are for from now on. Two modes can use the same ones."""

    async def start(self):
        if not all((MODELS / part).exists() for part in (*self.NEEDS, KINDS[self.kind].FILE)): raise LookupError(self.MISSING)
        await asyncio.wait_for(self.load(), 120)

    async def load(self):
        self.ears = await self.run("ears", self.kind)
        ready = asyncio.get_running_loop().create_future()
        self.read(self.read_ears(ready))
        await ready
        self.note("ears_ready", kind=self.kind)

    async def run(self, *command, keep_output=True):
        # What the helpers print about themselves might quote what they heard, so it is not kept.
        output = asyncio.subprocess.PIPE if keep_output else asyncio.subprocess.DEVNULL
        program = await asyncio.create_subprocess_exec(str(HERE / "sandbox.sh"), *command, stdin=asyncio.subprocess.PIPE, stdout=output,
                                                       stderr=asyncio.subprocess.DEVNULL, limit=1 << 20, env={"PATH": "/usr/bin", "VOICE_MODELS": str(MODELS)})
        self.programs.append(program)
        return program

    def read(self, work): self.reading.append(asyncio.create_task(work))

    async def read_ears(self, ready):
        try:
            async for line in self.ears.stdout:
                m = json.loads(line)
                if m.get("ready"): ready.set_result(None)
                elif m["n"] == self.conversation: self.on_line(**m)
        finally:
            if not ready.done(): ready.set_exception(RuntimeError("Parakeet ended"))

    def on_line(self, n, until, words=None, end=False, took=0, since=None, scores=()):
        self.heard = until
        if since is not None: self.since = since
        if self.behind <= CAUGHT_UP: self.came_late = 0.0
        if words is not None and self.listener: self.listener(words, end, scores)

    @property
    def behind(self):
        """Seconds of sound that Parakeet hasn't listened to yet."""
        return (self.sent - self.heard) / RATE

    @property
    def span(self):
        """Seconds of sound since the last silence before the words that Parakeet wrote last."""
        return (self.sent - self.since) / RATE

    @property
    def waited(self):
        """How many of those there are because Parakeet is slow, not because they came late."""
        return max(0.0, self.behind - self.came_late)

    def alive(self):
        """A program that runs while nobody reads what it says is as good as gone."""
        return bool(self.programs) and all(p.returncode is None for p in self.programs) and not any(task.done() for task in self.reading)

    def listen(self, listener):
        """Begins a conversation: `listener(words, ended)` hears the words since the last end mark."""
        self.listener = listener
        self.start_again()

    def start_again(self):
        """Parakeet drops the sound that it hasn't listened to."""
        self.conversation += 1
        self.sent = self.heard = self.since = 0
        self.came_late = 0.0
        self.ears.stdin.write(struct.pack("<I", 0))

    def hear(self, sound):
        self.sent += len(sound) // 2
        if (seconds := len(sound) / 2 / RATE) > AT_ONCE: self.came_late += seconds
        self.ears.stdin.write(struct.pack("<I", len(sound)) + sound)

    def favour(self, names):
        """Names that the user is likely to say. They count until others are given, also in later conversations."""
        names = list(dict.fromkeys(names))
        if not KINDS[self.kind].FAVOURS or set(names) <= set(self.names): return
        self.names, piece = names, json.dumps(names).encode()
        self.ears.stdin.write(struct.pack("<I", NAMES | len(piece)) + piece)
        self.note("names_favoured", names=len(names))

    def leave(self):
        self.listener = None

    async def stop(self):
        running = [p for p in self.programs if p.returncode is None]
        for p in running: p.stdin.close()
        for p in running:
            try: await asyncio.wait_for(p.wait(), 2)
            except asyncio.TimeoutError:
                p.kill()
                await p.wait()
        for task in self.reading: task.cancel()
        await asyncio.gather(*self.reading, return_exceptions=True)
