"""Run the pinned public checker against the kit, with deterministic speech helpers."""
import asyncio
import hashlib
import os
import sys
import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from debug_log import Writer
from prompts import CONTEXT, PLAIN, SPARE
from test_v1 import Listener, Script
import v1_session
from v1_plain import MISSING_AUDIO
from v1_wire import FEATURES, LOCAL_DEBUG

MANIFEST = "4ca8bd5a4c13174da5d3ab12d15be2a7ae4bb863abc3c8fff7130373543299c7"
PACKAGE = os.environ.get("VOICE_CHECK_PACKAGE")
SPOKEN = "Fixture reply.\n"
LOOKUP = "get_context()\n"
SEND = 'send_instruction(agent="Test Agent", text="Sample message.")\n'
THINK = 3.0
FRESH = ("Fresh words.", True)


class Sound:
    needed = 0

    def __init__(self, size, interrupt=None):
        self.left, self.samples, self.interrupt = size, 0, interrupt

    def stop(self):
        self.left = 0

    async def __aiter__(self):
        while self.left:
            size = min(960, self.left)
            self.left -= size
            self.samples += size
            yield b"\x01\x10" * size
        if self.interrupt:
            asyncio.get_running_loop().call_later(.025, self.interrupt)


class Scripted(Script):
    def __init__(self, output, tail):
        super().__init__([], [])
        self.output, self.short = output, tail
        self.barge = None

    def choose(self, case):
        self.case, self.barge = case, None
        tokens_left = {"round_overflow": 0, "round_overflow_after_final": 2}.get(case)
        self.chosen = PLAIN if tokens_left is None else replace(PLAIN, tokens=CONTEXT - SPARE - tokens_left)

    def listen(self, listener):
        super().listen(listener)
        self.start_again()
        words, actions, sizes = self.scenario(self.case)
        self.words, self.actions, self.sizes = iter(words), iter(actions), iter(sizes)

    def scenario(self, name):
        answer, tail = self.output, self.short
        if name in ("minimal", "options_not_selected", "frame_boundary", "setup_deadline"):
            return [FRESH], [SPOKEN], [tail]
        if name == "finish_pre_mute":
            return [("Before mute", False), ("A request before mute", False), FRESH], [SPOKEN] * 2, [answer] * 2
        if name.startswith("discard_gap"):
            return [("Broken beginning", False), ("Broken tail", False), None, FRESH], [SPOKEN], [answer]
        if name in ("reset", "cut_race", "cut_overclaim"):
            sizes = [answer * 4 if name == "cut_race" else answer]
            return [FRESH], [[(SPOKEN, THINK)]], sizes
        if name == "cut_during_and_after":
            self.barge = lambda: self.listener("Please stop", False)
            return [FRESH] * 3, [[(SPOKEN, THINK)], SPOKEN, SPOKEN], [2 * answer, answer, tail]
        if name.startswith("hold_and_cancel"):
            tools = name.endswith("_tools")
            first = [(SPOKEN, .07), (LOOKUP, THINK)] if tools else [(SPOKEN, THINK)]
            silent = LOOKUP if tools else [("", THINK)]
            return [FRESH] * 4, [first, silent, SPOKEN], [answer] * 2
        if name == "reverse_results":
            return [FRESH], [LOOKUP + SEND, SPOKEN], [answer]
        if name == "policy_denial":
            return [FRESH], [SEND, "-"], []
        if name == "withdraw_and_cut":
            return [FRESH], [[(SPOKEN, .08), (LOOKUP, .22), (SEND, 0)], SPOKEN], [answer] * 2
        if name == "round_overflow":
            return [FRESH] * 2, [LOOKUP, SPOKEN], [tail]
        if name == "round_overflow_after_final":
            return [FRESH] * 2, [LOOKUP, SPOKEN], [tail]
        if name == "round_overflow_after_continuation":
            return [FRESH], [LOOKUP, [(LOOKUP, .07), (SPOKEN, 0)], "-"], [tail]
        if name == "wrong_result_id":
            return [FRESH], [[(LOOKUP, THINK)]], []
        if name == "bridge_round_error":
            return [FRESH], [[("", THINK)]], []
        return [FRESH], [SPOKEN], [answer]

    async def write(self, messages, **_):
        self.read.append([dict(message) for message in messages])
        if messages[-1]["content"] == MISSING_AUDIO:
            # The discard vector opens a new gate before a reply to the damaged press.
            await asyncio.Event().wait()
            return
        action = next(self.actions, "-")
        for text, pause in ([(action, 0)] if isinstance(action, str) else action):
            if text:
                yield "text", text
            if pause:
                await asyncio.sleep(pause)

    def speak(self, _):
        interrupt, self.barge = self.barge, None
        return Sound(next(self.sizes), interrupt)


