"""The Needle mode against stand-ins for the bridge, EdgeIn, Parakeet and Needle: `python -m unittest test_needle_mode`."""
import asyncio, base64, json, unittest

import shared  # noqa: F401 (says where the kit is)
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
    behind = 0

    def __init__(self): self.sound, self.chosen, self.held, self.nothing, self.asked, self.thinks = b"", {}, {}, set(), [], .01
    def listen(self, listener): self.listener = listener
    def leave(self): self.listener = None
    def hear(self, sound): self.sound += sound
    async def pick(self, text):
        self.asked.append(text)
        await asyncio.sleep(self.thinks)
        assert text in self.chosen or text in self.held or text in self.nothing, text  # A test that means other words proves nothing.
        return {"calls": self.chosen.get(text, []), "held": self.held.get(text, [])}


class NeedleModeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.before = {k: getattr(M, k) for k in ("PAUSE", "QUIET", "QUIET_WORDS", "PASSED_OVER", "LOOKUP", "STILL", "STILL_WORDS", "APART")}
        M.PAUSE, M.QUIET, M.QUIET_WORDS, M.PASSED_OVER, M.LOOKUP, M.STILL, M.STILL_WORDS = .15, .5, .7, 1.2, 1.5, .1, .35
        self.app, self.model, self.notes, self.answers = [], [], [], {}
        self.up, self.item, self.open_turn, self.last = 0, False, None, 0
        self.answering = []  # What EdgeIn makes of the next results
        self.pending, self.retired, self.takes = {}, 0, .02  # Build's calls in progress, the last turn cut short, and how long an answer takes.
        self.ears, self.mouth = Ears(), asyncio.Lock()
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
            self.assertGreater(m["turn"], self.retired)
            answer = self.answers.get(m["name"], {"rows": []})
            answer = answer(json.loads(m["arguments"])) if callable(answer) else answer
            self.pending[m["call_id"]] = m["turn"]
            if answer is not None: asyncio.get_running_loop().call_later(self.takes, lambda: asyncio.ensure_future(self.answer(m["call_id"], answer)))
        elif kind == "edgeinstant.playback.stop_requested":
            self.assertEqual(m["turn"], self.last)
            self.drop_calls(m["turn"])
        elif kind == "response.done":
            self.assertEqual(m["turn"], self.open_turn)
            self.open_turn = None
            if m["response"]["status"] == "cancelled": self.drop_calls(m["turn"])

    def drop_calls(self, through):
        """The bridge tells the page, but nobody else."""
        self.retired = through
        self.pending = {call: turn for call, turn in self.pending.items() if turn > through}

    async def answer(self, call_id, answer):
        if self.pending.pop(call_id, None) is None: return
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": call_id, "output": json.dumps(answer)}})

    # EdgeIn
    async def to_model(self, m):
        self.model.append(m)
        if m["type"] == "conversation.item.create": self.item = True
        if m["type"] == "response.create": asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.reply(self.next_answer())))

    def next_answer(self):
        if self.answering: return self.answering.pop(0)
        return "I'm not sure it was sent." if "not known" in " ".join(self.told()[-1:]) else "The answer."

    async def reply(self, words, last=.05, cut=None):
        """`cut`: seconds after which the user talks over it. 0 is before its first sound."""
        async with self.mouth: await self.one_reply(words, last, cut)  # EdgeIn finishes one before the next.

    async def one_reply(self, words, last, cut):
        self.up += 1
        ids = {"turn": self.up * 10, "response_id": f"resp-{self.up}"}
        await self.mode.from_model({"type": "response.created", "turn": ids["turn"], "response": {"id": ids["response_id"]}})
        await self.mode.from_model({"type": "response.output_item.added", **ids, "output_index": 0, "item": {"type": "message", "role": "assistant", "id": f"item-{self.up}"}})
        await self.mode.from_model({"type": "response.output_audio_transcript.delta", **ids, "delta": words, "text": words})
        if cut != 0: await self.mode.from_model({"type": "response.output_audio.delta", **ids, "delta": "AAAA"})
        await asyncio.sleep(last if cut is None else cut)
        if cut is not None:
            await self.mode.from_model({"type": "edgeinstant.playback.stop_requested", **ids, "reason": "yield"})
            return await self.mode.from_model({"type": "response.done", "turn": ids["turn"], "response": {"id": ids["response_id"], "status": "cancelled", "output": []}})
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
        await self.say("tell mira to stop")
        for _ in range(10): await self.mode.from_app(SILENCE)
        self.ears.listener("tell mira to stop now", False)
        await asyncio.sleep(1)
        self.assertEqual(self.called(), [])

    async def test_a_short_silence_between_words_is_not_muting(self):
        self.ears.chosen["Tell mira to stop."] = [call("send_message", agent="Mira", message="to stop")]
        self.answers["send_instruction"] = {"status": "queued"}
        for _ in range(5): await self.mode.from_app(SOUND)
        for _ in range(8): await self.mode.from_app(SILENCE)
        await self.say("tell mira to stop")
        await asyncio.sleep(1)
        self.assertEqual([name for name, _ in self.called()], ["send_instruction"])

    async def test_a_question_never_opens_a_page(self):
        self.ears.chosen["What is mira doing?"] = [call("open", name="mira")]
        await self.say("what is mira doing")
        await asyncio.sleep(.6)
        self.assertEqual([name for name, _ in self.called()], ["status"])

    async def test_a_list_needle_is_unsure_of_is_looked_up_and_can_be_asked_for_elsewhere(self):
        self.ears.held["Which tasks are in review?"] = [call("read", name="this project")]
        await self.say("which tests are in review")
        await asyncio.sleep(1)
        await self.say("and on workshop")
        await asyncio.sleep(1)
        self.assertEqual([name for name, _ in self.called()], ["find_tasks"] * 2)
        self.assertEqual([a.get("device") for _, a in self.called()], [None, "Workshop"])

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

    async def test_an_opened_page_is_mentioned_after_edgein_said_it_cant(self):
        self.ears.chosen["Open task 7."] = [call("open", name="7")]
        self.answers["navigate"] = {"status": "opened"}
        await self.say("open task seven", answer="I cannot open that directly.")
        await asyncio.sleep(1)
        self.assertEqual(self.told(), ['[Build] {"status":"opened"}'])

    async def test_edgein_is_stopped_when_it_says_it_cant_and_it_is_done(self):
        self.ears.chosen["Who is working?"] = [call("search", kind="agent", status="working")]
        async def say(answer):
            await self.mode.from_app(SOUND)
            self.ears.listener("who is working", True)
            await self.decide("answer")
            await self.reply(answer, last=.6)
        await say("Let me check.")
        self.assertEqual([m for m in self.model if m["type"] == "response.cancel"], [])
        await asyncio.sleep(.8)
        await say("I cannot see who is working.")
        self.assertEqual(len([m for m in self.model if m["type"] == "response.cancel"]), 1)

    async def test_who_is_working_is_about_agents(self):
        self.ears.chosen["Who is working on Workshop?"] = [call("search", kind="project", place="Workshop")]
        await self.say("who is working on workshop")
        await asyncio.sleep(1)
        self.assertEqual(self.called(), [("list_agents", {"status": "working", "device": "Workshop"})])

    async def test_asking_an_agent_is_a_message(self):
        self.ears.held["Ask mira to stop."] = [call("give_answer", name="mira", answer="stop")]
        self.answers["send_instruction"] = {"status": "sent"}
        await self.say("ask mira to stop")
        await asyncio.sleep(1)
        self.assertEqual(self.called(), [("send_instruction", {"agent": "mira", "text": "Ask mira to stop."})])

    async def test_a_message_asked_for_is_sent_and_another_question_is_not(self):
        self.ears.held["Send a message to mira."] = [call("send_message", agent="mira", message="")]
        self.ears.nothing = {"What is new?"}
        self.answers["send_instruction"] = {"status": "sent"}
        for then, sent in (("what is new", 0), ("do not merge anything until friday unless otto says", 1)):
            await self.say("send a message to mira", answer="One moment.")
            await asyncio.sleep(1)
            self.assertIn("message was left out", self.told()[-1])
            await self.say(then, answer="All right.")
            await asyncio.sleep(1)
            if not sent: self.assertEqual(self.called(), [])
        self.assertEqual(self.called(), [("send_instruction", {"agent": "mira", "text": "Do not merge anything until friday unless otto says."})])

    async def test_a_message_for_someone_unclear_is_asked_about(self):
        self.ears.held["Tell the shop one use the test cards."] = [call("send_message", agent="the shop", message="use the test cards")]
        self.answers["send_instruction"] = {"error": "no_exact_match", "choices": [{"id": "agent-1", "name": "Shop builder"}, {"id": "agent-2", "name": "Otto"}]}
        await self.say("tell the shop one use the test cards", answer="I am telling them.")
        await asyncio.sleep(1)
        self.assertEqual(len(self.told()), 1)
        self.assertIn("Shop builder", self.told()[0])

    async def test_a_short_answer_completes_the_question(self):
        self.ears.chosen["Tell the fixer to stop."] = [call("send_message", agent="the fixer", message="to stop")]
        self.answers["send_instruction"] = lambda g: {"status": "sent"} if g["agent"] == "agent-2" else {"error": "no_exact_match", "choices": [{"id": "agent-1", "name": "Mira"}, {"id": "agent-2", "name": "Otto"}]}
        await self.say("tell the fixer to stop")
        await asyncio.sleep(1)
        self.assertIn("Not done.", self.told()[0])
        self.assertIn("Otto", self.told()[0])
        await self.say("otto")
        await asyncio.sleep(1)
        self.assertEqual(self.called()[-1], ("send_instruction", {"agent": "agent-2", "text": "Tell the fixer to stop."}))

    async def test_small_talk_is_left_to_edgein(self):
        self.ears.held["Tell me a joke."] = [call("open", name="joke")]
        for words in ("how are you today", "by the way how are you today", "take your time", "tell me a joke", "thanks that's great"):
            await self.say(words, answer="Fine.")
            await asyncio.sleep(.8)
        self.assertEqual((self.called(), self.told()), ([], []))

    async def test_a_promise_without_an_action_is_put_right(self):
        self.ears.nothing = {"Frobnicate the whole thing."}
        await self.say("frobnicate the whole thing", answer="Let me check.")
        await asyncio.sleep(1.2)
        self.assertEqual(len(self.told()), 1)
        self.assertIn("Nothing was looked up", self.told()[0])

    async def test_a_promise_made_after_nothing_was_found_is_put_right_too(self):
        self.ears.nothing = {"Frobnicate the whole thing."}
        await self.mode.from_app(SOUND)
        self.ears.listener("frobnicate the whole thing", True)
        await self.decide("answer")
        await self.reply("Let me check.", last=1)
        await asyncio.sleep(.5)
        self.assertEqual(len(self.told()), 1)
        await self.say("thanks that's great", answer="One moment.")
        await asyncio.sleep(1)
        self.assertEqual(len(self.told()), 1)

    async def test_a_bare_sure_is_a_promise_too(self):
        self.ears.nothing = {"Do any of those have an agent working?"}
        await self.say("do any of those have an agent working", answer="Sure.")
        await asyncio.sleep(1.2)
        self.assertEqual(len(self.told()), 1)
        self.assertIn("Nothing was looked up", self.told()[0])

    async def test_a_result_that_only_got_a_sure_is_handed_over_once_more(self):
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        self.answering = ["Sure.", "Okay. One moment."]
        await self.say("what tasks are in review", answer="Sure.")
        await asyncio.sleep(1)
        self.assertEqual(len(self.told()), 2)
        self.assertIn("hasn't heard", self.told()[1])
        self.assertIn("Fix the gate", self.told()[1])
        self.assertEqual(len(self.called()), 1)

    async def test_a_result_is_not_handed_over_again_once_the_user_says_something_new(self):
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.ears.nothing = {"Tell me a joke."}
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        self.answering = ["Sure."]
        create = self.reply
        async def reply(words, last=.05):
            await create(words, last)
            if words == "Sure.": self.ears.listener("tell me a joke", True)
        self.reply = reply
        await self.say("what tasks are in review")
        await asyncio.sleep(1)
        self.assertEqual(len(self.told()), 1)

    def told_to_mira(self, answer=None):
        self.ears.chosen["Tell mira to stop."] = [call("send_message", agent="Mira", message="to stop")]
        self.answers["send_instruction"] = answer  # None: the question stays on screen.

    async def test_a_change_waits_until_edgein_has_finished_talking(self):
        self.told_to_mira({"status": "sent"})
        await self.mode.from_app(SOUND)
        self.ears.listener("tell mira to stop", True)
        await self.decide("answer")
        await self.reply("One moment.", last=1, cut=1)  # Longer than the quiet that a change waits for.
        self.assertEqual(self.called(), [])
        await asyncio.sleep(.5)
        self.assertEqual(len(self.called()), 1)
        self.assertIn("sent", self.told()[0])

    async def test_a_question_that_disappears_is_mentioned_and_never_asked_again_by_itself(self):
        self.told_to_mira()
        await self.say("tell mira to stop")
        await asyncio.sleep(.8)
        self.assertEqual(len(self.pending), 1)
        await self.reply("Take all the time you need.", cut=.1)
        self.assertEqual(self.pending, {})
        await asyncio.sleep(1)
        self.assertEqual(len(self.told()), 1)
        self.assertIn("not known whether the message was sent", self.told()[0])
        self.assertNotIn("Not done", self.told()[0])
        self.assertEqual(len(self.called()), 1)

    async def test_a_question_that_disappears_is_mentioned_after_the_answer_to_the_next_one(self):
        self.told_to_mira()
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        await self.say("tell mira to stop")
        await asyncio.sleep(.8)
        await self.reply("Take all the time you need.", cut=.1)
        await self.mode.from_app(SOUND)
        self.ears.listener("what tasks are in review", True)
        await self.decide("answer")
        await self.reply("Let me check.", last=.8)
        await asyncio.sleep(1)
        self.assertEqual(len(self.told()), 2)  # In one, EdgeIn says only the last.
        self.assertIn("Fix the gate", self.told()[0])
        self.assertNotIn("not known", self.told()[0])
        self.assertIn("not known whether the message was sent", self.told()[1])
        self.assertEqual([name for name, _ in self.called()], ["send_instruction", "find_tasks"])

    async def lose_the_question(self, then, taken=True, cut=0, own="Let me check."):
        """The question on screen goes away, and what EdgeIn says about it is cut short by `then`."""
        self.told_to_mira()
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.ears.nothing |= {"Tell me a joke.", "Take your time."}
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        create = self.reply
        async def reply(words, last=.05):
            self.reply = create
            await create(words, cut=cut)
            await self.mode.from_app(SOUND)
            self.ears.listener(then, True)
            if taken:
                await self.decide("answer")
                await create(own)
        await self.say("tell mira to stop")
        await asyncio.sleep(.8)
        await self.reply("I'm fine, thank you.", cut=.1)
        self.reply = reply
        await asyncio.sleep(4)

    def unsure(self): return ["not known whether the message was sent" in t for t in self.told()]

    async def test_that_it_may_not_have_been_sent_is_kept_until_it_is_said(self):
        await self.lose_the_question("what tasks are in review")
        self.assertEqual(self.unsure(), [True, False, True])  # After the answer to what they asked last.
        self.assertEqual([name for name, _ in self.called()], ["send_instruction", "find_tasks"])

    async def test_that_it_may_not_have_been_sent_is_kept_through_small_talk(self):
        await self.lose_the_question("tell me a joke", own="Here is one.")
        self.assertEqual(self.unsure(), [True, True])

    async def test_that_it_may_not_have_been_sent_is_said_after_never_mind_too(self):
        await self.lose_the_question("never mind", own="No problem.")
        self.assertEqual(self.unsure(), [True, True])
        self.assertEqual(len(self.called()), 1)

    async def test_that_it_may_not_have_been_sent_is_not_said_twice(self):
        await self.lose_the_question("tell me a joke", own="I'm not sure your message was sent. Mira's chat will show it.")
        self.assertEqual(self.unsure(), [True])

    async def test_that_it_may_not_have_been_sent_is_not_repeated_once_it_was_heard(self):
        heard, M.HEARD = M.HEARD, .1
        try: await self.lose_the_question("tell me a joke", cut=.3, own="Here is one.")
        finally: M.HEARD = heard
        self.assertEqual(self.unsure(), [True])

    async def test_nothing_is_said_while_the_user_who_cut_edgein_short_talks_on(self):
        M.PAUSE = .6
        self.told_to_mira()
        await self.say("tell mira to stop")
        await asyncio.sleep(1.2)
        await self.reply("Take all the time you need.", cut=.1)
        for _ in range(8):  # Parakeet's words are late.
            await self.mode.from_app(SOUND)
            await asyncio.sleep(.05)
        self.assertEqual(self.told(), [])
        await asyncio.sleep(1)
        self.assertEqual(self.unsure(), [True])

    async def test_that_it_may_not_have_been_sent_is_told_once_more_if_edgein_says_something_else(self):
        self.told_to_mira()
        self.answering = ["There is one task in review: Fix the gate.", "And that is all."]  # It can be one result behind.
        await self.say("tell mira to stop")
        await asyncio.sleep(.8)
        await self.reply("Take all the time you need.", cut=.1)
        await asyncio.sleep(1.5)
        self.assertEqual(["not known whether the message was sent" in t for t in self.told()], [True, True])
        self.assertEqual(len(self.called()), 1)

    async def test_a_question_that_disappears_with_the_users_own_stop_is_mentioned_too(self):
        self.told_to_mira()
        await self.say("tell mira to stop")
        await asyncio.sleep(.8)
        self.drop_calls(self.last)
        await self.mode.from_app({"type": "response.cancel"})
        await asyncio.sleep(.5)
        self.assertEqual(len(self.told()), 1)
        self.assertIn("not known whether the message was sent", self.told()[0])

    async def test_taking_it_back_while_a_change_waits_for_edgein_stops_it(self):
        for taken in (True, False):
            with self.subTest(taken=taken):
                self.told_to_mira({"status": "sent"})
                await self.mode.from_app(SOUND)
                self.ears.listener("tell mira to stop", True)
                await self.decide("answer")
                talking = asyncio.create_task(self.reply("One moment.", last=1.2))
                await asyncio.sleep(.8)
                self.assertEqual([d.change for d in self.mode.doings], [True])
                self.ears.listener("never mind", True)
                if taken: await self.decide("yield", True)
                await talking
                await asyncio.sleep(1)
                self.assertEqual((self.called(), self.told(), self.mode.doings), ([], [], []))

    async def test_another_request_does_not_stop_a_change_that_waits(self):
        self.told_to_mira({"status": "sent"})
        self.ears.chosen["Who is working?"] = [call("search", kind="agent", status="working")]
        await self.mode.from_app(SOUND)
        self.ears.listener("tell mira to stop", True)
        await self.decide("answer")
        talking = asyncio.create_task(self.reply("One moment.", last=1.2))
        await asyncio.sleep(.8)
        self.ears.listener("who is working", True)
        await self.decide("continue", True)
        await talking
        await self.decide("answer")
        await asyncio.sleep(1.5)
        self.assertEqual(sorted(name for name, _ in self.called()), ["list_agents", "send_instruction"])

    async def test_a_lookup_cut_short_is_made_again_but_not_once_it_is_taken_back(self):
        self.ears.chosen["Who is working?"] = [call("search", kind="agent", status="working")]
        self.ears.nothing.add("Take your time.")
        self.answers["list_agents"], self.takes = {"rows": [{"id": "agent-1", "name": "Mira"}], "total": 1}, .5
        for then, after, calls, told in (("take your time", .6, 2, 1), ("never mind", 0, 1, 0), ("never mind", .3, 2, 0)):
            with self.subTest(then=then, after=after):
                self.app.clear(), self.model.clear()
                await self.mode.from_app(SOUND)
                self.ears.listener("who is working", True)
                await self.decide("answer")
                await self.reply("Let me check. One moment.", cut=.4)
                await asyncio.sleep(after)
                self.ears.listener(then, True)
                await self.decide("answer")
                await self.reply("All right.")
                await asyncio.sleep(1.8)
                self.assertEqual((len(self.called()), len(self.told())), (calls, told))

    async def test_a_question_asked_just_as_a_lookup_ends_is_answered(self):
        """Within the time that a pause may be the middle of a sentence. Parakeet may or may not have marked an end."""
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.ears.chosen["What is mira doing?"] = [call("read", name="Mira")]
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        self.answers["status"] = {"status": "looked_up", "name": "Mira", "doing": "Paints the door"}
        self.ears.thinks = .3
        for ended in (True, False):
            with self.subTest(ended=ended):
                # Needle mostly goes by how a sentence begins.
                self.ears.chosen["What tasks are in review what is mira doing?"] = self.ears.chosen["What tasks are in review?" if ended else "What is mira doing?"]
                self.app.clear(), self.model.clear()
                await self.mode.from_app(SOUND)
                self.ears.listener("what tasks are in review", ended)
                await self.decide("answer")
                talking = asyncio.create_task(self.reply("Let me check.", last=.4))
                while not self.called(): await asyncio.sleep(.01)
                await asyncio.sleep(.05)
                await self.mode.from_app(SOUND)
                await self.decide("yield")
                self.ears.listener("what is mira doing" if ended else "what tasks are in review what is mira doing", True)
                await talking
                await asyncio.sleep(2)
                self.assertEqual([name for name, _ in self.called()][-1], "status")
                self.assertIn("Paints the door", self.told()[-1])

    async def test_silence_taken_for_a_mute_is_owned_up_to_once_sound_is_back(self):
        """Some microphones give exact silence after a sentence."""
        for back, told in ((SOUND, 1), (SILENCE, 0)):
            with self.subTest(told=told):
                self.model.clear()
                await self.mode.from_app(SOUND)
                self.ears.listener("tell mira to stop", False)
                for _ in range(10): await self.mode.from_app(SILENCE)
                await self.decide("answer")
                await self.reply("Let me check.")
                for _ in range(3): await self.mode.from_app(back)
                await asyncio.sleep(.8)
                self.assertEqual((len(self.told()), self.called()), (told, []))

    async def test_a_message_that_was_sent_is_said_in_plain_words(self):
        self.told_to_mira({"status": "queued", "sent_to": {"agent": "Mira"}})
        await self.say("tell mira to stop")
        await asyncio.sleep(1)
        self.assertIn("The message was sent.", self.told()[-1])

    async def cut_result(self, then, own="Thank you.", again=False):
        """A result whose reply is cut short, before its first sound, by something the user says. `again`: and once more."""
        self.ears.chosen["What tasks are in review?"] = [call("search", kind="task", status="in review")]
        self.ears.nothing.add("Take your time.")
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "title": "Fix the gate"}], "total": 1}
        create = self.reply
        async def reply(words, last=.05):
            self.reply = second if again else create
            await talked_over(words)
        async def second(words, last=.05):
            self.reply = create
            await talked_over(words)
        async def talked_over(words):
            self.ears.listener(then, True)
            await self.decide("answer")
            await create(words, cut=0)
            await create(own)
        await self.say("what tasks are in review")
        self.reply = reply
        await asyncio.sleep(3 if again else 2)

    async def test_a_result_cut_short_is_given_once_more(self):
        await self.cut_result("take your time")
        self.assertEqual(len(self.told()), 2)
        self.assertIn("Fix the gate", self.told()[1])
        self.assertEqual(len(self.called()), 1)

    async def test_a_result_cut_short_twice_is_not_given_a_third_time(self):
        await self.cut_result("take your time", again=True)
        self.assertEqual(len(self.told()), 2)

    async def test_a_result_cut_short_is_not_repeated_when_the_user_wants_something_else(self):
        self.ears.chosen["Open task 7."] = [call("open", name="7")]
        self.ears.nothing.add("Tell me a joke.")
        self.answers["navigate"] = {"status": "opened"}
        for then in ("never mind", "open task seven", "tell me a joke"):
            with self.subTest(then=then):
                self.model.clear()
                await self.cut_result(then)
                self.assertEqual(len(self.told()), 1)

    async def test_a_result_cut_short_is_not_repeated_when_edgein_said_it_anyway(self):
        await self.cut_result("take your time", own="Thanks. Fix the gate is in review.")
        self.assertEqual(len(self.told()), 1)

    async def test_a_stop_for_a_reply_that_the_bridge_has_left_behind_stays_here(self):
        self.told_to_mira()
        await self.say("tell mira to stop")
        await asyncio.sleep(.8)
        await self.mode.from_model({"type": "edgeinstant.playback.stop_requested", "turn": self.up * 10, "response_id": f"resp-{self.up}", "reason": "yield"})
        self.assertEqual((len(self.pending), self.kinds("edgeinstant.playback.stop_requested")), (1, []))

    async def test_an_interruption_ends_the_wait_for_a_lookup(self):
        self.ears.chosen["Who is working?"] = [call("search", kind="agent", status="working")]
        self.answers["list_agents"] = None
        await self.say("who is working")
        self.ears.listener("forget it", True)
        await self.decide("yield", True)
        await asyncio.sleep(.8)
        self.assertEqual(self.told(), [])
        self.assertEqual((self.mode.results, self.mode.doings), ({}, []))

    async def test_half_a_sentence_is_not_looked_up_while_the_user_talks_on(self):
        self.ears.chosen["Open task 212."] = [call("open", name="212")]
        self.answers["navigate"] = {"status": "opened"}
        M.STILL, M.STILL_WORDS = .5, 60
        await self.decide("answer")
        self.ears.listener("open task two hundred", True)
        for _ in range(14):
            await self.mode.from_app(SOUND)
            await asyncio.sleep(.05)
        self.ears.listener("and twelve", True)
        for _ in range(400):
            if self.called(): break
            await asyncio.sleep(.05)
        self.assertEqual(self.ears.asked, ["Open task 212."])
        self.assertEqual(self.called(), [("navigate", {"name": "212"})])

    async def test_what_was_passed_over_does_not_join_the_next_request(self):
        M.PASSED_OVER, M.APART = 9, .5
        self.ears.chosen.update({"Open task 7.": [call("open", name="7")], "Who is working?": [call("search", kind="agent", status="working")]})
        await self.say("open task seven", taken=False)
        await asyncio.sleep(.7)
        await self.say("who is working")
        await asyncio.sleep(.6)
        self.assertEqual([name for name, _ in self.called()], ["list_agents"])

    async def test_words_that_parakeet_repeats_are_used_once(self):
        self.ears.chosen.update({"Tell mira to stop.": [call("send_message", agent="Mira", message="to stop")], "Open task 7.": [call("open", name="7")]})
        self.answers.update(send_instruction={"status": "sent"}, navigate={"status": "opened"})
        await self.decide("answer")
        self.ears.listener("tell mira to stop", False)
        await asyncio.sleep(1)
        self.ears.listener("tell mira to stop", True)  # The end mark comes long after the words.
        await self.decide("answer")
        await asyncio.sleep(1)
        self.assertEqual([name for name, _ in self.called()], ["send_instruction"])
        self.ears.listener("open task", False)
        self.ears.listener("open task seven", True)
        await self.decide("answer")
        await asyncio.sleep(1)
        self.assertEqual([name for name, _ in self.called()], ["send_instruction", "navigate"])

    async def test_new_words_without_an_end_mark_are_a_new_request(self):
        M.APART, M.PASSED_OVER = .5, 9
        self.ears.chosen.update({"Open task 7.": [call("open", name="7")], "Who is working?": [call("search", kind="agent", status="working")]})
        self.ears.listener("open task seven", False)
        await asyncio.sleep(.7)
        self.ears.listener("open task seven who is", False)
        self.ears.listener("open task seven who is working", True)
        await self.decide("answer")
        await asyncio.sleep(.6)
        self.assertEqual([name for name, _ in self.called()], ["list_agents"])

    async def test_words_cut_by_muting_are_not_used_when_they_come_again(self):
        self.ears.chosen["Tell mira to stop now."] = [call("send_message", agent="Mira", message="to stop now")]
        await self.mode.from_app(SOUND)
        self.ears.listener("tell mira to stop", False)
        for _ in range(10): await self.mode.from_app(SILENCE)
        self.ears.listener("tell mira to stop now", False)
        await asyncio.sleep(1.2)
        self.ears.listener("tell mira to stop now", True)
        await self.decide("answer")
        await asyncio.sleep(1)
        self.assertEqual(self.called(), [])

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
    def test_what_only_acknowledges(self):
        for said in ("Sure.", "Okay.", "Let me check. One moment.", "Sure, one moment.", "Sure, let me check that for you."): self.assertTrue(M.W.ACKNOWLEDGES.match(said), said)
        for said in ("", "Sure. Two tasks are in review.", "Okay, it's sent.", "Let me know which one you mean.", "Done.", "Yes."): self.assertFalse(M.W.ACKNOWLEDGES.match(said), said)

    def test_what_says_that_it_is_not_sure(self):
        for said in ("I'm not sure your message was sent.", "I am not certain whether the task was filed.", "Two are in review. I don't know if your message went out."): self.assertRegex(said, W.SAYS_UNSURE)
        for said in ("I'm not sure which message was sent.", "The message was sent.", "I'm not sure what you mean."): self.assertNotRegex(said, W.SAYS_UNSURE)

    def test_figures_and_names(self):
        self.assertEqual(W.tidy("open task two hundred and twelve"), "Open task 212.")
        self.assertEqual(W.tidy("who is working on pear", ["Pear"]), "Who is working on Pear?")
        self.assertEqual(W.tidy("the one in review"), "The one in review.")
        self.assertEqual((W.tidy("have mira run the tests"), W.tidy("have the tests passed")), ("Have mira run the tests.", "Have the tests passed?"))

    def test_taking_back(self):
        for t in ("never mind", "tell mira to stop no wait", "forget it", "don't send it", "tell mira to stop. no, wait, don't."): self.assertRegex(t, W.TAKEN_BACK)
        for t in ("tell mira to stop", "tell mira to cancel that build", "stop the agent", "tell mira no, don't delete it yet"): self.assertNotRegex(t, W.TAKEN_BACK)


if __name__ == "__main__": unittest.main()
