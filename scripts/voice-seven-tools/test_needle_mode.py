"""The Needle mode against stand-ins for the bridge, EdgeIn, Parakeet and Needle: `python -m unittest test_needle_mode`."""
import asyncio, base64, json, unittest

import needle_mode as M
import needle_words as W

MAP = {"devices": [{"name": "Workshop", "environments": [{"name": "Orchard", "projects": ["Pear"]}]}]}
TOOLS = ["list_devices", "list_environments", "list_projects", "list_workspaces", "list_agents", "find_tasks", "list_requests", "status", "read_task",
         "read_review", "recent_messages", "navigate", "open_request", "send_instruction", "create_task", "answer_request", "submit_verdict", "get_context"]
SOUND = {"type": "input_audio_buffer.append", "audio": base64.b64encode(b"\x00\x20" * 960).decode()}
SILENCE = {"type": "input_audio_buffer.append", "audio": base64.b64encode(bytes(1920)).decode()}


def call(name, /, **arguments): return {"name": name, "arguments": arguments}


class Ears:
    """Parakeet and Needle: says what the test tells it to."""

    def __init__(self): self.sound, self.chosen, self.held, self.nothing, self.asked = b"", {}, {}, set(), []
    def listen(self, listener): self.listener = listener
    def leave(self): self.listener = None
    def hear(self, sound): self.sound += sound
    async def pick(self, text):
        self.asked.append(text)
        await asyncio.sleep(.01)
        assert text in self.chosen or text in self.held or text in self.nothing, text  # A test that means other words proves nothing.
        return {"calls": self.chosen.get(text, []), "held": self.held.get(text, [])}


class NeedleModeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.before = {k: getattr(M, k) for k in ("PAUSE", "QUIET", "QUIET_WORDS", "PASSED_OVER", "CUT", "LOOKUP")}
        M.CUT = .01
        M.PAUSE, M.QUIET, M.QUIET_WORDS, M.PASSED_OVER, M.LOOKUP = .15, .5, .7, 1.2, 1.5
        self.app, self.model, self.notes, self.answers = [], [], [], {}
        self.up, self.item, self.open_turn, self.last = 0, False, None, 0
        self.ears = Ears()
        self.mode = M.NeedleMode(self.to_app, self.to_model, lambda event, **facts: self.notes.append((event, facts)), self.ears)
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "tools": [{"name": n} for n in TOOLS], "tool_choice": "auto"}})
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "instructions": "theirs\n" + json.dumps(MAP, separators=(",", ":"))}})

    async def asyncTearDown(self):
        await self.mode.close()
        for k, v in self.before.items(): setattr(M, k, v)
        self.assertIsNone(self.mode.failed)

    # The bridge: holds the order it insists on, and answers calls.
    async def to_app(self, m):
        self.app.append(m)
        kind = m["type"]
        if kind == "response.output_item.added" and m["item"]["type"] == "message":
            self.assertIsNone(self.open_turn)
            self.assertGreater(m["turn"], self.last)
            self.open_turn = self.last = m["turn"]
        elif kind == "response.function_call_arguments.done":
            self.assertEqual(m["turn"], self.open_turn)
            answer = self.answers.get(m["name"], {"rows": []})
            answer = answer(json.loads(m["arguments"])) if callable(answer) else answer
            if answer is not None: asyncio.get_running_loop().call_later(.02, lambda: asyncio.ensure_future(self.mode.from_app(
                {"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": m["call_id"], "output": json.dumps(answer)}})))
        elif kind == "response.done":
            self.assertEqual(m["turn"], self.open_turn)
            self.open_turn = None

    # EdgeIn
    async def to_model(self, m):
        self.model.append(m)
        if m["type"] == "conversation.item.create": self.item = True
        if m["type"] == "response.create": asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.reply("The answer.")))

    async def reply(self, words, last=.05):
        self.up += 1
        ids = {"turn": self.up * 10, "response_id": f"resp-{self.up}"}
        await self.mode.from_model({"type": "response.created", "turn": ids["turn"], "response": {"id": ids["response_id"]}})
        await self.mode.from_model({"type": "response.output_item.added", **ids, "output_index": 0, "item": {"type": "message", "role": "assistant", "id": f"item-{self.up}"}})
        await self.mode.from_model({"type": "response.output_audio_transcript.delta", **ids, "delta": words, "text": words})
        await self.mode.from_model({"type": "response.output_audio.delta", **ids, "delta": "AAAA"})
        await asyncio.sleep(last)
        await self.mode.from_model({"type": "response.done", "turn": ids["turn"], "response": {"id": ids["response_id"], "status": "completed", "output": []}})

    async def decide(self, action, playback=False): await self.mode.from_model({"type": "edgeinstant.decision", "action": action, "playback": playback, "waiting": False, "frame": 1})

    async def say(self, words, taken=True, answer="Let me check."):
        """The user says something, and EdgeIn takes it and says a few words."""
        await self.mode.from_app(SOUND)
        self.ears.listener(words, False)
        self.ears.listener(words, True)
        if taken:
            await self.decide("answer")
            await self.reply(answer)

    def told(self): return [m["item"]["content"][0]["text"] for m in self.model if m["type"] == "conversation.item.create"]
    def called(self): return [(m["name"], json.loads(m["arguments"])) for m in self.app if m["type"] == "response.function_call_arguments.done"]
    def kinds(self, kind): return [m for m in self.app if m["type"] == kind]

    async def test_edgein_gets_no_tools_and_the_bridge_hears_its_own_back(self):
        first, second = self.model
        self.assertEqual((first["session"]["tools"], first["session"]["tool_choice"]), ([], "none"))
        self.assertIn("[Build]", first["session"]["instructions"])
        self.assertTrue(second["session"]["instructions"].endswith(json.dumps(MAP, separators=(",", ":"))))
        await self.mode.from_model({"type": "session.updated", "session": {"tools": [], "tool_choice": "none", "instructions": "mine", "tool_timeout_seconds": 300}})
        s = self.app[-1]["session"]
        self.assertEqual((len(s["tools"]), s["tool_choice"], s["tool_timeout_seconds"]), (18, "auto", 300))
        self.assertTrue(s["instructions"].startswith("theirs"))

    async def test_a_lookup_is_said_once_edgein_is_done(self):
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        await self.say("what tasks are in review")
        await asyncio.sleep(.4)
        self.assertEqual(self.called(), [("find_tasks", {"status": "in review"})])
        self.assertEqual(len(self.told()), 1)
        self.assertIn("Fix the gate", self.told()[0])
        self.assertIsNone(self.mode.waits)
        self.assertIn("result_spoken", [n for n, _ in self.notes])

    async def test_a_message_waits_for_quiet_and_is_sent_once_with_all_that_was_said(self):
        self.ears.chosen["Tell mira fixer to stop."] = [call("send_message", agent="Mira", message="to stop")]
        self.ears.chosen["Tell mira fixer to stop after the tests."] = [call("send_message", agent="Mira", message="to stop after the tests")]
        def send(given):
            if given["agent"] == "Mira": return {"error": "no_exact_match", "choices": [{"id": "agent-1", "name": "Mira fixer"}, {"id": "agent-2", "name": "Mira"[:3] + "o"}]}
            return {"status": "sent"}
        self.answers["send_instruction"] = send
        await self.say("tell mira fixer to stop")
        await asyncio.sleep(.1)
        self.assertEqual(self.called(), [])
        await self.say("after the tests")
        await asyncio.sleep(1)
        self.assertEqual([g["agent"] for _, g in self.called()], ["Mira", "agent-1"])
        self.assertEqual(self.called()[1][1]["text"], "Tell mira fixer to stop after the tests.")
        self.assertIn("sent", self.told()[-1])

    async def test_a_message_is_sent_when_it_is_not_taken_back(self):
        self.ears.chosen["Tell mira to stop."] = [call("send_message", agent="Mira", message="to stop")]
        await self.say("tell mira to stop")
        await self.mode.from_app(SILENCE)  # Muted after the last word, not in the middle of it.
        self.answers["send_instruction"] = {"status": "sent"}
        await asyncio.sleep(1)
        self.assertEqual(self.called(), [("send_instruction", {"agent": "Mira", "text": "Tell mira to stop."})])

    async def test_taking_it_back_sends_nothing(self):
        self.ears.chosen["Tell mira to stop."] = [call("send_message", agent="Mira", message="to stop")]
        await self.say("tell mira to stop")
        await self.say("never mind")
        await asyncio.sleep(1)
        self.assertEqual((self.called(), self.told()), ([], []))

    async def test_muting_in_the_middle_of_a_word_drops_what_was_said(self):
        self.ears.chosen["Tell mira to stop."] = [call("send_message", agent="Mira", message="to stop")]
        M.CUT = .5
        await self.say("tell mira to stop")
        await self.mode.from_app(SILENCE)
        self.ears.listener("tell mira to stop now", False)
        await asyncio.sleep(1)
        self.assertEqual(self.called(), [])

    async def test_what_edgein_did_not_take_does_nothing_until_the_user_asks_for_an_answer(self):
        self.ears.chosen["Open task 7."] = [call("open", name="7")]
        self.answers["navigate"] = {"status": "opened"}
        await self.say("open task seven", taken=False)
        await asyncio.sleep(.3)
        await self.decide("ignore")
        await asyncio.sleep(.3)
        self.assertEqual(self.called(), [])
        for _ in range(3): await self.mode.from_app({"type": "response.create"})
        await asyncio.sleep(.6)
        self.assertEqual(self.called(), [("navigate", {"name": "7"})])
        self.assertEqual(sum(m["type"] == "response.create" for m in self.model), 1)

    async def test_an_opened_page_is_not_announced_and_the_bridge_stops_waiting(self):
        self.ears.chosen["Open task 7."] = [call("open", name="7")]
        self.answers["navigate"] = {"status": "opened"}
        await self.say("open task seven", answer="Opening it.")
        await asyncio.sleep(1)
        self.assertEqual(self.told(), [])
        stopped = self.kinds("edgeinstant.function_calls.cancelled")
        self.assertEqual(len(stopped), 0 if self.mode.waits is None and not stopped else 1)
        self.assertIsNone(self.mode.waits)

    async def test_a_short_answer_completes_the_question(self):
        self.ears.chosen["Tell the fixer to stop."] = [call("send_message", agent="the fixer", message="to stop")]
        self.answers["send_instruction"] = lambda g: {"status": "sent"} if g["agent"] == "agent-2" else {"error": "no_exact_match", "choices": [{"id": "agent-1", "name": "Mira"}, {"id": "agent-2", "name": "Otto"}]}
        await self.say("tell the fixer to stop")
        await asyncio.sleep(1)
        self.assertIn("no_exact_match", self.told()[0])
        await self.say("otto")
        await asyncio.sleep(1)
        self.assertEqual(self.called()[-1], ("send_instruction", {"agent": "agent-2", "text": "Tell the fixer to stop."}))

    async def test_small_talk_is_left_to_edgein(self):
        self.ears.held["Tell me a joke."] = [call("open", name="joke")]
        for words in ("how are you today", "tell me a joke", "thanks that's great"):
            await self.say(words, answer="Fine.")
            await asyncio.sleep(.8)
        self.assertEqual((self.called(), self.told()), ([], []))

    async def test_a_promise_without_an_action_is_put_right(self):
        self.ears.nothing = {"Frobnicate the whole thing."}
        await self.say("frobnicate the whole thing", answer="Let me check.")
        await asyncio.sleep(1.2)
        self.assertEqual(len(self.told()), 1)
        self.assertIn("Nothing was looked up", self.told()[0])

    async def test_an_interruption_ends_the_wait_for_a_lookup(self):
        self.ears.chosen["Who is working?"] = [call("search", kind="agent", status="working")]
        self.answers["list_agents"] = None
        await self.say("who is working")
        self.ears.listener("forget it", True)
        await self.decide("yield", True)
        await asyncio.sleep(.8)
        self.assertEqual(self.told(), [])
        self.assertEqual((self.mode.results, self.mode.doings), ({}, []))

    async def test_it_means_what_was_just_found(self):
        self.ears.chosen.update({"What tasks are in review?": [call("search", kind="task", status="in review")], "Open it.": [call("open", name="it")]})
        self.answers.update(find_tasks={"rows": [{"id": "task-1", "title": "Fix the gate"}]}, navigate={"status": "opened"})
        await self.say("what tasks are in review")
        await asyncio.sleep(.8)
        await self.say("open it")
        await asyncio.sleep(.5)
        self.assertEqual(self.called()[-1], ("navigate", {"name": "task-1"}))

    async def test_a_refused_reply_is_asked_for_again_and_the_bridge_never_hears_of_it(self):
        self.mode.ask("mine")
        self.mode.requested.clear()
        await self.mode.from_model({"type": "error", "error": {"code": "conversation_already_has_active_response"}})
        await asyncio.sleep(.2)
        self.assertEqual(self.kinds("error"), [])
        self.assertEqual(self.model[-1]["type"], "response.create")

    async def test_the_log_holds_no_words(self):
        await self.test_a_lookup_is_said_once_edgein_is_done()
        for _, facts in self.notes:
            for value in facts.values(): self.assertRegex(str(value), r"^[a-zA-Z0-9_.-]*$")
        self.assertNotIn("gate", json.dumps(self.notes))


class WordsTest(unittest.TestCase):
    def test_figures_and_names(self):
        self.assertEqual(W.tidy("open task two hundred and twelve"), "Open task 212.")
        self.assertEqual(W.tidy("who is working on pear", ["Pear"]), "Who is working on Pear?")
        self.assertEqual(W.tidy("the one in review"), "The one in review.")

    def test_taking_back(self):
        for t in ("never mind", "tell mira to stop no wait", "forget it", "don't send it"): self.assertRegex(t, W.TAKEN_BACK)
        for t in ("tell mira to stop", "tell mira to cancel that build", "stop the agent"): self.assertNotRegex(t, W.TAKEN_BACK)


if __name__ == "__main__": unittest.main()
