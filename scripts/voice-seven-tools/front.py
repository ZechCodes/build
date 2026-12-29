"""A small program between Build's bridge and EdgeIn's server, with a page to choose who acts on what is said.

    front.py --upstream EDGE_SOCKET --state FOLDER [--port 18611] [--page-port 18612]

It speaks EdgeIn's protocol on both sides, so neither the bridge nor the app knows it is there. Each conversation gets one
mode object, chosen when it starts:

    class Mode:
        def __init__(self, to_app, to_model, note): ...  # two async senders taking a dict; note(event, **facts) for the log
        async def from_app(self, message): ...           # a message from the bridge
        async def from_model(self, message): ...         # a message from EdgeIn's server
        async def close(self): ...                       # either side has gone

The mode sends everything itself. Each side's messages are handed over one at a time and in order. A mode that raises ends the
conversation. The log holds times, tool names and outcomes; never sound, words, names or arguments. Words go to `note.words(event, **facts)`,
which keeps them in a file of their own (`transcript.py`).

A mode that works alone talks to the bridge itself, without EdgeIn. In place of `from_model` it has `run()`, which lasts as long as the
conversation, and only one conversation is held at a time.
"""
import argparse, asyncio, importlib, json, logging, os, re, signal, sys, time
from collections import defaultdict
from contextlib import suppress
from pathlib import Path
from typing import NamedTuple

import aiohttp
from aiohttp import web

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))   # `python -I` leaves it out.
from transcript import Notes, Transcript  # noqa: E402


class Kind(NamedTuple):
    title: str
    about: str
    module: str | None = None
    mode: str | None = None
    helpers: str | None = None
    alone: bool = False


MODES = {
    "today": Kind("EdgeIn today", "EdgeIn talks and acts, with all of Build's tools."),
    "seven": Kind("EdgeIn, 7 tools", "EdgeIn talks and acts, with the seven simpler tools.", "seven_tools", "SevenTools"),
    "needle": Kind("Needle", "EdgeIn talks. Needle listens along and acts, with the seven tools.", "needle_mode", "NeedleMode", "Helpers"),
    "dory": Kind("Dory", "Parakeet listens, Dory thinks and acts with the seven tools, and a speech model talks. EdgeIn isn't used.",
                 "dory_mode", "DoryMode", "Helpers", alone=True),
    "plain": Kind("Dory, plain", "The same voices, but Dory decides by itself. Only Build's Always, Ask and Never settings limit it.", "plain_mode", "PlainMode", "Helpers", alone=True),
}
LARGEST = 1 << 20  # The bridge itself allows 256 KB.


class Log:
    """One JSON line per event. Only numbers, yes/no and short plain words are let through. What can't be written is left out: a full disk
    neither ends a conversation nor keeps it from ending."""

    PLAIN = re.compile(r"[A-Za-z0-9_.:-]{0,64}")

    def __init__(self, path):
        self.file = os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", buffering=1)

    def __call__(self, event, **facts):
        kept = {"at": round(time.time(), 3), "event": event}
        for key, value in facts.items():
            if isinstance(value, float): value = round(value, 3)
            if value is None or isinstance(value, (bool, int, float)) or isinstance(value, str) and self.PLAIN.fullmatch(value):
                kept[key] = value
            else: kept[key] = "(left out)"
        with suppress(OSError): self.file.write(json.dumps(kept) + "\n")

    def close(self):
        with suppress(OSError): self.file.close()


class Choice:
    """The chosen mode, kept in a file."""

    def __init__(self, path):
        self.path = path

    def get(self):
        try: name = self.path.read_text().strip()
        except OSError: return "today"
        return name if name in MODES else "today"

    def set(self, name):
        new = self.path.with_suffix(".new")
        new.write_text(name + "\n")
        os.replace(new, self.path)


