import asyncio, unittest
from unittest import mock

import line
from dory_memory import Call
from dory_mode import Request
from line import Line


class Turns(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.sent = []
        self.line = Line(self.send)

    async def send(self, message): self.sent.append(message)
    def kinds(self): return [(m["type"].rpartition(".")[2], m["turn"]) for m in self.sent if m["type"].startswith("response.")]

    async def answer(self):
        while not self.line.waiting: await asyncio.sleep(0)
        for call in list(self.line.waiting): self.line.answered({"call_id": call, "output": '{"status": "looked_up"}'})

    async def test_a_call_waits_until_the_bridge_knows_that_the_stopped_reply_has_ended(self):
        await self.line.play(bytes(3_840))
        told = self.line.stop(by_app=True)
        call = asyncio.create_task(self.line.call("get_context", "{}", 1))
        await asyncio.sleep(.02)
        self.assertEqual(self.kinds(), [("added", 1), ("delta", 1)])
        await told
        await self.answer()
        self.assertEqual(await call, {"status": "looked_up"})
        self.assertEqual(self.kinds()[2:], [("done", 1), ("added", 2), ("added", 2), ("done", 2), ("done", 2)])

    async def test_a_call_after_a_whole_reply_does_not_wait(self):
        await self.line.play(bytes(3_840))
        await self.line.finish()
        call = asyncio.create_task(self.line.call("get_context", "{}", 1))
        await self.answer()
        self.assertEqual(await call, {"status": "looked_up"})


class Owner(Call):
    def __init__(self): super().__init__("send", "send_message", {}, Request(), None)


class OwnCalls(Turns):
    """With a bridge that leaves the calls to this program."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.line.understood({"owns_calls": True})
        patch = mock.patch.object(line, "SETTLES", .1)
        patch.start()
        self.addCleanup(patch.stop)
        self.owner = Owner()

    async def begin(self, change=True):
        call = asyncio.create_task(self.line.call("send_instruction", "{}", 5, change=change, owner=self.owner))
        while not self.line.waiting: await asyncio.sleep(0)
        await asyncio.sleep(.01)
        return call

    def cancelled(self): return [m["call_ids"] for m in self.sent if m["type"] == "edgeinstant.function_calls.cancelled"]

    async def test_it_says_so_at_the_beginning(self):
        await self.line.begin()
        self.assertIs(self.sent[0]["session"]["build"]["owns_calls"], True)

    async def test_a_stopped_reply_leaves_the_calls_alone(self):
        for by_app in (True, False):
            with self.subTest(by_app=by_app):
                call = await self.begin()
                await self.line.play(bytes(3_840))
                await self.line.stop(by_app)
                self.assertEqual((self.sent[-1]["response"]["status"], call.done()), ("cancelled", False))
                await self.answer()
                self.assertEqual(await call, {"status": "looked_up"})

    async def test_what_is_withdrawn_ends_as_the_page_says(self):
        call = await self.begin()
        await self.line.withdraw(self.owner)
        self.assertEqual(self.cancelled(), [["dory-call-1"]])
        await self.answer()
        self.assertEqual(await call, {"status": "looked_up"})

    async def test_without_an_answer_nobody_knows_how_it_ended(self):
        call = await self.begin()
        await self.line.withdraw(self.owner)
        self.assertIsNone(await call)

    async def test_it_is_withdrawn_once(self):
        call = await self.begin()
        await self.line.withdraw(self.owner)
        await self.line.withdraw(self.owner)
        self.assertEqual(len(self.cancelled()), 1)
        call.cancel()

    async def test_what_was_withdrawn_before_it_was_called_is_never_called(self):
        await self.line.play(bytes(3_840))
        call = asyncio.create_task(self.line.call("send_instruction", "{}", 5, change=True, owner=self.owner))
        await asyncio.sleep(.01)
        await self.line.withdraw(self.owner)
        await self.line.finish()
        self.assertEqual(await call, {"error": "interrupted"})
        self.assertFalse([m for m in self.sent if "function_call" in m["type"]])

    async def test_a_turn_that_the_page_ended_answers_soon_or_never(self):
        call, other = await self.begin(), asyncio.create_task(self.line.call("send_instruction", "{}", 5, change=True))
        await asyncio.sleep(.01)
        self.line.settle("dory-says-2")
        self.assertIsNone(await other)
        self.assertFalse(call.done())
        call.cancel()


if __name__ == "__main__": unittest.main()
