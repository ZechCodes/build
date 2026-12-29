# SPDX-License-Identifier: Apache-2.0
import asyncio
import base64
import unittest

from session import MAX_UTTERANCE, Session

PCM = b"\x00\x20" * 960
TOOL = {
    "type": "function",
    "name": "create_task",
    "description": "File a task.",
    "parameters": {
        "type": "object",
        "properties": {"title": {"type": "string"}},
        "required": ["title"],
        "additionalProperties": False,
    },
}


class Script:
    def __init__(self):
        self.heard = []
        self.requests = []
        self.replies = [{"content": "A reply."}]
        self.said = []

    def endpoint(self, _samples):
        return False

    async def recognize(self, pcm):
        self.heard.append(pcm)
        return "A request."

    async def chat(self, messages, tools):
        self.requests.append((list(messages), tools))
        return self.replies.pop(0)

    async def speak(self, text):
        self.said.append(text)
        return PCM


class Example(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.script = Script()
        self.events = []
        self.session = Session(self.send, self.script, [TOOL], context_allowed=True)
        self.offset = 0

    async def asyncTearDown(self):
        await self.session.close()

    async def send(self, event):
        self.events.append(event)

    async def event(self, kind, **fields):
        await self.session.receive({"type": kind, **fields})

    async def block(self, pcm=PCM):
        await self.event(
            "input_audio_buffer.append",
            start=self.offset,
            audio=base64.b64encode(pcm).decode("ascii"),
        )
        self.offset += 960

    async def utterance(self):
        await self.event("input.gate", open=True)
        await self.block()
        await self.event("input.gate", open=False)
        await self.session.job

    async def test_gap_discards_both_sides_and_next_press_can_finish_while_muted(self):
        await self.event("input.gate", open=True)
        await self.block()
        await self.event("input.gap", at=960)
        await self.block()
        await self.event("input.gate", open=False)
        self.assertEqual(self.script.heard, [])
        await self.utterance()
        self.assertEqual(self.script.heard, [PCM])
        self.assertEqual(
            [e["type"] for e in self.events],
            [
                "response.created",
                "response.output_audio.delta",
                "response.done",
            ],
        )
        self.assertEqual(self.events[-1]["status"], "completed")

    async def make_call(self):
        self.script.replies = [
            {
                "content": None,
                "tool_calls": [
                    {
                        "id": "model-1",
                        "type": "function",
                        "function": {
                            "name": "create_task",
                            "arguments": '{"title":"Sample"}',
                        },
                    },
                ],
            },
            {"content": "The request was declined."},
        ]
        await self.utterance()
        return self.events[1]["call_id"]

    async def result(self, call_id):
        await self.event(
            "conversation.item.create",
            item={
                "type": "function_call_output",
                "call_id": call_id,
                "output": '{"error":"declined"}',
            },
        )

    async def test_cut_keeps_accepted_call_and_model_gets_actual_result_once(self):
        await self.event(
            "session.context",
            devices=[{"name": "Sample", "environments": []}],
            complete=True,
        )
        call_id = await self.make_call()
        await self.event("conversation.item.truncate", turn=1, played_samples=0)
        await self.result(call_id)
        await self.session.job
        await self.result(call_id)
        self.assertEqual(len(self.script.requests), 2)
        self.assertEqual(self.script.requests[0][1], [TOOL])
        messages, tools = self.script.requests[-1]
        self.assertIn("Sample", messages[1]["content"])
        self.assertEqual(tools, [])
        self.assertEqual(
            messages[-1],
            {
                "role": "tool",
                "tool_call_id": "model-1",
                "content": '{"error":"declined"}',
            },
        )
        self.assertEqual(self.script.said, ["The request was declined."])

    async def test_late_cancel_for_first_round_leaves_the_new_turn_playing(self):
        call_id = await self.make_call()
        await self.result(call_id)
        await asyncio.sleep(0)
        self.assertEqual(self.events[-1]["turn"], 2)
        await self.event("response.cancel", turn=1)
        if self.session.job is not None:
            await self.session.job
        self.assertEqual(
            self.events[-1],
            {
                "type": "response.done",
                "turn": 2,
                "status": "completed",
            },
        )

    async def test_cancel_retires_silent_tool_wait(self):
        call_id = await self.make_call()
        await self.event("response.cancel", turn=1)
        await self.result(call_id)
        await asyncio.sleep(0)
        self.assertEqual(len(self.script.requests), 1)
        self.assertEqual(self.script.said, [])

    async def test_release_of_hold_accepts_fresh_input_in_the_same_gate(self):
        call_id = await self.make_call()
        self.script.replies = [{"content": "Reply to the new request."}]
        await self.event("input.gate", open=True)
        await self.block(b"\x00\x10" * 960)
        await self.event("session.hold", held=True)
        await self.block(b"\x00\x30" * 960)
        await self.event("session.hold", held=False)
        await self.result(call_id)
        self.assertIsNone(self.session.job)
        await self.block()
        await self.event("input.gate", open=False)
        if self.session.job:
            await self.session.job
        self.assertEqual(self.script.heard, [PCM, PCM])
        self.assertEqual(len(self.script.requests), 2)
        self.assertEqual(self.script.said, ["Reply to the new request."])

    async def test_hold_release_keeps_gap_invalidated_until_the_gate_reopens(self):
        await self.event("input.gate", open=True)
        await self.block()
        await self.event("input.gap", at=self.offset)
        await self.event("session.hold", held=True)
        await self.block()
        await self.event("session.hold", held=False)
        await self.block()
        await self.event("input.gate", open=False)
        self.assertIsNone(self.session.job)
        self.assertEqual(self.script.heard, [])
        await self.utterance()
        self.assertEqual(self.script.heard, [PCM])

    async def test_hold_release_does_not_reset_an_overlong_segment(self):
        await self.event("input.gate", open=True)
        for _ in range(MAX_UTTERANCE // len(PCM) + 1):
            await self.block()
        await self.event("session.hold", held=True)
        await self.event("session.hold", held=False)
        await self.block()
        await self.event("input.gate", open=False)
        self.assertIsNone(self.session.job)
        self.assertEqual(self.script.heard, [])
        await self.utterance()
        self.assertEqual(self.script.heard, [PCM])


if __name__ == "__main__":
    unittest.main()
