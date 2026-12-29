import asyncio, unittest
from unittest import mock

import line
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


class OwnCalls(Turns):
    """With a bridge that leaves the calls to this program."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.line.understood({"owns_calls": True})
        patch = mock.patch.object(line, "SETTLES", .1)
        patch.start()
        self.addCleanup(patch.stop)

    async def begin(self, change=True, **kwargs):
        call = asyncio.create_task(self.line.call("send_instruction", "{}", 5, change=change, **kwargs))
        while not self.line.waiting: await asyncio.sleep(0)
        await asyncio.sleep(.01)
        return call

    async def test_it_says_so_at_the_beginning(self):
        await self.line.begin()
        self.assertIs(self.sent[0]["session"]["build"]["owns_calls"], True)

    async def test_it_knows_which_of_its_calls_wait_for_the_user_once_the_app_tells(self):
        owner = object()
        call = await self.begin(owner=owner)
        self.assertIsNone(self.line.asked(owner))
        for approvals, asked in (([], False), (["dory-call-1"], True), (["dory-call-1", "dory-call-7"], True), (["dory-call-7"], False)):
            with self.subTest(approvals=approvals):
                self.line.approvals = approvals
                self.assertIs(self.line.asked(owner), asked)
        self.line.approvals = ["dory-call-1"]
        self.assertFalse(self.line.asked(object()))
        await self.answer()
        self.assertFalse(self.line.asked(owner))
        await call

    async def test_a_stopped_reply_leaves_the_calls_alone(self):
        for by_app in (True, False):
            with self.subTest(by_app=by_app):
                call = await self.begin()
                await self.line.play(bytes(3_840))
                await self.line.stop(by_app)
                self.assertEqual((self.sent[-1]["response"]["status"], call.done()), ("cancelled", False))
                await self.answer()
                self.assertEqual(await call, {"status": "looked_up"})

    async def test_a_turn_that_the_page_ended_answers_soon_or_never(self):
        call, other = await self.begin(), asyncio.create_task(self.line.call("send_instruction", "{}", 5, change=True))
        await asyncio.sleep(.01)
        self.line.settle("dory-says-2")
        self.assertIsNone(await other)
        self.assertFalse(call.done())
        call.cancel()


if __name__ == "__main__": unittest.main()
