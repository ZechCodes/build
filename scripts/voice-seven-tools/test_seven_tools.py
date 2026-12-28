"""The mode between a made-up EdgeIn and a bridge that keeps the real one's rules: `python -m unittest test_seven_tools`."""
import asyncio, json, unittest

import shared  # noqa: F401 (says where the kit is)
import seven_tools
from build_side import SEVEN

BUILD = [{"type": "function", "name": name, "description": "Build's own.", "parameters": {"type": "object"}} for name in (
    "get_context", "list_devices", "list_environments", "list_projects", "list_workspaces", "list_agents", "find_tasks", "status", "read_task",
    "recent_messages", "read_review", "list_requests", "navigate", "open_request", "send_instruction", "answer_request", "create_task", "submit_verdict")]
TASK = {"status": "looked_up", "total": 1, "rows": [{"id": "task-1111", "name": "Fix the gate", "number": 12}]}


class Bridge:
    """What the bridge requires of a call, and how it counts the replies that called something."""

    def __init__(self, tools): self.tools, self.turn, self.items, self.calls, self.got, self.dropped = tools, None, {}, {}, [], 0

    async def take(self, m):
        await asyncio.sleep(0)  # Sending gives others a chance to push in between.
        self.got.append(m)
        kind = m["type"]
        if kind == "response.created":
            assert self.turn is None, "a reply began within another"
            self.turn, self.called, self.used = (m["turn"], m["response"]["id"]), False, set()
        elif kind == "response.done":
            assert self.turn == (m["turn"], m["response"]["id"]) and not self.items
            assert all(i["type"] == "message" for i in m["response"]["output"])
            self.dropped += self.called and m["response"]["status"] == "completed"
            self.turn = None
        elif kind == "edgeinstant.function_calls.cancelled":
            assert 1 <= len(m["call_ids"]) <= 8 and self.turn is None
            self.dropped = max(0, self.dropped - 1)
        elif kind == "response.output_item.added" and m["item"]["type"] == "function_call":
            assert self.turn == (m["turn"], m["response_id"]) and m["item"]["name"] in self.tools and 1 <= m["output_index"] <= 32
            assert m["item"]["call_id"] not in self.calls and m["output_index"] not in self.used
            self.called = True
            self.used.add(m["output_index"])
            self.items[m["item"]["call_id"]] = (m["item"]["id"], m["item"]["name"], m["output_index"])
        elif kind == "response.function_call_arguments.done":
            assert self.items.pop(m["call_id"]) == (m["item_id"], m["name"], m["output_index"]) and len(m["arguments"].encode()) <= 4096
            self.calls[m["call_id"]] = (m["name"], json.loads(m["arguments"]))


class ModeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bridge, self.model, self.notes = Bridge({t["name"] for t in BUILD}), [], []
        async def to_model(m): self.model.append(m)
        self.mode = seven_tools.SevenTools(self.bridge.take, to_model, lambda event, **facts: self.notes.append((event, facts)))
        self.turn = 0
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "instructions": "Hi", "tools": BUILD, "tool_choice": "auto"}})
        self.model.clear()

    async def asyncTearDown(self): await self.mode.close()

    async def quiet(self):
        for _ in range(60): await asyncio.sleep(0)

    async def begin(self):
        self.turn += 1
        self.ids, self.items = {"turn": self.turn, "response_id": f"resp-{self.turn}"}, []
        await self.mode.from_model({"type": "response.created", "turn": self.turn, "response": {"id": f"resp-{self.turn}"}})

    async def call(self, tool, /, **arguments):
        n = len(self.items) + 1
        call = {"id": f"item-{self.turn}-{n}", "type": "function_call", "call_id": f"call-{self.turn}-{n}", "name": tool, "arguments": json.dumps(arguments)}
        self.items.append(call)
        ids = {**self.ids, "output_index": n}
        await self.mode.from_model({"type": "response.output_item.added", **ids, "item": call})
        await self.mode.from_model({"type": "response.function_call_arguments.done", **ids, "item_id": call["id"], **{k: call[k] for k in ("call_id", "name", "arguments")}})
        await self.mode.from_model({"type": "response.output_item.done", **ids, "item": call})
        await self.quiet()
        return call["call_id"]

    async def end(self, status="completed"):
        await self.mode.from_model({"type": "response.done", "turn": self.turn, "response": {"id": self.ids["response_id"], "status": status, "output": [{"type": "message"}, *self.items]}})
        await self.quiet()

    async def answer(self, result, call=None):
        call = call or list(self.bridge.calls)[-1]
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": call, "output": json.dumps(result)}})
        await self.quiet()

    def built(self): return list(self.bridge.calls.values())
    def told(self): return {m["item"]["call_id"]: json.loads(m["item"]["output"]) for m in self.model if m["type"] == "conversation.item.create"}
    def ended(self): return self.bridge.turn is None

    async def test_edgein_gets_the_seven_and_the_bridge_hears_its_own(self):
        await self.mode.from_app({"type": "session.update", "session": {"instructions": "Hi", "tools": BUILD, "tool_choice": "auto", "tool_timeout_seconds": 300}})
        sent = self.model[-1]["session"]
        self.assertEqual((sent["tools"], sent["tool_choice"], sent["tool_timeout_seconds"], sent["instructions"]), (SEVEN, "auto", 300, "Hi"))
        await self.mode.from_model({"type": "session.updated", "session": sent})
        self.assertEqual((self.bridge.got[-1]["session"]["tools"], self.bridge.got[-1]["session"]["tool_choice"]), (BUILD, "auto"))
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "instructions": "New"}})
        self.assertEqual(self.model[-1]["session"], {"type": "realtime", "instructions": "New"})

    async def test_only_what_build_offers_is_offered(self):
        some = [t for t in BUILD if t["name"] not in ("send_instruction", "list_requests")]
        await self.mode.from_app({"type": "session.update", "session": {"tools": some, "tool_choice": "auto"}})
        self.assertEqual({t["name"] for t in self.model[-1]["session"]["tools"]}, {t["name"] for t in SEVEN} - {"send_message"})
        await self.begin()
        call = await self.call("search", kind="request")
        self.assertEqual((self.built(), self.told()[call]["error"]), ([], "unavailable"))
        await self.mode.from_app({"type": "session.update", "session": {"tools": [], "tool_choice": "none"}})
        self.assertEqual((self.model[-1]["session"]["tools"], self.model[-1]["session"]["tool_choice"]), ([], "none"))

    async def test_everything_else_passes(self):
        for m in ({"type": "input_audio_buffer.append", "audio": "AAAA"}, {"type": "response.cancel"}, {"type": "conversation.item.truncate", "item_id": "x"},
                  {"type": "conversation.item.create", "item": {"type": "message", "role": "user"}}, {"type": "response.create"}):
            await self.mode.from_app(m)
            self.assertIs(self.model[-1], m)
        await self.begin()
        for m in ({"type": "response.output_audio.delta", "delta": "AAAA"}, {"type": "response.output_item.added", "item": {"type": "message"}}, {"type": "edgeinstant.decision"}):
            await self.mode.from_model(m)
            self.assertIs(self.bridge.got[-1], m)

    async def test_a_lookup_in_two_steps_happens_within_the_reply(self):
        await self.begin()
        call = await self.call("read", name="#12")
        await self.end()
        self.assertFalse(self.ended())
        await self.answer(TASK)
        self.assertEqual(self.built(), [("status", {"name": "#12"}), ("read_task", {"task": "task-1111"})])
        self.assertFalse(self.ended() or self.told())
        await self.answer({"status": "looked_up", "body": "It squeaks."})
        self.assertTrue(self.ended())
        self.assertEqual((list(self.told()), self.told()[call]["body"], self.bridge.dropped), ([call], "It squeaks.", 1))
        self.assertNotIn({"type": "response.create"}, self.model)

    async def test_a_change_lets_the_reply_end_while_the_user_decides(self):
        await self.begin()
        call = await self.call("send_message", agent="Mira", message="Water the garden")
        await self.end()
        self.assertTrue(self.ended())
        self.assertEqual((self.built(), self.told()), ([("send_instruction", {"agent": "Mira", "text": "Water the garden"})], {}))
        await self.answer({"status": "delivered"})
        self.assertEqual(self.told(), {call: {"status": "delivered"}})

    async def test_calls_of_one_reply_run_side_by_side(self):
        await self.begin()
        one, two = await self.call("search", kind="agent"), await self.call("search", kind="task")
        await self.end()
        first, second = self.bridge.calls
        await self.answer({"status": "looked_up", "total": 2}, second)
        self.assertEqual((list(self.told()), self.ended()), ([two], False))
        await self.answer({"status": "looked_up", "total": 1}, first)
        self.assertEqual((self.told()[one]["total"], self.told()[two]["total"], self.ended()), (1, 2, True))

    async def test_a_slow_lookup_does_not_keep_the_reply_open(self):
        seven_tools.LONGEST_HOLD, before = .01, seven_tools.LONGEST_HOLD
        self.addCleanup(setattr, seven_tools, "LONGEST_HOLD", before)
        await self.begin()
        call = await self.call("read", name="#12")
        await self.end()
        await asyncio.sleep(.03)
        self.assertTrue(self.ended())
        await self.answer(TASK)
        self.assertEqual((len(self.built()), self.told()[call]["rows"][0]["id"]), (1, "task-1111"))

    async def test_a_late_step_never_changes_anything(self):
        await self.begin()
        call = await self.call("submit_verdict", task="Fix the gate", verdict="approve")
        await self.end()
        await self.begin()
        await self.answer(TASK, "seven-1")
        self.assertEqual((self.built(), self.told()[call]["error"]), ([("status", {"name": "Fix the gate"})], "unavailable"))

    async def test_an_interruption_drops_the_calls_and_names_builds(self):
        await self.begin()
        call = await self.call("read", name="#12")
        await self.end()
        await self.mode.from_model({"type": "edgeinstant.function_calls.cancelled", **self.ids, "call_ids": [call], "reason": "user_speech"})
        self.assertEqual((self.bridge.got[-1]["call_ids"], self.bridge.got[-2]["type"], self.bridge.dropped), (["seven-1"], "response.done", 0))
        await self.answer(TASK, "seven-1")
        self.assertEqual((len(self.built()), self.told()), (1, {}))
        await self.begin()

    async def test_a_reply_that_is_cut_short_ends_with_its_calls(self):
        for status in ("cancelled", "failed"):
            await self.begin()
            await self.call("read", name="#12")
            await self.end(status)
            self.assertTrue(self.ended())
            await self.answer(TASK)
        self.assertEqual((len(self.built()), self.told(), self.bridge.dropped), (2, {}, 0))

    async def test_a_stop_ends_the_reply_first(self):
        await self.begin()
        await self.call("read", name="#12")
        await self.end()
        await self.mode.from_model({"type": "edgeinstant.playback.stop_requested", **self.ids})
        self.assertEqual([m["type"] for m in self.bridge.got[-2:]], ["response.done", "edgeinstant.playback.stop_requested"])

    async def test_a_call_that_never_reaches_build_keeps_both_counts_equal(self):
        await self.begin()
        one, two = await self.call("banana"), await self.call("send_message", message="Go")
        self.assertNotIn({"type": "response.create"}, self.model)
        await self.end()
        self.assertEqual((self.told()[one]["error"], self.told()[two]["error"], self.built(), self.bridge.dropped), ("invalid_arguments", "incomplete", [], 0))
        self.assertEqual(self.model.count({"type": "response.create"}), 1)
        await self.begin()
        await self.end()
        self.assertEqual(self.model.count({"type": "response.create"}), 1)

    async def test_a_cancelled_reply_unknown_to_build_is_not_mentioned(self):
        await self.begin()
        call = await self.call("banana")
        await self.end()
        await self.mode.from_model({"type": "edgeinstant.function_calls.cancelled", **self.ids, "call_ids": [call], "reason": "user_speech"})
        self.assertEqual(self.bridge.got[-1]["type"], "response.done")

    async def test_what_the_bridge_would_refuse_never_reaches_it(self):
        await self.begin()
        call = await self.call("send_message", agent="Mira", message="é" * 3000)
        self.assertEqual((self.built(), self.told()[call]["error"]), ([], "invalid_arguments"))
        for _ in range(40):
            await self.call("search", kind="agent")
            if len(self.bridge.calls) <= 32: await self.answer({"status": "looked_up", "total": 0})
        self.assertEqual(len(self.built()), 32)

    async def test_a_fault_is_told_and_the_conversation_goes_on(self):
        await self.begin()
        call = await self.call("search", kind="agent")
        await self.answer({"status": "looked_up", "rows": 5})
        self.assertEqual(self.told()[call]["error"], "failed")
        self.assertIn(("call_failed", {"tool": "search", "kind": "TypeError"}), self.notes)

    async def test_the_log_gets_no_words(self):
        await self.begin()
        await self.call("send_message", agent="Mira", message="Water the garden")
        await self.end()
        await self.answer({"error": "no_exact_match", "hint": "No agent Mira.", "choices": [{"id": "agent-1111", "name": "Mora"}]})
        self.assertRegex(repr(self.notes), r"^\[\('call', \{'tool': 'send_message', 'outcome': 'no_exact_match', 'seconds': [\d.e-]+\}\)\]$")

    async def test_closing_ends_everything(self):
        await self.begin()
        await self.call("read", name="#12")
        await self.end()
        await self.mode.close()
        self.assertFalse([t for t in asyncio.all_tasks() if t is not asyncio.current_task()])


if __name__ == "__main__":
    unittest.main()
