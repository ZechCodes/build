"""Parakeet, Dory and the speech model, each in its own sandbox."""
import asyncio, json, os, shutil, struct, tempfile
from pathlib import Path

import aiohttp

import helpers

SETTINGS = ("--ctx-size", "16384", "--parallel", "2", "--kv-unified", "--reasoning", "off", "--checkpoint-min-step", "0",
            "--cache-type-k", "f16", "--cache-type-v", "f16", "--override-kv", "dory2.num_loops=int:2,dory2.recurrent_kv_cache_mode=str:last_loop")
MAIN, ASIDE = 0, 1  # Dory's two places: one for the conversation, one to say something short while it is busy.


class Sound:
    """One sentence as it is made: pieces of 16-bit sound."""

    def __init__(self, stop):
        self.stop, self.pieces, self.samples = stop, asyncio.Queue(), 0

    def add(self, piece):
        self.samples += len(piece) // 2
        self.pieces.put_nowait(piece)

    async def __aiter__(self):
        while piece := await self.pieces.get(): yield piece
        if piece is None: raise RuntimeError("the speech model ended")


class Helpers(helpers.Helpers):
    NEEDS = ("ears", "ears.nemo", "speech", "speech-model", "dory/dory.gguf")
    MISSING = "Dory, Parakeet or the speech model isn't installed. Run setup.sh first."

    def __init__(self, note):
        super().__init__(note)
        self.sounds, self.count, self.http, self.folder = {}, 0, None, None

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
        self.http = aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(self.folder / "dory.sock")))
        server = await self.run("dory", str(self.folder), *SETTINGS, keep_output=False)
        while server.returncode is None:
            try:
                async with self.http.get("http://dory/health") as r:
                    if r.status == 200: return
            except aiohttp.ClientError: pass
            await asyncio.sleep(.1)
        raise RuntimeError("Dory didn't start")

    async def write(self, messages, tools, place=MAIN, longest=300):
        """Dory's next message as it is written: ("text", words), ("call", (number, name, arguments)) and at last ("done", times)."""
        ask = {"messages": messages, "tools": tools, "stream": True, "temperature": .2, "max_tokens": longest, "cache_prompt": True, "id_slot": place}
        times = {}
        async with self.http.post("http://dory/v1/chat/completions", json=ask, timeout=aiohttp.ClientTimeout(total=60)) as r:
            if r.status != 200: raise RuntimeError(f"Dory answered with {r.status}")
            async for line in r.content:
                if not line.startswith(b"data: {"): continue
                m = json.loads(line[6:])
                times = m.get("timings", times)
                for choice in m["choices"]:
                    delta = choice["delta"]
                    if delta.get("content"): yield "text", delta["content"]
                    for call in delta.get("tool_calls") or []:
                        yield "call", (call["index"], call["function"].get("name") or "", call["function"].get("arguments") or "")
        yield "done", times

    async def stop(self):
        if self.http: await self.http.close()
        await super().stop()
        if self.folder: shutil.rmtree(self.folder, ignore_errors=True)
