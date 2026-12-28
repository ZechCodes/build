"""One conversation over a WebSocket: messages go to and from a mode, one at a time and in order, until one side leaves."""
import asyncio, json
from pathlib import Path

import aiohttp

from notes import words_of

LARGEST = 1 << 20  # The bridge itself allows 256 KB.


def sender(socket):
    async def send(message): await socket.send_str(json.dumps(message, separators=(",", ":")))
    return send


async def hand_over(source, take):
    async for m in source:
        if m.type is not aiohttp.WSMsgType.TEXT: raise ValueError("not a text message")
        await take(json.loads(m.data))


async def until_one_leaves(sides, note):
    """Runs all sides, stops the others with the first one that ends, and says why it ended."""
    tasks = {asyncio.create_task(run): side for side, run in sides.items()}
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        first = next(iter(done))
        return why(first.exception(), note) if first.exception() else f"{tasks[first]}_left"
    finally:
        for t in tasks: t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def why(e, note):
    if isinstance(e, (ConnectionError, aiohttp.ClientConnectionResetError)): return "lost"
    # The traceback names code, not data: an exception's text may quote what was said.
    at = e.__traceback__
    while at.tb_next: at = at.tb_next
    note("mode_failed", kind=type(e).__name__, file=Path(at.tb_frame.f_code.co_filename).name, line=at.tb_lineno)
    words_of(note)("failed", error=str(e))
    return "mode_failed"
