"""The voice service on its own: it holds one spoken conversation at a time with Build's bridge.

    serve.py SETTINGS --state FOLDER

SETTINGS is what the installer made of the user's file:

    {"service": "desk",                                                       the name that it gives when it is asked
     "at": {"socket": "/run/user/1000/build-voice-desk/service.sock"},        or {"port": 18741}, on this computer only
     "chat": {"socket": "/run/user/1000/dory/server.sock"},                   or {"port": 8080}
     "voice": "alba", "profile": null}                                        or the path of a profile

    GET  /readyz        200 when a conversation can begin, else 503
    GET  /v1/realtime   the conversation, over a WebSocket; 503 while there is another one
    GET  /state         for the installer: {"service": "desk", "ready": false, "talking": false, "waits_for": "chat", "own_profile": true}
    POST /rest          for the installer: no conversation begins for a while. 409 if there is one now

FOLDER gets `log.jsonl`, with times, tool names and outcomes. Sound and words are never kept.
"""
import argparse, asyncio, json, logging, os, signal, socket, sys, time
from pathlib import Path

from aiohttp import WSCloseCode, web

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))   # `python -I` leaves it out.
from dory_helpers import Server  # noqa: E402
from plain_mode import PlainMode  # noqa: E402
from kit_helpers import Helpers  # noqa: E402
from notes import CappedLog  # noqa: E402
from talk import LARGEST, hand_over, sender, until_one_leaves  # noqa: E402

AGAIN = 5.0     # Seconds before what couldn't start is tried again.
REST = 60.0     # Seconds that the installer has to stop the service.
FAILED = ("mode_failed", "chat_left", "error")


class OwnSocket:
    """A socket with a name of its own: never in the place of something that is there already, and at the end only what it made goes."""

    def __init__(self, path):
        self.path, self.socket = Path(path), socket.socket(socket.AF_UNIX)
        try: self.socket.bind(str(path))   # Refused if anything has the name.
        except OSError:
            self.socket.close()
            raise
        self.made = self.what_is_there()

    def what_is_there(self):
        about = self.path.lstat()
        return about.st_dev, about.st_ino

    def drop(self):
        try:
            if self.what_is_there() == self.made: self.path.unlink()
        except FileNotFoundError: pass


