"""The Dory mode's helpers with a Dory of their own: its model server is started here, and stopped with them."""
import asyncio, os, shutil, tempfile
from pathlib import Path

import shared  # noqa: F401 (says where the kit is)
import dory_helpers
from helpers import JAIL

SERVER = Path(__file__).resolve().parent / "serve-dory.sh"
SETTINGS = ("--ctx-size", "16384", "--parallel", "2", "--kv-unified", "--reasoning", "off", "--checkpoint-min-step", "0",
            "--no-cache-idle-slots", "--cache-ram", "0",  # Else it puts one place's memory away, and takes .1 s for it, whenever the other one is used.
            "--cache-type-k", "f16", "--cache-type-v", "f16", "--override-kv", "dory2.num_loops=int:2,dory2.recurrent_kv_cache_mode=str:last_loop")


class Helpers(dory_helpers.Helpers):
    NEEDS = (*dory_helpers.Helpers.NEEDS, "dory/dory.gguf")
    MISSING = "Dory, the speech model or what voice listens with isn't installed. Run setup.sh first."

    def __init__(self, note, state=None):
        super().__init__(note, state)
        self.folder = None

    async def load_dory(self):
        self.folder = Path(tempfile.mkdtemp(prefix="dory-", dir=os.environ.get("XDG_RUNTIME_DIR")))
        self.server = dory_helpers.Server(self.folder / "dory.sock")
        program = await self.run(SERVER, JAIL, self.folder, *SETTINGS, keep_output=False)
        reading, ended = asyncio.create_task(super().load_dory()), asyncio.create_task(program.wait())
        await asyncio.wait((reading, ended), return_when=asyncio.FIRST_COMPLETED)
        ended.cancel()
        if not reading.done():
            reading.cancel()
            raise RuntimeError("Dory didn't start")
        await reading

    async def stop(self):
        await super().stop()
        if self.folder: shutil.rmtree(self.folder, ignore_errors=True)