class Front:
    def __init__(self, upstream, state, page_port, open_mode=None):
        self.upstream, self.state, self.page_port = upstream, state, page_port
        state.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.choice, self.note = Choice(state / "mode"), Log(state / "log.jsonl")
        self.transcript = Transcript(state)
        self.open_mode = open_mode or self.load
        self.helpers, self.starting, self.trouble = {}, {}, {}
        self.loading = defaultdict(asyncio.Lock)   # Two modes with the same helpers share them, so they are loaded once.
        self.talking = set()  # The sockets of open conversations.
        self.count = 0
        self.http = None

    # Modes
    def parts(self, name):
        """The mode's class and its helpers' class; None when the mode isn't in this folder."""
        kind = MODES[name]
        if kind.module is None: return None, None
        if not (HERE / f"{kind.module}.py").exists(): raise LookupError("This mode isn't installed.")
        found = importlib.import_module(kind.module)
        return getattr(found, kind.mode), getattr(found, kind.helpers) if kind.helpers else None

    def load(self, name, to_app, to_model, note):
        mode, _ = self.parts(name)
        if name in self.helpers: return mode(to_app, to_model, note, self.helpers[name])
        return mode(to_app, to_model, note)

    async def prepare(self, name):
        """Starts what a mode needs before anyone talks. Helpers of the other modes stop once nobody is talking."""
        self.trouble.pop(name, None)
        try:
            _, helper = self.parts(name)
            if not helper: return
            async with self.loading[helper]:
                if name not in self.helpers: self.helpers[name] = self.running(helper) or await self.load_helper(name, helper)
                self.helpers[name].choose(name)
        except LookupError as e: self.trouble[name] = str(e)
        except Exception as e:
            logging.exception("the %s mode could not start", name)
            self.note("helpers_failed", mode=name, kind=type(e).__name__)
            self.trouble[name] = "This mode couldn't start. The log says why."

    async def load_helper(self, name, helper):
        begun, it = time.monotonic(), helper(self.note, self.state)
        it.choose(name)
        try: await it.start()
        except BaseException:
            await it.stop()
            raise
        self.note("helpers_ready", mode=name, seconds=time.monotonic() - begun)
        return it

    def running(self, helper): return next((it for it in self.helpers.values() if type(it) is helper and it.alive()), None)

    def begin(self, name):
        if name not in self.starting or self.starting[name].done():
            self.starting[name] = asyncio.create_task(self.prepare(name))

    async def tidy(self):
        """Stops the helpers nobody needs any more."""
        chosen, needed = self.choice.get(), None
        with suppress(LookupError): _, needed = self.parts(chosen)
        for name in [n for n, it in self.helpers.items() if n != chosen and type(it) is not needed]:
            if self.talking: return
            it = self.helpers.pop(name)
            if it not in self.helpers.values(): await it.stop()

    def ready(self, name):
        task = self.starting.get(name)
        if task and not task.done(): return False
        helper = self.helpers.get(name)
        if helper and not helper.alive():
            self.note("helpers_ended", mode=name)
            self.helpers.pop(name)
            self.begin(name)
            return False
        if name == "today": return True
        if task is None:
            self.begin(name)
            return False
        return name not in self.trouble

    # The bridge's side
    async def readyz(self, request):
        name = self.choice.get()
        if not self.ready(name): return web.Response(status=503, text="not ready")
        if MODES[name].alone: return web.Response(text="ready")
        try:
            async with self.http.get("http://edgein/readyz", allow_redirects=False, timeout=aiohttp.ClientTimeout(total=5)) as r:
                return web.Response(status=r.status, text=(await r.content.read(4096)).decode("utf-8", "replace"))
        except (aiohttp.ClientError, OSError, asyncio.TimeoutError): return web.Response(status=503, text="not ready")

    async def realtime(self, request):
        origin = request.headers.get("Origin")
        if origin and origin not in (f"http://{request.host}", f"https://{request.host}"): raise web.HTTPForbidden()
        name = self.choice.get()
        if not self.ready(name): return web.Response(status=503, text="not ready")
        if MODES[name].alone: return web.Response(status=503, text="busy") if self.talking else await self.talk(name, request)
        try:
            up = await self.http.ws_connect("http://edgein" + str(request.rel_url), max_msg_size=LARGEST, compress=0, autoclose=True,
                                            timeout=aiohttp.ClientWSTimeout(ws_close=2))
        except aiohttp.WSServerHandshakeError as e: return web.Response(status=e.status, text="refused")
        except (aiohttp.ClientError, OSError): return web.Response(status=503, text="not ready")
        try: return await self.talk(name, request, up)
        finally: await up.close()

    async def talk(self, name, request, up=None):
        """One conversation. `up` is EdgeIn's side, if the mode has one."""
        down = web.WebSocketResponse(max_msg_size=LARGEST, compress=False, timeout=2)
        self.count += 1
        number, begun = self.count, time.monotonic()
        note = Notes(self.note, self.transcript, number)
        self.talking.add(down)
        note("began", mode=name)
        why = "error"
        try:
            await down.prepare(request)
            why = await self.converse(name, note, up, down)
        finally:
            self.talking.discard(down)
            if up: await up.close()
            await asyncio.gather(down.close(code=self.code(up, why)), return_exceptions=True)
            note("ended", mode=name, why=why, seconds=time.monotonic() - begun)
            await self.tidy()
        return down

    @staticmethod
    def code(up, why):
        """The close code to pass on; those that may only be reported, not sent, become a plain close."""
        if up is None: return 1011 if why in ("mode_failed", "error") else 1000
        return up.close_code if up.close_code in (1000, 1001, 1008, 1009, 1011, 1012, 1013) else 1000

    async def converse(self, name, note, up, down):
        if name == "today":
            async def pass_on(source, target):
                async for m in source:
                    if m.type is aiohttp.WSMsgType.TEXT: await target.send_str(m.data)
                    elif m.type is aiohttp.WSMsgType.BINARY: await target.send_bytes(m.data)
            sides, mode = {"app": pass_on(down, up), "model": pass_on(up, down)}, None
        else:
            def sender(socket):
                async def send(message): await socket.send_str(json.dumps(message, separators=(",", ":")))
                return send
            mode = self.open_mode(name, sender(down), sender(up) if up else None, note)
            async def hand_over(source, take):
                async for m in source:
                    if m.type is not aiohttp.WSMsgType.TEXT: raise ValueError("not a text message")
                    await take(json.loads(m.data))
            sides = {"app": hand_over(down, mode.from_app), "model": hand_over(up, mode.from_model) if up else mode.run()}
        tasks = {asyncio.create_task(run): side for side, run in sides.items()}
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            first = next(iter(done))
            if first.exception() is None: return f"{tasks[first]}_left"
            e = first.exception()
            if isinstance(e, (ConnectionError, aiohttp.ClientConnectionResetError)): return "lost"
            # The traceback names code, not data: an exception's text may quote what was said.
            at = e.__traceback__
            while at.tb_next: at = at.tb_next
            note("mode_failed", kind=type(e).__name__, file=Path(at.tb_frame.f_code.co_filename).name, line=at.tb_lineno)
            note.words("failed", error=str(e))
            return "mode_failed"
        finally:
            for t in tasks: t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if mode: await mode.close()

    # The page
    @web.middleware
    async def only_here(self, request, handler):
        """Nothing but this computer's own page may read or change the choice."""
        hosts = {f"127.0.0.1:{self.page_port}", f"localhost:{self.page_port}"}
        origin = request.headers.get("Origin")
        if request.host not in hosts or origin and origin not in {"http://" + h for h in hosts}: raise web.HTTPForbidden()
        if request.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"): raise web.HTTPForbidden()
        response = await handler(request)
        response.headers.update({"Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
                                 "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"})
        return response

    def now(self):
        on = self.choice.get()
        ready = self.ready(on)
        return {"on": on, "ready": ready, "trouble": self.trouble.get(on), "talking": bool(self.talking),
                "modes": [{"name": n, "title": m.title, "about": m.about} for n, m in MODES.items()]}

    async def show(self, request): return web.json_response(self.now())

    async def choose(self, request):
        if request.content_type != "application/json": raise web.HTTPUnsupportedMediaType()
        try: name = (await request.json())["mode"]
        except (ValueError, KeyError, TypeError): raise web.HTTPBadRequest()
        if name not in MODES: raise web.HTTPBadRequest()
        self.choice.set(name)
        self.note("chosen", mode=name)
        if name != "today": self.begin(name)
        await self.tidy()
        return web.json_response(self.now())

    async def page(self, request): return web.Response(text=(HERE / "page.html").read_text(), content_type="text/html")

    # Running
    async def start(self, port):
        self.http = aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(self.upstream)), auto_decompress=False)
        front, page = web.Application(), web.Application(middlewares=[self.only_here], client_max_size=4096)
        front.add_routes([web.get("/readyz", self.readyz), web.get("/v1/realtime", self.realtime)])
        page.add_routes([web.get("/", self.page), web.get("/mode", self.show), web.post("/mode", self.choose)])
        self.runners = []
        for app, at in ((front, port), (page, self.page_port)):
            runner = web.AppRunner(app, access_log=None, shutdown_timeout=3)
            await runner.setup()
            self.runners.append(runner)
            await web.TCPSite(runner, "127.0.0.1", at).start()
        if self.choice.get() != "today": self.begin(self.choice.get())

    async def stop(self):
        for down in list(self.talking): await down.close(code=1001)
        for task in self.starting.values(): task.cancel()
        await asyncio.gather(*self.starting.values(), return_exceptions=True)
        for runner in self.runners: await runner.cleanup()
        for helper in set(self.helpers.values()): await helper.stop()
        await self.http.close()
        self.note.close()
        self.transcript.close()


async def main(o):
    front = Front(o.upstream, o.state, o.page_port)
    await front.start(o.port)
    print(f"Ready on 127.0.0.1:{o.port}. Choose the mode at http://127.0.0.1:{o.page_port}/", flush=True)
    over = asyncio.Event()
    for s in (signal.SIGTERM, signal.SIGINT): asyncio.get_running_loop().add_signal_handler(s, over.set)
    await over.wait()
    await front.stop()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="Lets you choose who acts on what is said to Build.")
    p.add_argument("--upstream", type=Path, required=True, help="EdgeIn's socket")
    p.add_argument("--state", type=Path, required=True, help="where the choice and the log are kept")
    p.add_argument("--port", type=int, default=18611)
    p.add_argument("--page-port", type=int, default=18612)
    os.umask(0o077)
    asyncio.run(main(p.parse_args()))
