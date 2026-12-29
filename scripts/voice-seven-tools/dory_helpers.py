"""Parakeet, Dory and the speech model, each in its own sandbox."""
import asyncio, json, os, shutil, struct, tempfile, time
from pathlib import Path

import aiohttp

import helpers
from dory_memory import Memory
from gaps import Making
from prompt_folder import Prompts
from prompts import PLAIN, STANDARD
from remembered import Remembered

SETTINGS = ("--ctx-size", "16384", "--parallel", "2", "--kv-unified", "--reasoning", "off", "--checkpoint-min-step", "0",
            "--no-cache-idle-slots", "--cache-ram", "0",  # Else it puts one place's memory away, and takes .1 s for it, whenever the other one is used.
            "--cache-type-k", "f16", "--cache-type-v", "f16", "--override-kv", "dory2.num_loops=int:2,dory2.recurrent_kv_cache_mode=str:last_loop")
MAIN, ASIDE = 0, 1  # Dory's two places: one for the conversation, one to say something short while it is busy.


def chosen_folder(state):
    """The folder with the profiles, if setup.sh was given one."""
    try: return (state / "prompts").read_text().strip() or None if state else None
    except (OSError, ValueError): return None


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


class Helpers(helpers.Helpers):
    NEEDS = ("ears", "speech", "speech-model", "dory/dory.gguf")
    MISSING = "Dory, the speech model or what voice listens with isn't installed. Run setup.sh first."

    def __init__(self, note, state=None):
        super().__init__(note, state)
        self.sounds, self.count, self.http, self.folder = {}, 0, None, None
        self.prompts, self.watching = Prompts(chosen_folder(state), self.tokens, note), None
        self.devices = Remembered(state, note)

    def choose(self, mode): self.prompts.begin_with(PLAIN if mode == "plain" else STANDARD)

    async def load(self): await asyncio.gather(super().load(), self.load_speech(), self.load_dory())

    # Speech
    async def load_speech(self):
        self.speech = await self.run("speech")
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

    # Dory
    async def load_dory(self):
        self.folder = Path(tempfile.mkdtemp(prefix="dory-", dir=os.environ.get("XDG_RUNTIME_DIR")))
        # A new connection each time: Dory closes one that was idle for 5 s, and a request sent just then would be lost.
        self.http = aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(self.folder / "dory.sock"), force_close=True))
        server = await self.run("dory", str(self.folder), *SETTINGS, keep_output=False)
        while server.returncode is None:
            try:
                async with self.http.get("http://dory/health") as r:
                    if r.status == 200: return await self.begin_with_profile()
            except aiohttp.ClientError: pass
            await asyncio.sleep(.1)
        raise RuntimeError("Dory didn't start")

    async def begin_with_profile(self):
        profile = await self.profile()
        await self.read_rules(profile)
        self.watching = asyncio.create_task(self.keep_ready(profile))

    async def keep_ready(self, profile):
        await self.read_devices(profile)
        await self.prompts.watch(lambda: self.listener is None, self.read_profile)

    async def read_profile(self, profile):
        await self.read_rules(profile)
        await self.read_devices(profile)

    async def profile(self):
        """What Dory is told in a conversation that begins now."""
        return await self.prompts.current()

    async def read_rules(self, profile):
        """Dory keeps what it has read, so the next conversation begins with only the user's devices and the examples to read."""
        await self.read_in_both([{"role": "system", "content": profile.rules}])

    async def read_devices(self, profile):
        """If they are the same as last time, the next conversation begins with nothing left to read."""
        if not self.devices.text: return
        memory = Memory()
        memory.begin(profile, self.devices.text)
        try: await self.read_in_both(memory.to_warm_up())
        except Exception as e: self.note("devices_not_read", kind=type(e).__name__)

    async def read_in_both(self, messages):
        for place in (MAIN, ASIDE):
            async for _ in self.write(messages, place, 1): pass

    async def remember(self, devices): await asyncio.to_thread(self.devices.keep, devices)

    async def tokens(self, profile):
        """How much of what Dory can hold is taken by a profile."""
        prompt = await self.ask("apply-template", messages=[{"role": "system", "content": profile.rules}, *profile.shown])
        return len((await self.ask("tokenize", content=prompt["prompt"], parse_special=True))["tokens"])

    async def ask(self, what, **about):
        async with self.http.post(f"http://dory/{what}", json=about, allow_redirects=False) as r:
            if r.status != 200: raise RuntimeError(f"Dory answered with {r.status}")
            return await r.json()

    async def write(self, messages, place=MAIN, longest=300, **more):
        """Dory's next message as it is written: ("text", words) and at last ("done", times)."""
        ask = {"messages": messages, "stream": True, "temperature": .2, "max_tokens": longest, "cache_prompt": True, "id_slot": place, **more}
        times = {}
        async with self.http.post("http://dory/v1/chat/completions", json=ask, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=60)) as r:
            if r.status != 200: raise RuntimeError(f"Dory answered with {r.status}")
            async for line in r.content:
                if not line.startswith(b"data: {"): continue
                m = json.loads(line[6:])
                times = m.get("timings", times)
                for choice in m["choices"]:
                    if text := choice["delta"].get("content"): yield "text", text
        yield "done", times

    async def stop(self):
        if self.watching: self.watching.cancel()
        if self.http: await self.http.close()
        await super().stop()
        if self.folder: shutil.rmtree(self.folder, ignore_errors=True)
