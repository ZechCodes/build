"""Recognize delivered PCM and play Plain's replies using the kit's speech helpers."""
import asyncio
import base64
import time

from hearing import Hearing
from line import AHEAD, BLOCK, RATE
from v1_wire import Fault


class Input:
    def __init__(self, helpers, utterance, partial):
        self.helpers, self.utterance, self.partial = helpers, utterance, partial
        self.hearing = Hearing(helpers)
        self.hearing.told_of_mutes()
        self.behind = 0.0
        self.tainted = self.held = self.discard_flush = self.delivered = False
        helpers.listen(self.words)

    def append(self, sound):
        self.delivered = True
        self.hearing.on_sound(sound)

    def words(self, text, ended, scores=()):
        if not self.delivered:
            return
        self.hearing.on_words(text, ended, scores)
        if ended:
            self.finish()
        elif text and not self.held and not self.tainted:
            self.partial(self.hearing.text)

    def finish(self):
        hearing = self.hearing
        unclear = hearing.unclear
        text = hearing.take()
        if text and not (self.held or self.tainted or self.discard_flush):
            self.utterance(text, unclear)
        if text:
            self.tainted = False

    async def gate(self, opened):
        self.hearing.gate(opened)
        if opened:
            self.tainted = False
            return
        self.discard_flush = self.tainted
        try:
            await self.helpers.flush()
            self.finish()
            self.reset()
        finally:
            self.discard_flush = False

    def reset(self):
        self.delivered = False
        self.helpers.start_again()
        self.hearing.take()
        self.hearing.heard, self.hearing.spent = [], 0

    def gap(self):
        notify = not (self.tainted or self.held)
        self.tainted = not self.held
        self.reset()
        return notify

    def hold(self, held):
        self.held = held
        self.tainted = False
        self.reset()

    def check_lag(self):
        # The recognizer can fall behind audio intake even on a healthy socket.
        self.behind = max(self.behind, self.helpers.behind)
        if self.helpers.behind > 5:
            raise Fault("backend_unavailable")

    def close(self, note):
        note("listened", words=self.hearing.words, behind=self.behind, losses=int(self.behind > 5))
        try:
            if self.helpers.alive():
                self.reset()
        finally:
            self.helpers.leave()


class Playback:
    """The timing and sample positions used by the shared Voice player."""
    def __init__(self, send):
        self.send = send
        self.round = self.turn = None
        self.until = 0.0
        self.tail = b""

    @property
    def position(self):
        return self.turn.samples + len(self.tail) // 2

    def left(self):
        return max(0.0, self.until - time.monotonic())

    async def play(self, sound):
        self.turn = self.round
        sound = self.tail + sound
        size = BLOCK * 2
        full = len(sound) // size * size
        self.tail = sound[full:]
        if full:
            await self.emit(self.turn, sound[:full])

    async def flush(self, turn):
        if self.tail:
            sound, self.tail = self.tail, b""
            self.turn = turn
            await self.emit(turn, sound)

    async def emit(self, turn, sound):
        duration = len(sound) / 2 / RATE
        while (wait := self.left() + duration - AHEAD) > 0:
            await asyncio.sleep(wait)
        start = turn.samples
        turn.samples += len(sound) // 2
        self.until = max(self.until, time.monotonic()) + duration
        await self.send("response.output_audio.delta", turn=turn.number, start=start, delta=base64.b64encode(sound).decode())

    async def finish(self):
        self.turn = None

    def discard(self, turn):
        if turn is self.round:
            self.tail = b""
        if turn is self.turn:
            self.turn, self.until = None, 0.0

    async def stop(self, _):
        self.turn, self.until = None, 0.0
        self.tail = b""
        return 0
