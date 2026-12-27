"""python -m unittest test_standin"""

from pathlib import Path
import unittest

from aiohttp import ClientSession
from aiohttp.test_utils import unused_port

from cases import load_account
from standin import Standin

ACCOUNT = load_account(Path(__file__).with_name("account.yaml"))
TOOL = {"name": "list_agents", "parameters": {"properties": {"query": {}}}}


class StandinTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.standin = Standin(unused_port(), ACCOUNT)
        await self.standin.open()
        self.addAsyncCleanup(self.standin.close)
        client = ClientSession()
        self.addAsyncCleanup(client.close)
        self.socket = await client.ws_connect(self.standin.address + "/v1/realtime")
        self.addAsyncCleanup(self.socket.close)
        await self.socket.receive_json()

    async def configure(self, **session):
        await self.socket.send_json({"type": "session.update", "session": {"type": "realtime", **session}})
        return (await self.socket.receive_json())["session"]

    async def test_accepts_every_setting_the_bridge_checks(self):
        settings = {"tools": [TOOL], "tool_choice": "auto", "max_tool_result_tokens": 4096, "tool_timeout_seconds": 20}
        self.assertLessEqual(settings.items(), (await self.configure(**settings)).items())

    async def test_new_instructions_leave_the_tools_as_they_were(self):
        await self.configure(tools=[TOOL], instructions="first")
        session = await self.configure(instructions="second")
        self.assertEqual((session["tools"], session["instructions"]), ([TOOL], "second"))
        self.standin.turn = {"facts": ["Goblin"]}
        await self.socket.send_json({"type": "response.create"})
        added = [await self.socket.receive_json() for _ in range(3)][-1]
        self.assertEqual(added["name"], "list_agents")

    async def use_tools(self, *names):
        """Offers these tools, asks, and answers each call. Returns the names called."""
        await self.configure(tools=[{"name": name, "parameters": {"properties": {}}} for name in names])
        await self.socket.send_json({"type": "response.create"})
        called, said = [], False
        while True:
            event = await self.socket.receive_json(timeout=5)
            said = said or event["type"] == "response.output_audio_transcript.done"
            if said and event["type"] == "response.done":
                return called
            if event["type"] == "response.function_call_arguments.done":
                called.append(event["name"])
                await self.socket.send_json({"type": "conversation.item.create", "item": {
                    "type": "function_call_output", "call_id": event["call_id"], "output": '{"rows": []}'}})

    async def test_hears_what_is_waiting_because_only_a_request_that_was_read_out_can_be_answered(self):
        self.standin.turn = {"facts": ["logo"]}
        self.assertEqual(await self.use_tools("list_agents", "list_requests"), ["list_agents", "list_requests"])
        self.assertEqual(await self.use_tools("list_agents"), ["list_agents"])


if __name__ == "__main__":
    unittest.main()
