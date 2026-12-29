"""The programs that voice needs, each in a sandbox without a network. They stay loaded between conversations."""
import asyncio, json, os, struct, time
from pathlib import Path

from ears import FLUSH, KINDS, NAMES
from gaps import Making

HERE = Path(__file__).resolve().parent
SANDBOX, JAIL = HERE / "sandbox.sh", HERE / "jail.sh"
MODELS = Path(os.environ.get("VOICE_MODELS", "/nonexistent"))  # See `sandbox.sh`.
RATE = 24_000


def chosen_ears(state):
    """What `ears` in the state folder names; Parakeet if it isn't there or names nothing that is known."""
    try: name = (state / "ears").read_text().strip().lower() if state else ""
    except (OSError, ValueError): name = ""
    return name if name in KINDS else "parakeet"


class Helpers:
    """Parakeet or Nemotron, which every such mode listens with. A mode's own helpers add their programs and what reads from them."""

    NEEDS = ("ears",)
    MISSING = "Something that voice needs isn't installed."

    def __init__(self, note, state=None):
        """`state`: the folder where the program keeps its settings."""
        self.note, self.programs, self.reading = note, [], []
        self.conversation, self.listener = 0, None
        self.flushed = None
        self.sent = self.heard = 0  # Samples of this conversation: given to Parakeet, and listened to by it.
        self.kind, self.names = chosen_ears(state), []

    def choose(self, mode):
        """The mode that they are for from now on. Two modes can use the same ones."""

    async def start(self):
        if not all((MODELS / part).exists() for part in (*self.NEEDS, KINDS[self.kind].FILE)): raise LookupError(self.MISSING)
        await asyncio.wait_for(self.load(), 120)

    async def load(self):
        self.ears = await self.run(SANDBOX, HERE / "ears.py", KINDS[self.kind].FILE, self.kind)
        ready = asyncio.get_running_loop().create_future()
        self.read(self.read_ears(ready))
        await ready
        self.note("ears_ready", kind=self.kind)

    async def run(self, *command, keep_output=True):
        """Starts a program that stops with the others."""
        # What the helpers print about themselves might quote what they heard, so it is not kept.
        output = asyncio.subprocess.PIPE if keep_output else asyncio.subprocess.DEVNULL
        program = await asyncio.create_subprocess_exec(*map(str, command), stdin=asyncio.subprocess.PIPE, stdout=output,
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

    def on_line(self, n, until, words=None, end=False, took=0, since=None, scores=(), flushed=False):
        self.heard = until
        if since is not None: self.since = since
        if words is not None and self.listener: self.listener(words, end, scores)
        if flushed and self.flushed and not self.flushed.done(): self.flushed.set_result(None)

    @property
    def behind(self):
        """Seconds of sound that Parakeet hasn't listened to yet."""
        return (self.sent - self.heard) / RATE

    @property
    def span(self):
        """Seconds of sound since the last silence before the words that Parakeet wrote last."""
        return (self.sent - self.since) / RATE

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
        if self.flushed and not self.flushed.done(): self.flushed.cancel()
        self.sent = self.heard = self.since = 0
        self.ears.stdin.write(struct.pack("<I", 0))

    def hear(self, sound):
        self.sent += len(sound) // 2
        self.ears.stdin.write(struct.pack("<I", len(sound)) + sound)

    async def flush(self):
        self.flushed = asyncio.get_running_loop().create_future()
        self.ears.stdin.write(struct.pack("<I", FLUSH))
        try:
            await asyncio.wait_for(self.flushed, 5)
        finally:
            self.flushed = None

    def favour(self, names):
        """Names that the user is likely to say. They count until others are given, also in later conversations."""
        names = list(dict.fromkeys(names))
        if not KINDS[self.kind].FAVOURS or set(names) <= set(self.names): return
        self.names, piece = names, json.dumps(names).encode()
        self.ears.stdin.write(struct.pack("<I", NAMES | len(piece)) + piece)
        self.note("names_favoured", names=len(names))

    def clear_names(self):
        if self.names:
            self.names = []
            self.ears.stdin.write(struct.pack("<I", NAMES | 2) + b"[]")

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


class Sound:
    """One sentence as it is made: pieces of 16-bit sound."""

    def __init__(self, stop):
        self.stop, self.pieces, self.samples, self.making = stop, asyncio.Queue(), 0, Making()

    @property
    def needed(self): return self.making.needed

    def add(self, piece):
        self.samples += len(piece) // 2
        self.making.piece(len(piece) // 2, time.monotonic())
        self.pieces.put_nowait(piece)

    async def __aiter__(self):
        while piece := await self.pieces.get(): yield piece
        if piece is None: raise RuntimeError("the speech model ended")


class SpeechHelpers(Helpers):
    NEEDS = ("ears", "speech", "speech-model")
    voice = "alba"

    def __init__(self, note, state=None):
        super().__init__(note, state)
        self.sounds, self.count = {}, 0

    async def load(self):
        await asyncio.gather(super().load(), self.load_speech())

    # Speech
    async def load_speech(self):
        self.speech = await self.run(SANDBOX, HERE / "speech.py", "speech-model", self.voice)
        if await self.speech.stdout.readexactly(8) != bytes(8): raise RuntimeError("the speech model didn't start")
        self.read(self.read_speech())

    async def read_speech(self):
        try:
            while True:
                number, size = struct.unpack("<II", await self.speech.stdout.readexactly(8))
                piece = await self.speech.stdout.readexactly(size)
                sound = self.sounds.get(number) if size else self.sounds.pop(number, None)
                if sound: sound.add(piece)
        finally:
            for sound in self.sounds.values(): sound.pieces.put_nowait(None)

    def tell_speech(self, **line): self.speech.stdin.write((json.dumps(line) + "\n").encode())

    def speak(self, text):
        self.count += 1
        number = self.count
        def stop():
            if self.sounds.pop(number, None): self.tell_speech(stop=number)
        self.sounds[number] = Sound(stop)
        self.tell_speech(id=number, text=text)
        return self.sounds[number]

    async def gone(self):
        """Which programs have ended, each with its exit code. What a program has to say ends a moment before the program does."""
        for _ in range(20):
            programs = {name: getattr(self, name, None) for name in ("ears", "speech")}
            if ended := {name: p.returncode for name, p in programs.items() if p and p.returncode is not None}: return ended
            await asyncio.sleep(.1)
        return {}
