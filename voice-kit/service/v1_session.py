"""An isolated Build v1 conversation, with Build owning tools and their approvals."""
import asyncio
import time
from collections import deque
from contextlib import aclosing
from dataclasses import dataclass, field

from chat_protocol import MAX_CALLS
from echo import Echo
from line import BLOCK
from v1_audio import Input, Playback
from v1_model import MISSING_AUDIO, ReplyFailed, ResultsTooLong
from v1_wire import (FORMAT, TERMINAL, Fault, boolean, context, features_for,
                     integer, pcm, require, result, setup, valid_text)
from voice import Voice

TOOL_WAIT = 295.0
FINAL_WAIT = 5.0
MAX_IDS = 1024
MAX_TURNS = 8192  # The bridge retains at most this many playback ranges.
ROUNDS_PER_REQUEST = 8


@dataclass
class Call:
    name: str
    turn: int
    deadline: float
    source: object
    started: float
    output: str | None = None
    withdrawn: bool = False
    timed_out: bool = False

    @property
    def pending(self):
        return self.output is None and not self.timed_out


@dataclass
class ModelReply:
    message: dict
    speech_separator: str
    sayings: list = field(default_factory=list)
    lines: list = field(default_factory=list)
    complete_text: str | None = None

    def remember(self, turn, played=None):
        if played is None and self.complete_text is not None:
            self.message["content"] = self.complete_text
            return
        if played is None:
            words = [saying.text for saying in self.sayings]
        else:
            for saying in self.sayings:
                saying.out = saying.heard(turn, played)
            words = [saying.out for saying in self.sayings]
        speech = self.speech_separator.join(filter(None, words))
        self.message["content"] = "\n".join(filter(None, (speech, *self.lines)))


@dataclass
class DebugRequest:
    generation: tuple[int, int]
    awaiting_input: bool
    started: bool = False
    damaged: bool = False


@dataclass
class Round:
    number: int
    missing_audio: bool = False
    debug_request: DebugRequest | None = None
    debug_samples: int = 0
    calls: list = field(default_factory=list)
    build_calls: bool = False
    replies: list = field(default_factory=list)
    notices: list = field(default_factory=list)
    samples: int = 0
    cut: bool = False
    cut_receipt: asyncio.Event = field(default_factory=asyncio.Event)
    stopped: bool = False
    sealed: bool = False
    cancelled: bool = False
    retired: bool = False
    results_used: bool = False

    def remember(self, played=None):
        for reply in self.replies:
            reply.remember(self, played)