@unittest.skipUnless(PACKAGE, "set VOICE_CHECK_PACKAGE to the pinned voice-service directory")
class Checker(unittest.IsolatedAsyncioTestCase):
    async def test_pinned_checker_without_consent(self):
        await self.check_pinned(consent=False)

    async def test_pinned_checker_with_consent(self):
        await self.check_pinned(consent=True)

    async def check_pinned(self, *, consent):
        package = Path(PACKAGE).resolve()
        self.assertEqual(hashlib.sha256((package / "manifest.json").read_bytes()).hexdigest(), MANIFEST)
        with patch.object(sys, "path", [str(package), *sys.path]):
            from check_cases import Scenarios
            from validate import load
        contract = load(package)
        scenarios = Scenarios(contract).all(frozenset((*FEATURES, LOCAL_DEBUG)), consent=consent)
        self.assertEqual(len(scenarios), 34 if consent else 31)
        sizes = contract.fixtures["pcm"]
        selected = os.environ.get("VOICE_CHECK_SCENARIO")
        selected_cases = [case for case in scenarios if not selected or case.name == selected]
        if not selected_cases and selected and not consent:
            self.skipTest("the selected scenario requires debug consent")
        self.assertTrue(selected_cases)
        admissions = admissions_for(selected_cases)
        prefix = next(contract.event(step) for step in Scenarios(contract).steps("minimal")
                      if step["event"]["type"] == "input_audio_buffer.append")
        script = Scripted(sizes["output"]["samples"], sizes["tail"]["samples"])
        state = Path(self.enterContext(TemporaryDirectory()))
        writer = Writer(state)
        self.addCleanup(writer.close)
        listener = await Listener(self, [script], debug=writer).start()
        run = v1_session.Conversation.run

        async def scripted(conversation, chat_gone):
            case = next(admissions)
            script.choose(case)
            if case in {"bridge_round_error", "cut_overclaim", "wrong_result_id"}:
                # These reject vectors begin with an already open response.
                # Seed one ordinary PCM block when the gate opens to create it.
                gate = conversation.incoming["input.gate"]

                async def seed(message):
                    await gate(message)
                    await conversation.append(prefix)

                conversation.incoming["input.gate"] = seed
            timeout = .55 if case == "withdraw_and_cut" else v1_session.TOOL_WAIT
            with patch.object(v1_session, "TOOL_WAIT", timeout):
                return await run(conversation, chat_gone)

        options = ["--scenario", selected] if selected else []
        if consent:
            options.append("--allow-local-debug")
        with patch.object(v1_session.Conversation, "run", scripted):
            checker = await asyncio.create_subprocess_exec(
                sys.executable, "-B", str(package / "voice-check"), "--socket", listener.socket, *options,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            )
            try:
                output, _ = await asyncio.wait_for(checker.communicate(), 40)
            finally:
                if checker.returncode is None:
                    checker.kill()
                    await checker.wait()
        report = output.decode().strip()
        print(report)
        self.assertEqual(checker.returncode, 0 if consent or selected else 2, report)
        if not consent:
            self.assertIsNone(writer.worker, "the checker must never negotiate debug without consent")
            self.assertFalse((state / "logs").exists())


def admissions_for(cases):
    for case in cases:
        yield case.name
        if case.special in ("reset", "setup_deadline"):
            yield "minimal"
