"""python -m unittest test_talk"""

import time
import unittest

import talk
from talk import Typed


class Line:
    async def type(self, text):
        self.typed = text


class TypedTest(unittest.IsolatedAsyncioTestCase):
    async def ask(self, *, moved):
        asking, began = Typed(Line()), time.monotonic()
        if moved:
            asking.moved()
        await asking.ask(None, "Send ... this agent hello.")
        self.assertEqual(asking.line.typed, "Send this agent hello.")
        return time.monotonic() - began

    async def test_waits_after_a_page_opened_because_no_speech_says_when_the_request_began(self):
        self.addCleanup(setattr, talk, "MOVED_SECONDS", talk.MOVED_SECONDS)
        talk.MOVED_SECONDS = 0.2
        self.assertGreaterEqual(await self.ask(moved=True), 0.19)
        self.assertLess(await self.ask(moved=False), 0.1)

    def test_leaves_out_what_only_speech_can_try(self):
        asking = Typed(Line())
        self.assertTrue(asking.can({"turns": [{"say": "Hello.", "nothing": True}]}))
        self.assertFalse(asking.can({"turns": [{"say": "What's waiting?"}, {"say": "Say yes.", "answer": {}}]}))
        self.assertFalse(asking.can({"turns": [{"say": "List them.", "interrupt": "Stop."}]}))


if __name__ == "__main__":
    unittest.main()