class Conversation:
    def __init__(self, wire, helpers, note, debug=None):
        self.wire, self.helpers, self.note = wire, helpers, note
        self.debug_writer, self.debug = debug, None
        self.input_generation, self.debug_request = 0, None
        self.features, self.model, self.input, self.voice = [], None, None, None
        self.gate, self.has_context, self.held = None, False, False
        self.hold_generation = self.gate_generation = 0
        self.missed_gate = self.loss_job = None
        self.samples = self.turn = self.runs = 0
        self.audio, self.echo = Playback(wire.send, self.sent_audio), Echo()
        self.utterances = deque()
        self.rounds, self.calls = {}, {}
        self.latest = self.live = self.job = self.partial = None
        self.incoming = {
            "input.gate": self.set_gate, "input.gap": self.gap, "input_audio_buffer.append": self.append,
            "session.hold": self.hold, "response.cancel": self.cancel, "conversation.item.truncate": self.truncate,
            "conversation.item.create": self.settle, "session.context": self.context, "announcement": self.announcement,
            "error": self.peer_error,
        }

    async def run(self, chat_gone):
        try:
            async with asyncio.timeout(5):
                offered = features_for(self.helpers, self.debug_writer)
                await self.wire.send("session.created", version=1, features=offered, format=FORMAT)
                update = await self.wire.receive()
                if update is None:
                    return "app_left"
                self.features, tools, debug_id = setup(update, offered)
                self.model = await self.choose_model(tools)
                self.input = Input(self.helpers, self.heard, self.hearing)
                self.voice = Voice(self.audio, self.helpers.speak, lead=0, pad=False)
                debug_fields = {"debug_id": debug_id} if debug_id is not None else {}
                await self.wire.send("session.updated", version=1, features=self.features, tools=tools, **debug_fields)
                if debug_id is not None:
                    self.debug = self.debug_writer.session(debug_id)
                    self.debug.record("session_start", protocol_version=1)
            return await self.connected(chat_gone)
        finally:
            self.close_debug()
            if self.job:
                self.job.cancel()
                await asyncio.gather(self.job, return_exceptions=True)
            if self.voice:
                await self.silence()
                await self.voice.close()
            if self.input:
                self.input.close(self.note)

    async def choose_model(self, tools):
        profile = await self.helpers.profile()
        if factory := getattr(self.helpers, "conversation_model", None):
            return factory(profile, tools)
        from v1_plain import Plain
        return Plain(self.helpers, profile, tools)

    async def connected(self, chat_gone):
        reader = asyncio.create_task(self.receive())
        worker = asyncio.create_task(self.work())
        backend = asyncio.create_task(chat_gone.wait())
        tasks = (reader, worker, backend)
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in tasks:
                if task in done:
                    task.result()
            if backend in done:
                raise Fault("backend_unavailable")
            return "app_left"
        finally:
            self.close_debug()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def receive(self):
        try:
            while (message := await self.wire.receive()) is not None:
                handler = self.incoming.get(message["type"])
                require(handler is not None)
                await handler(message)
        finally:
            # Stop, revocation and an unexpected disconnect have the same v1
            # boundary. None may flush pending kit records.
            self.close_debug()

    def close_debug(self):
        if self.debug is not None:
            self.debug.close()
            self.debug = None

    def debug_record(self, event, **fields):
        if self.debug is not None:
            self.debug.record(event, **fields)

    async def set_gate(self, message):
        opened = boolean(message, "open")
        require(self.gate != opened)
        self.gate = opened
        self.finish_debug_input()
        self.debug_record("gate", open=opened)
        if opened:
            self.input_generation += 1
            self.gate_generation += 1
            self.missed_gate = None
            await self.discard_loss_reply()
        if opened or self.samples:
            await self.input.gate(opened)

    async def append(self, message):
        require(self.gate is True and integer(message, "start") == self.samples)
        sound = pcm(message.get("audio"))
        self.samples += BLOCK
        self.finish_debug_input()
        self.input.append(sound)

    def finish_debug_input(self):
        if self.debug_request is not None and self.debug_request.started:
            self.debug_request.awaiting_input = False

    async def gap(self, message):
        require(self.gate is True and integer(message, "at") == self.samples)
        self.input_generation += 1
        if self.debug_request is not None and self.debug_request.awaiting_input:
            self.debug_request.damaged = True
        self.debug_record("input_gap")
        if self.input.gap():
            self.missed_gate = self.gate_generation
        self.partial = None

    async def hold(self, message):
        held = boolean(message, "held")
        require(held != self.held)
        self.held = held
        self.input_generation += 1
        self.debug_record("hold", held=held)
        self.input.hold(held)
        self.partial = None
        self.missed_gate = None
        self.utterances.clear()
        if held:
            self.hold_generation += 1
            for turn in self.rounds.values():
                turn.retired = True
            await self.silence()
            await self.stop_job()
            if self.live:
                await self.seal(self.live, "cancelled")

    async def cancel(self, message):
        turn = self.find_turn(message)
        turn.retired = True
        await self.stop_turn(turn)

    async def truncate(self, message):
        turn = self.find_turn(message)
        played = integer(message, "played_samples")
        require(played <= turn.samples and not turn.cut)
        turn.cut = True
        await self.stop_turn(turn)
        turn.remember(played)
        if self.debug is not None:
            # A late receipt can refine eligible audio even after Hold. It
            # cannot restore words sent after the request became stale.
            request = turn.debug_request
            eligible = request is not None and not request.damaged and 0 < played <= turn.debug_samples
            self.debug.speech(turn, eligible, played=played)
        turn.cut_receipt.set()

    def find_turn(self, message):
        turn = self.rounds.get(integer(message, "turn", 1))
        require(turn is not None)
        return turn

    async def stop_turn(self, turn, *, cut_playback=False):
        await self.stop_audio(turn)
        if turn is self.live:
            await self.stop_job()
        if cut_playback:
            await self.request_cut(turn)
        if not turn.sealed:
            await self.seal(turn, "cancelled")

    async def discard_loss_reply(self):
        pending = self.job is not None and self.job is self.loss_job
        turn = self.live if pending else self.audio.turn
        if turn and turn.missing_audio:
            await self.stop_turn(turn, cut_playback=turn is self.audio.turn)
        elif pending:
            await self.stop_job()

    async def silence(self):
        # Synthesis belongs to the generating round. The app may still be
        # playing an earlier round while the new one is waiting on its first block.
        await self.stop_audio(self.audio.round)
        await self.stop_audio(self.audio.turn)

    async def stop_audio(self, turn):
        if turn is None:
            return
        playing = turn is self.audio.turn
        queued = turn is self.audio.round and (self.voice.to_say or self.audio.tail)
        if not (playing or queued):
            return
        if playing and turn is self.audio.round:
            await self.voice.interrupt(by_app=True)
        elif queued:
            self.voice.discard_synthesis()
        self.audio.discard(turn)
        turn.remember(0)

    async def stop_job(self):
        job = self.job
        if job is None:
            return
        job.cancel()
        outcome, = await asyncio.gather(job, return_exceptions=True)
        if self.job is job:
            self.job = None
        if self.loss_job is job:
            self.loss_job = None
        if isinstance(outcome, Exception):
            raise outcome

    async def settle(self, message):
        require("tools" in self.features)
        call_id, output = result(message)
        call = self.calls.get(call_id)
        require(call is not None)
        if call.output is None:
            call.output = output
            if self.debug is not None and not (call.timed_out or self.rounds[call.turn].retired):
                self.debug.settled(call, call_id, output)

    async def context(self, message):
        require("context" in self.features and self.gate is None and not self.has_context)
        self.model.context(context(message))
        self.has_context = True

    async def announcement(self, message):
        require("announcements" in self.features)
        text = message.get("text")
        valid_text(text, 512, nonblank=True)
        require("\u2028" not in text and "\u2029" not in text)
        # Announcements remain visual. They do not create a request or change input state.

    async def peer_error(self, message):
        code = message.get("code")
        require(isinstance(code, str) and code in TERMINAL and "turn" not in message)
        raise ConnectionError()

    def heard(self, text, unclear, released):
        if len(self.utterances) >= 8:
            raise Fault("backend_unavailable")
        # A clean release flush can authorize attributing an answer to its
        # request. The diagnostic heard text still needs an open gate.
        open_gate = self.gate is True
        generation = self.input_generation if open_gate or released else None
        self.utterances.append((text, unclear, generation, open_gate))

    def hearing(self, partial):
        self.partial = partial

    async def work(self):
        while True:
            await asyncio.sleep(.02)
            if not self.helpers.alive():
                raise Fault("backend_unavailable")
            if self.voice.talking.done():
                self.voice.talking.result()
            self.input.check_lag()
            if self.job and self.job.cancelling():
                continue  # stop_job owns cancellation cleanup and propagates any failure.
            if self.job and self.job.done():
                self.job.result()
                self.job = self.live = self.loss_job = None
            await self.expire()
            if not self.held:
                await self.next_request()

    async def next_request(self):
        partial, self.partial = self.partial, None
        if partial and self.voice.playing and not self.echo.is_it(partial, self.voice.maybe_said(), None):
            await self.interrupt()
        if self.utterances:
            text, unclear, debug_generation, open_gate = self.utterances.popleft()
            since = None if self.voice.playing else time.monotonic() - self.voice.ended_at
            if self.echo.is_it(text, self.voice.maybe_said(), since):
                return
            self.missed_gate = None
            generation = self.hold_generation
            await self.interrupt()
            if generation != self.hold_generation:
                return
            self.debug_request = None
            if self.debug is not None and debug_generation == self.input_generation:
                self.debug_request = DebugRequest((self.gate_generation, self.hold_generation), self.gate is True)
                if open_gate:
                    self.debug.heard(text)
            self.model.request(text, unclear)
            self.runs = 0
            self.start(defer=self.has_pending(self.latest))
        elif not self.job and self.ready_to_continue():
            await self.continue_request(self.latest)
        elif not self.job and self.missed_gate is not None:
            await self.repeat_after_loss()

    async def repeat_after_loss(self):
        missed_gate, self.missed_gate = self.missed_gate, None
        hold = self.hold_generation
        await self.interrupt()
        if missed_gate == self.gate_generation and hold == self.hold_generation and not self.utterances:
            self.start(missing_audio=True)

    async def interrupt(self):
        playing = self.audio.turn
        live = self.live
        await self.silence()
        await self.stop_job()
        await self.request_cut(playing)
        if live and not live.sealed:
            await self.seal(live, "cancelled")
        if playing and playing.samples and playing.stopped and not playing.cut:
            try:
                await asyncio.wait_for(playing.cut_receipt.wait(), .5)
            except TimeoutError:
                pass

    async def request_cut(self, turn):
        if turn and not (turn.cut or turn.stopped):
            turn.stopped = True
            if turn.samples:
                await self.wire.send("playback.stop", turn=turn.number)

    def has_pending(self, turn):
        return turn and not turn.retired and any(call.pending for call in turn.calls)

    def ready_to_continue(self):
        turn = self.latest
        return (turn and turn.sealed and not turn.cancelled and not turn.retired and not turn.results_used
                and (turn.calls or turn.notices) and not self.has_pending(turn))

    def record_results(self, turn):
        outputs = [call for call in turn.calls if call.output is not None]
        size = sum(len(call.output.encode()) for call in outputs) + 32 * max(0, len(outputs) - 1)
        if outputs and size > min(4096, self.model.room):
            raise ResultsTooLong()
        for call in turn.calls:
            self.model.result(call, call.output)
        for notice in turn.notices:
            self.model.notice(notice)
        return self.model.memory.to_send()

    async def continue_request(self, turn):
        turn.results_used = True
        try:
            self.record_results(turn)
        except ResultsTooLong:
            if turn.build_calls:
                await self.overflow(turn)
            return
        if self.runs < ROUNDS_PER_REQUEST:
            self.start(defer=True)

    def start(self, *, defer=False, missing_audio=False):
        self.runs += 1
        self.live = None
        loss = self.input.loss if missing_audio else None
        self.job = asyncio.create_task(self.generate(defer or missing_audio, missing_audio, loss))
        self.loss_job = self.job if missing_audio else None

    def release_old_history(self):
        retained = {id(message) for message in self.model.memory.messages}
        for turn in self.rounds.values():
            turn.replies[:] = [reply for reply in turn.replies if id(reply.message) in retained]
            if not turn.replies:
                turn.calls.clear()

    def add_reply(self, turn):
        message = self.model.memory.add("assistant", "")
        turn.replies.append(ModelReply(message, getattr(self.model, "speech_separator", " ")))

    async def begin(self, missing_audio=False):
        require(self.turn < MAX_TURNS)
        self.turn += 1
        turn = Round(self.turn, missing_audio=missing_audio,
                     debug_request=None if missing_audio else self.debug_request)
        if turn.debug_request is not None and not turn.debug_request.started:
            turn.debug_request.started = True
            turn.debug_request.awaiting_input = self.gate is True
        self.live = self.latest = self.rounds[self.turn] = self.audio.round = turn
        self.add_reply(turn)
        await self.wire.send("response.created", turn=turn.number)
        return turn

    async def generate(self, defer, missing_audio, loss):
        messages = self.model.memory.to_send()
        self.release_old_history()
        if missing_audio:
            # A superseded notice should not become part of the next request's history.
            messages.append({"role": "user", "content": MISSING_AUDIO})
        if not defer:
            await self.begin()
        failed = False
        try:
            await self.generate_replies(messages, missing_audio)
        except ReplyFailed:
            failed = True
        except ResultsTooLong:
            if self.live is None:
                raise
            if self.live.build_calls:
                await self.stop_audio(self.live)
                await self.overflow(self.live)
                return
            failed = True
        if self.live:
            await self.finish_turn(self.live, loss, failed)

    async def generate_replies(self, messages, missing_audio):
        while True:
            await self.write_reply(messages, missing_audio)
            turn = self.live
            if turn is None or not turn.calls or turn.build_calls:
                return
            # Build sees no call to continue from until a proposal reaches the wire.
            turn.replies[-1].remember(turn)
            messages = self.record_results(turn)
            turn.calls.clear()
            turn.notices.clear()
            if self.runs >= ROUNDS_PER_REQUEST:
                return
            self.runs += 1
            self.release_old_history()
            self.add_reply(turn)

    async def write_reply(self, messages, missing_audio):
        async with aclosing(self.model.write(messages, missing_audio)) as reply:
            async for kind, value in reply:
                if not value or (missing_audio and kind not in ("speech", "content")):
                    continue
                turn = self.live or await self.begin(missing_audio)
                await self.take(turn, kind, value)

    async def finish_turn(self, turn, loss, failed):
        while self.voice.to_say:
            await asyncio.sleep(.01)
        await self.audio.flush(turn)
        turn.remember()
        if not failed and turn.missing_audio and turn.samples and self.gate is True:
            self.input.repeat_emitted(loss)
        await self.seal(turn, "cancelled" if failed else "completed")
        if turn.build_calls and self.model.room <= 0:
            await self.overflow(turn)

    async def take(self, turn, kind, value):
        if kind == "speech":
            turn.replies[-1].sayings.append(self.voice.say(value))
        elif kind == "content":
            turn.replies[-1].complete_text = value
        elif kind == "invalid":
            turn.notices.append(f"[Call to {value} was not sent. Write one line with named arguments.]")
            self.debug_record("tool_rejected", turn=turn.number, outcome="invalid_arguments")
        elif kind == "call":
            await self.propose(turn, *value)

    def can_propose(self):
        active = sum(call.pending and not call.withdrawn and not self.rounds[call.turn].retired
                     for call in self.calls.values())
        return active < MAX_CALLS and len(self.calls) < MAX_IDS

    async def propose(self, turn, name, arguments, source, error=None):
        if len(turn.calls) >= MAX_CALLS or (error is None and not self.can_propose()):
            if not turn.notices:
                turn.notices.append("[The function call limit was reached.]")
            return
        now = time.monotonic()
        call = Call(name, turn.number, now + TOOL_WAIT, source, now, output=error)
        turn.calls.append(call)
        self.model.called(turn.replies[-1], source)
        call_id = None if error is not None else f"call-{len(self.calls) + 1}"
        if self.debug is not None:
            fields = arguments if self.debug_current(turn) else None
            self.debug.proposed(turn.number, name, fields, call_id)
            if error is not None:
                self.debug.settled(call, None, error)
        if error is not None:
            return
        turn.build_calls = True
        self.calls[call_id] = call
        await self.wire.send("response.function_call_arguments.done", turn=turn.number,
                             call_id=call_id, name=name, arguments=arguments)

    async def seal(self, turn, status):
        if turn.sealed:
            return
        turn.sealed = True
        turn.cancelled = status == "cancelled"
        if self.debug is not None and not turn.cut:
            self.debug.speech(turn, self.debug_current(turn))
        await self.wire.send("response.done", turn=turn.number, status=status)

    def debug_current(self, turn):
        request = turn.debug_request
        return (request is not None and not request.damaged
                and request.generation == (self.gate_generation, self.hold_generation))

    def sent_audio(self, turn):
        if self.debug is not None and self.debug_current(turn):
            turn.debug_samples = turn.samples

    async def overflow(self, turn):
        turn.retired = turn.sealed = True
        await self.wire.send("error", code="results_too_long", turn=turn.number)

    async def expire(self):
        now = time.monotonic()
        withdraw = {}
        for key, call in self.calls.items():
            if not call.pending or self.rounds[call.turn].retired or now < call.deadline:
                continue
            if not call.withdrawn:
                call.withdrawn, call.deadline = True, now + FINAL_WAIT
                withdraw.setdefault(call.turn, []).append(key)
            else:
                call.timed_out = True
                if self.debug is not None:
                    self.debug.settled(call, key, None)
        for turn, ids in withdraw.items():
            await self.wire.send("tools.cancel", turn=turn, call_ids=ids)