class Service:
    def __init__(self, open_helpers, note, port=None, name=None):
        self.open_helpers, self.note, self.port, self.name = open_helpers, note, port, name
        self.helpers, self.waits_for = None, "helpers"   # None when nothing is missing.
        self.chat_gone = asyncio.Event()
        self.talking, self.count, self.rests_until = None, 0, 0.0

    # What it needs
    async def keep_ready(self):
        """Starts the helpers, again if one dies, and waits for the chat server whenever it is gone."""
        while True:
            try: await self.one_life()
            except Exception as e: self.note("helpers_failed", kind=type(e).__name__, **(await self.helpers.gone() if self.helpers else {}))
            finally: await self.drop_helpers()
            await asyncio.sleep(AGAIN)

    async def one_life(self):
        self.waits_for, begun = "helpers", time.monotonic()
        self.helpers = self.open_helpers(self.note)
        await self.helpers.start()
        self.note("helpers_ready", seconds=time.monotonic() - begun)
        while True:
            self.waits_for = "chat"
            await self.while_alive(self.meet())
            self.waits_for = None
            self.chat_gone.clear()
            self.note("ready")
            await self.while_alive(self.helpers.lost())
            self.chat_gone.set()   # It ends the conversation.
            self.note("chat_lost")

    async def meet(self):
        while True:
            while not await self.helpers.answers(): await asyncio.sleep(1)
            try: return await self.helpers.meet()
            except Exception as e: self.note("chat_failed", kind=type(e).__name__)   # It may have gone again, or it isn't what is needed.
            await asyncio.sleep(AGAIN)

    async def while_alive(self, work):
        """Does the work, unless a helper ends."""
        work = asyncio.create_task(work)
        try:
            while not work.done():
                await asyncio.wait([work], timeout=.5)
                if not self.helpers.alive(): raise RuntimeError("a helper has ended")
            work.result()
        finally: work.cancel()

    async def drop_helpers(self):
        self.waits_for = "helpers"
        helpers, self.helpers = self.helpers, None
        if helpers: await helpers.stop()

    @property
    def ready(self): return self.waits_for is None and time.monotonic() >= self.rests_until and self.helpers.alive()

    # The bridge's side
    @web.middleware
    async def only_programs(self, request, handler):
        """A page in a browser always sends where it is from, or, if its address was turned towards this computer, the name of its own host."""
        if "Origin" in request.headers or request.headers.get("Sec-Fetch-Site", "none") != "none": raise web.HTTPForbidden()
        if self.port and request.host not in (f"127.0.0.1:{self.port}", f"localhost:{self.port}"): raise web.HTTPForbidden()
        return await handler(request)

    async def readyz(self, _): return web.Response(text="ready") if self.ready else web.Response(status=503, text="not ready")

    async def state(self, _):
        return web.json_response({"service": self.name, "ready": self.ready, "talking": self.talking is not None, "waits_for": self.waits_for,
                                  "own_profile": self.helpers is not None and self.helpers.has_own_profile})

    async def rest(self, _):
        if self.talking is not None: raise web.HTTPConflict()
        self.rests_until = time.monotonic() + REST
        return web.Response(text="resting")

    async def realtime(self, request):
        if not self.ready: return web.Response(status=503, text="not ready")
        if self.talking is not None: return web.Response(status=503, text="busy")
        self.talking = down = web.WebSocketResponse(max_msg_size=LARGEST, compress=False, timeout=2)
        self.count += 1
        number, begun, why = self.count, time.monotonic(), "error"
        def note(event, **facts): self.note(event, conversation=number, **facts)
        try:
            note("began")
            await down.prepare(request)
            why = await self.converse(note, down)
        finally:
            try: await asyncio.gather(down.close(code=WSCloseCode.INTERNAL_ERROR if why in FAILED else WSCloseCode.OK), return_exceptions=True)
            finally: self.talking = None
            note("ended", why=why, seconds=time.monotonic() - begun)
        return down

    async def converse(self, note, down):
        mode = PlainMode(sender(down), None, note, self.helpers)
        try: return await until_one_leaves({"app": hand_over(down, mode.from_app), "model": mode.run(), "chat": self.chat_gone.wait()}, note)
        finally: await mode.close()

    # Running
    def app(self):
        app = web.Application(middlewares=[self.only_programs], client_max_size=4096)
        app.add_routes([web.get("/readyz", self.readyz), web.get("/state", self.state), web.post("/rest", self.rest), web.get("/v1/realtime", self.realtime)])
        return app

    async def run(self, at, over):
        """Until `over` is set."""
        runner = web.AppRunner(self.app(), access_log=None, shutdown_timeout=3)
        await runner.setup()
        place = None if self.port else OwnSocket(at["socket"])
        await (web.SockSite(runner, place.socket) if place else web.TCPSite(runner, "127.0.0.1", at["port"])).start()
        keeping = asyncio.create_task(self.keep_ready())
        try: await over.wait()
        finally:
            if self.talking: await self.talking.close(code=WSCloseCode.GOING_AWAY)
            keeping.cancel()
            await asyncio.gather(keeping, return_exceptions=True)
            if place: place.drop()   # While it is open, nothing else can look the same.
            await runner.cleanup()


def quietly(note):
    """What goes wrong unnoticed is written down without its text, which may quote what was said."""
    logging.disable()
    def forgotten(_, about):
        note("forgotten", kind=type(about.get("exception")).__name__)
    asyncio.get_running_loop().set_exception_handler(forgotten)


async def main(o):
    settings = json.loads(o.settings.read_text())
    note = CappedLog(o.state / "log.jsonl")
    quietly(note)
    over = asyncio.Event()
    for s in (signal.SIGTERM, signal.SIGINT): asyncio.get_running_loop().add_signal_handler(s, over.set)
    open_helpers = lambda note: Helpers(note, Server(**settings["chat"]), settings["voice"], settings["profile"])
    try: await Service(open_helpers, note, settings["at"].get("port"), settings.get("service")).run(settings["at"], over)
    finally: note.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="Holds spoken conversations with Build's bridge.")
    p.add_argument("settings", type=Path)
    p.add_argument("--state", type=Path, required=True, help="where the log is kept")
    os.umask(0o077)
    asyncio.run(main(p.parse_args()))
