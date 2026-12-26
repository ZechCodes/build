import asyncio, unittest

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
