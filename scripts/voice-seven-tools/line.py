"""The bridge's side of a conversation without EdgeIn: turns, sound at the pace at which it is heard, and calls of Build's tools.

A turn is open exactly while something can be heard. What sends or changes something is called in a turn of its own once nothing is playing.
A bridge that knows of it leaves the calls to this program, which withdraws those that the user no longer wants. An older one drops every
call made up to a turn that is stopped. So with that one, while a change is waiting, a reply is stopped by sending no more of it, which
takes a moment longer and drops nothing.
"""
import asyncio, base64, json, time
from collections import deque, namedtuple

RATE = 24_000
BLOCK = 960         # Samples that the bridge plays every 40 ms, also if it gets fewer.
PIECE = 2 * BLOCK   # Samples in one message, 80 ms.
AHEAD = .4          # Seconds of sound sent before they are due. The bridge ends the conversation when it has to keep more than a second.
CUT = 2.0           # Longest wait for the app to say how much was heard.
OPEN_CALLS = 6      # The bridge allows eight.
SETTLES = 2.0       # Longest wait for the page to say how a call ended that it has taken off the screen.
AUDIO = {side: {"format": {"type": "audio/pcm", "rate": RATE}} for side in ("input", "output")}

CANCELLED = "edgeinstant.function_calls.cancelled"
Waiting = namedtuple("Waiting", "turn change answer owner silent")   # A call: `answer` is a future, `owner` what it was made for, `silent`: its turn has no sound.


class Turn:
    def __init__(self, number):
        self.number, self.response, self.item = number, f"dory_{number}", f"dory-says-{number}"
        self.samples, self.calls = 0, []

    @property
    def ids(self): return {"turn": self.number, "response_id": self.response}

    def begins(self):
        return {"type": "response.output_item.added", **self.ids, "output_index": 0,
                "item": {"id": self.item, "type": "message", "role": "assistant", "content": []}}

    def ends(self, status="completed"):
        return {"type": "response.done", "turn": self.number, "response": {"id": self.response, "status": status, "output": []}}


