"""What a conversation with Dory needs: a program that listens and one that speaks, each in its own sandbox, and Dory's server."""
import asyncio, json
from typing import NamedTuple

import aiohttp

import helpers
from dory_memory import Memory
from prompt_folder import Prompts
from remembered import Remembered

MAIN, ASIDE = 0, 1  # Dory's two places: one for the conversation, one to say something short while it is busy.


def chosen_folder(state):
    """The folder with the profiles, if setup.sh was given one."""
    try: return (state / "prompts").read_text().strip() or None if state else None
    except (OSError, ValueError): return None


class Server(NamedTuple):
    """Where Dory's server answers: on a socket, or on a port of this computer."""
    socket: str | None = None
    port: int | None = None

    @property
    def base(self): return f"http://127.0.0.1:{self.port}" if self.port else "http://dory"

    def connector(self):
        """A new connection each time: the server closes one that was idle for 5 s, and a request sent just then would be lost."""
        return aiohttp.TCPConnector(force_close=True) if self.port else aiohttp.UnixConnector(path=str(self.socket), force_close=True)


class Helpers(helpers.SpeechHelpers):

    def __init__(self, note, state=None, server=None):
        super().__init__(note, state)
        self.server, self.http = server, None
        self.prompts, self.watching = Prompts(chosen_folder(state), self.tokens, note), None
        self.devices = Remembered(state, note)

    async def load(self): await asyncio.gather(super().load(), self.load_dory())

    # Dory
    async def load_dory(self):
        """Dory's server is there already. Whoever starts one of its own does that first."""
        self.connect()
        while not await self.answers(): await asyncio.sleep(.1)
        await self.begin_with_profile()

    def connect(self): self.http = aiohttp.ClientSession(self.server.base, connector=self.server.connector(), trust_env=False)

    async def answers(self):
        """Has Dory's server loaded its model?"""
        try:
            async with self.http.get("/health", allow_redirects=False, timeout=aiohttp.ClientTimeout(total=5)) as r: return r.status == 200
        except (aiohttp.ClientError, asyncio.TimeoutError): return False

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
        async with self.http.post(f"/{what}", json=about, allow_redirects=False) as r:
            if r.status != 200: raise RuntimeError(f"Dory answered with {r.status}")
            return await r.json()

    async def write(self, messages, place=MAIN, longest=300, **more):
        """Dory's next message as it is written: ("text", words) and at last ("done", times)."""
        ask = {"messages": messages, "stream": True, "temperature": .2, "max_tokens": longest, "cache_prompt": True, "id_slot": place, **more}
        times = {}
        async with self.http.post("/v1/chat/completions", json=ask, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=60)) as r:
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
