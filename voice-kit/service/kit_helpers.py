"""What the service on its own needs: Nemotron, the speech model with the user's choice of voice, and a chat server that somebody else runs.

That server may come later than the service, and go away and come back. The two others stay loaded meanwhile.
"""
import asyncio, struct

import dory_helpers
from ears import NAMES
from one_profile import OneProfile

EVERY, MISSES = 1.0, 2   # Seconds between two looks at the chat server, and how many go wrong before it counts as gone.


class Helpers(dory_helpers.Helpers):
    def __init__(self, note, chat, voice, profile=None):
        super().__init__(note, server=chat)
        self.kind, self.voice, self.prompts = "nemotron", voice, OneProfile(profile, self.tokens, note)

    @property
    def has_own_profile(self):
        """Is the user's own file in use, as it is now? If it can't be read, Dory goes by the last good one, or by the one that comes with the program."""
        return self.prompts.file is not None and self.prompts.profile.id == "own" and not self.prompts.trouble

    async def load_dory(self):
        """The rest doesn't wait for the chat server."""
        self.connect()

    async def meet(self):
        """Has the chat server read what it is told, after it has started."""
        if self.watching: self.watching.cancel()
        self.watching = None
        await self.begin_with_profile()

    async def lost(self):
        """Waits until the chat server is gone. One answer may be late when the computer is busy."""
        missed = 0
        while missed < MISSES:
            await asyncio.sleep(EVERY)
            missed = 0 if await self.answers() else missed + 1

    async def gone(self):
        """Which programs have ended, each with its exit code. What a program has to say ends a moment before the program does."""
        for _ in range(20):
            programs = {name: getattr(self, name, None) for name in ("ears", "speech")}
            if ended := {name: p.returncode for name, p in programs.items() if p and p.returncode is not None}: return ended
            await asyncio.sleep(.1)
        return {}

    # Nothing of a conversation is kept for the next one.
    async def remember(self, devices): pass

    def leave(self):
        super().leave()
        if not self.names: return
        self.names = []
        self.ears.stdin.write(struct.pack("<I", NAMES | 2) + b"[]")