class Line:
    def __init__(self, send):
        self.send, self.outbox, self.sending = send, deque(), asyncio.Lock()
        self.turn, self.last, self.until = None, 0, 0.0
        self.waiting = {}      # call: Waiting
        self.keeps = False     # Does the bridge leave the calls to this program?
        self.count, self.owed = 0, None
        self.stopped = None    # (item, future with the milliseconds heard)
        self.closed = asyncio.Event()  # Does the bridge know that the last turn has ended? No other may begin before that.
        self.closed.set()

    async def tell(self, *messages):
        """Sends messages next to each other, in the order in which this is called."""
        self.outbox += messages
        await asyncio.shield(self.empty_outbox())

    async def empty_outbox(self):
        async with self.sending:
            while self.outbox: await self.send(self.outbox.popleft())

    async def begin(self): await self.tell({"type": "session.created", "session": {"type": "realtime", "audio": AUDIO, "build": {"owns_calls": True, "input_gate": True}}})

    def understood(self, build):
        """The bridge repeats what it knows of what `begin` offered. An older one says nothing."""
        self.keeps = build.get("owns_calls") is True

    async def settings(self, session): await self.tell({"type": "session.updated", "session": {**session, "type": "realtime", "audio": AUDIO}})

    # Sound
    def next_turn(self):
        self.last, self.owed = self.last + 1, None
        return Turn(self.last)

    def left(self): return max(0.0, self.until - time.monotonic())

    async def play(self, sound):
        """Sends 16-bit sound and returns when the last of it is nearly due."""
        for at in range(0, len(sound), PIECE * 2):
            if not self.turn:
                if self.stopped: await asyncio.wait([self.stopped[1]], timeout=CUT)
                await self.closed.wait()
                turn = self.next_turn()
                self.turn, self.stopped = turn, None
                await self.tell(turn.begins())
            while (early := self.left() - AHEAD) > 0: await asyncio.sleep(early)
            piece, turn = sound[at:at + PIECE * 2], self.turn
            begins, turn.samples = turn.samples, turn.samples + len(piece) // 2
            self.until = max(time.monotonic(), self.until) + len(piece) / 2 / RATE
            await self.tell({"type": "response.output_audio.delta", **turn.ids, "item_id": turn.item, "output_index": 0, "content_index": 0,
                             "rate": RATE, "sample_start": begins, "sample_end": turn.samples, "delta": base64.b64encode(piece).decode()})

    async def finish(self):
        """Everything has been heard."""
        turn, self.turn = self.turn, None
        if turn: await self.close(turn, "completed")

    async def close(self, turn, status, *before):
        self.owed = turn if turn.calls else None
        try: await self.tell(*before, turn.ends(status))
        finally: self.closed.set()

    def stop(self, by_app=False):
        """Stops what is playing at once. Returns a coroutine that says how many samples of the turn were heard."""
        turn, self.turn = self.turn, None
        if not turn: return self.nothing()
        self.closed.clear()
        heard = max(0, turn.samples - int(self.left() * RATE))
        if self.changing() and not self.keeps:
            told = self.close(turn, "completed")
            return self.heard(told, None, turn.samples)
        self.until = 0.0
        if not self.keeps: self.drop(turn.number)
        if by_app: return self.heard(self.close(turn, "cancelled"), None, heard)
        self.stopped = turn.item, asyncio.get_running_loop().create_future()
        stop = {"type": "edgeinstant.playback.stop_requested", **turn.ids, "emitted_samples": turn.samples, "played_samples": heard, "reason": "yield"}
        return self.heard(self.close(turn, "cancelled", stop), self.stopped[1], heard)

    @staticmethod
    async def nothing(): return 0

    @staticmethod
    async def heard(told, truncated, guess):
        await told
        if not truncated: return guess
        done, _ = await asyncio.wait([truncated], timeout=.3)
        return min(guess, truncated.result() * RATE // 1000) if done else guess

    def truncated(self, message):
        """How much was heard of a turn. True if it is the app that ended the turn."""
        if self.stopped and self.stopped[0] == message["item_id"]:
            if not self.stopped[1].done(): self.stopped[1].set_result(message["audio_end_ms"])
            return False
        return True

    # Calls
    def changing(self): return any(wait.change for wait in self.waiting.values())

    def drop(self, through=None):
        """The bridge has forgotten the calls up to a turn: their answers never come."""
        for wait in list(self.waiting.values()):
            if through is None or wait.turn <= through: self.end(wait, {"error": "dropped"})

    @staticmethod
    def end(wait, answer):
        if wait.answer.done(): return
        if wait.owner: wait.owner.hears(answer)
        wait.answer.set_result(answer)

    def soon(self, wait):
        """The page has taken it off the screen and says how it ended. If it doesn't, nobody knows."""
        asyncio.get_running_loop().call_later(SETTLES, self.end, wait, None)

    def settle(self, item):
        """The page has ended this turn, and need not answer its calls."""
        for wait in self.waiting.values():
            if Turn(wait.turn).item == item: self.soon(wait)

    def refuse(self, item):
        """The page lets this request go no further: it ends the turn of a call that came without any sound. True if that is what happened."""
        ended = [wait for wait in self.waiting.values() if wait.silent and Turn(wait.turn).item == item]
        for wait in ended:
            if wait.change: self.soon(wait)
            else: self.end(wait, {"error": "request_limit"})
        return bool(ended)

    async def withdraw(self, owner):
        """Takes its calls off the screen. The page still says once how each of them ended."""
        if owner.withdrawn: return
        owner.withdrawn = True
        for call, wait in list(self.waiting.items()):
            if wait.owner is not owner or wait.answer.done(): continue
            self.soon(wait)
            await self.tell({"type": CANCELLED, **Turn(wait.turn).ids, "call_ids": [call]})

    def must_wait(self, change):
        return not self.closed.is_set() or self.turn and (change or len(self.turn.calls) >= 8) or len(self.waiting) >= OPEN_CALLS

    async def call(self, tool, arguments, longest, change=False, owner=None):
        """What one of Build's own tools answers; None if it doesn't within `longest` seconds. `owner` is what it is made for, and may be over by the time it can be sent."""
        while self.must_wait(change): await (asyncio.sleep(.05) if self.closed.is_set() else self.closed.wait())
        if owner and (over := owner.over()): return over
        self.count += 1
        call, item = f"dory-call-{self.count}", f"dory-item-{self.count}"
        turn, before, after = self.turn, [], []
        if not turn:
            self.owed = turn = self.next_turn()
            before, after = [turn.begins()], [turn.ends()]
        turn.calls.append(call)
        ids = {**turn.ids, "output_index": len(turn.calls)}
        whole = {"id": item, "type": "function_call", "call_id": call, "name": tool, "arguments": arguments, "status": "completed"}
        answer = asyncio.get_running_loop().create_future()
        self.waiting[call] = Waiting(turn.number, change, answer, owner, silent=bool(after))
        try:
            await self.tell(*before, {"type": "response.output_item.added", **ids, "item": {**whole, "arguments": "", "status": "in_progress"}},
                            {"type": "response.function_call_arguments.done", **ids, "item_id": item, "call_id": call, "name": tool, "arguments": arguments}, *after)
            return await asyncio.wait_for(answer, longest)
        except asyncio.TimeoutError: return None
        finally: self.waiting.pop(call, None)

    def answered(self, item):
        if wait := self.waiting.get(item["call_id"]): self.end(wait, json.loads(item["output"]))

    async def release(self):
        """Nothing will be said about the last calls, so the bridge needn't wait for it."""
        if self.owed and not self.turn and not self.waiting:
            turn, self.owed = self.owed, None
            await self.tell({"type": CANCELLED, **turn.ids, "call_ids": turn.calls})
