"""The kit's recognizer and synthesizer with a replaceable Chat Completions model."""
import asyncio

from helpers import SpeechHelpers
from native_chat import Client
from native_profile import Profiles
from v1_native import Native
from v1_wire import FEATURES

EVERY, MISSES = 1.0, 2


class NativeHelpers(SpeechHelpers):
    def __init__(self, note, chat, model, voice, profile, tools=True):
        super().__init__(note)
        self.kind, self.voice = "nemotron", voice
        self.chat = Client(chat, model)
        self.prompts = Profiles(profile, note)
        self.session_features = FEATURES if tools else ("announcements",)

    @property
    def has_own_profile(self):
        return self.prompts.own

    async def profile(self):
        return await self.prompts.current()

    def conversation_model(self, profile, tools):
        return Native(self.chat, profile, tools)

    async def answers(self):
        return await self.chat.available()

    async def meet(self):
        await self.profile()

    async def lost(self):
        missed = 0
        while missed < MISSES:
            await asyncio.sleep(EVERY)
            missed = 0 if await self.answers() else missed + 1

    def leave(self):
        super().leave()
        self.clear_names()

    async def stop(self):
        await self.chat.close()
        await super().stop()
