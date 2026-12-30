"""What the program does with what Dory writes: `python -m unittest test_plain_mode`. Sound, turns and calls; what Dory says and calls is up to Dory."""
import asyncio, base64, time, unittest, unittest.mock

from dataclasses import replace

import on_screen
import plain_mode as M
import stand_ins
from prompts import PLAIN
from stand_ins import TOOLS, tone

SENT = {"status": "delivered"}
CREW = [{"id": f"agent-{n}", "name": name, "project": "Pear", "device": "Workshop", "status": "working"} for n, name in enumerate(("Paper Mill", "Mossy Lane", "Pip"), 1)]


class Talk(stand_ins.Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers |= {"list_agents": {"rows": CREW, "total": 3}, "send_instruction": SENT}

    def result(self): return "\n".join(m["content"] for m in self.helpers.read[-1][1 + len(PLAIN.shown):] if m["content"].startswith("[Result"))
    def sent(self): return [arguments for name, arguments in self.called() if name == "send_instruction"]


class Turns(Talk):
    async def test_what_dory_writes_is_said_as_it_wrote_it(self):
        self.replies["yourself"] = [["I'm the voice ", "of Build. I can", " open pages. "]]
        await self.ask("Tell me about yourself.")
        self.assertEqual(self.helpers.spoken, ["I'm the voice of Build.", "I can open pages."])
        self.assertEqual(len(self.sounds()), 1)

    async def test_nothing_it_says_is_checked(self):
        for words, reply in (("Send it.", "I've sent it."), ("Look it up.", "I'll look that up."), ("Find the red one.", "I can't do that."), ("Open 31.", "It's open."), ("Tell her.", "What is the agent ID?")):
            self.replies[words] = reply
            await self.ask(words)
            self.assertEqual(self.helpers.spoken[-1], reply)
        self.assertEqual((self.called(), len(self.helpers.read)), ([], 5))

    async def test_dory_reads_the_words_as_they_were_recognised_with_the_screen_and_the_agents(self):
        self.answers["get_context"] = {**stand_ins.NOTHING_OPEN, "agent": {"id": "agent-3", "name": "Pip", "project": "Pear"}, "chat_panel": {"agent": "Pip"}}
        self.replies |= {"paper mail": "Fine.", "again": "Fine."}
        await self.ask("Ask paper mail.")
        await self.ask("And again.")
        first, second = (read[-1]["content"] for read in self.helpers.read)
        self.assertIn("[The user's 3 agents: Paper Mill, Mossy Lane, Pip.]\n", first)
        self.assertTrue(first.endswith("\nAsk paper mail."), first)
        self.assertNotIn("agents:", second)

    async def test_dory_is_told_which_words_were_unclear(self):
        self.replies |= {"Not sure": "Task 202?", "Yes": "Fine."}
        await self.ask("Open task two hundred and two.", scores=[1, 1, .3, .3, .3, .3])
        self.assertTrue(self.last_read().endswith('\n[Not sure about: "202."]\nOpen task 202.'), self.last_read())
        await self.ask("Yes open it.", scores=[1, 1, 1])
        self.assertTrue(self.last_read().endswith("Yes open it."))
        self.assertNotIn("Not sure", self.last_read())

    async def test_dory_gets_numbers_and_file_names_as_people_write_them(self):
        self.replies |= {"316": "Fine.", "index.rs": "Fine."}
        await self.ask("Open task three sixteen.")
        self.assertTrue(self.last_read().endswith("Open task 316."), self.last_read())
        await self.ask("Now look at index dot rs in it.")
        self.assertTrue(self.last_read().endswith("Now look at index.rs in it."), self.last_read())
        self.assertEqual([(facts["heard"], facts["text"]) for event, facts in self.kept if event == "heard"][0], ("Open task three sixteen.", "Open task 316."))
        self.assertEqual([(facts["words"], facts["ours"]) for event, facts in self.notes if event == "request"], [(4, 0), (8, 0)])

    async def test_a_number_that_goes_on_is_one_number(self):
        self.replies |= {"300": "Three hundred?", "316": "Fine."}
        await self.hear("Open task three hundred", True)
        await self.until(lambda: self.count("request") == 1)
        await self.hear("Open task three hundred sixteen", True)
        await self.until(lambda: self.count("request") == 2)
        await self.until(lambda: self.helpers.read and self.last_read().endswith("Open task 316"))

    async def test_an_agents_name_keeps_its_number_in_words(self):
        self.answers["list_agents"] = {"rows": [{**CREW[0], "name": "Studio Nineteen"}], "total": 1}
        self.replies |= {"hello": "Hello.", "nineteen": "Fine."}
        await self.ask("hello")
        await self.ask("Ask studio nineteen about task nineteen.")
        self.assertTrue(self.last_read().endswith("Ask studio nineteen about task 19."), self.last_read())

    async def test_the_transcript_keeps_them_and_the_log_only_their_number(self):
        self.replies |= {"Mira": "Fine.", "Thanks": "Any time."}
        await self.ask("Open Mira and Pip.", scores=[1, .2, 1, .1])
        await self.ask("Thanks a lot.", scores=[1, 1, 1])
        self.assertEqual([facts["unclear"] for event, facts in self.kept if event == "heard"], [["Mira", "Pip."], None])
        self.assertEqual([facts["unclear"] for event, facts in self.notes if event == "request"], [2, 0])

    async def test_unclear_words_that_were_our_own_voice_are_not_told(self):
        self.replies |= {"Mira": "Fine."}
        with unittest.mock.patch.object(self.mode.echo, "without", return_value="open Mira now"):
            await self.ask("here are your tasks open Mira now", scores=[.1] * 4 + [1] * 3)
        self.assertNotIn("Not sure", self.last_read())

    async def test_more_words_replace_the_request(self):
        self.replies |= {"in review on Attic": "None.", "in review": "Two tasks."}
        await self.hear("Which tasks are in review")
        await self.until(lambda: self.helpers.read)
        await self.hear("Which tasks are in review on Attic?", True)
        await self.until(lambda: self.count("answered") == 2)
        self.assertEqual([saying.text for saying in self.mode.voice.lately], ["None."])
        self.assertNotIn("Two tasks", self.remembered())

    async def test_a_dash_says_nothing(self):
        self.replies["Dinner"] = "-"
        await self.ask("Dinner is ready, love.")
        self.assertEqual((self.helpers.spoken, self.count("answered")), ([], 1))

    async def test_what_got_a_dash_is_no_part_of_the_next_request(self):
        self.replies |= {"Dinner": "-", "Open": "It's open."}
        await self.ask("Dinner is ready, love.")
        await self.ask("Open the first one.")
        self.assertTrue(self.last_read().endswith("[Screen unchanged]\nOpen the first one."), self.last_read())
        self.assertIn("Dinner is ready, love.\n-\n", self.remembered())
        self.assertEqual(self.helpers.spoken, ["It's open."])

    async def test_hums_are_not_requests_but_answer_a_question(self):
        await self.hear("Mm-hm.", True)
        await asyncio.sleep(.2)
        self.assertEqual(self.helpers.read, [])
        self.mode.hearing.on_words("", True)
        self.replies |= {"garden gnome": "Do you mean Garden Gate?", "Yes": "Fine."}
        await self.ask("Look at garden gnome.")
        await self.ask("Yes.")
        self.assertEqual(self.helpers.spoken[-1], "Fine.")

    async def test_an_update_is_told_when_it_is_quiet(self):
        self.replies["Pip is done"] = "Pip is done."
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "message", "content": [{"type": "input_text", "text": "Pip is done"}]}})
        await self.mode.from_app({"type": "response.create"})
        await self.until(lambda: self.count("answered"))
        self.assertEqual(self.helpers.spoken, ["Pip is done."])

    async def test_a_helper_that_ends_ends_the_conversation(self):
        self.expect_end = True
        self.helpers.up = False
        with self.assertRaises(RuntimeError): await self.running


class Looks(Talk):
    """What is on screen is asked at the first words, and again at the end if that was a while ago."""

    def run(self, result=None):
        # Keep speech and lookup timing on a fresh clock for each event loop.
        with stand_ins.in_a_moment():
            return super().run(result)
    A, B = ({"id": f"task-{n}", "name": name, "number": n} for n, name in ((1, "Pick the logo"), (7, "Fix the gate")))

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.replies["logo"] = "Fine."
        self.open(self.A)
        patch = unittest.mock.patch.object(on_screen, "OLD", .2)
        patch.start()
        self.addCleanup(patch.stop)

    def open(self, task): self.answers["get_context"] = {**stand_ins.NOTHING_OPEN, "task": task}
    def looks(self): return [name for name, _ in self.fetched()].count("get_context")

    async def say(self, pause):
        """Another task is opened before the last words."""
        await self.hear("Move the")
        await self.until(lambda: self.count("screen"))
        self.open(self.B)
        words, until = "Move the", time.monotonic() + pause
        while time.monotonic() < until:
            await self.hear(words := f"{words} very")
            await asyncio.sleep(.005)
        await self.ask(f"{words} old logo.")

    async def test_a_change_after_the_first_words_is_told(self):
        await self.say(pause=.4)
        self.assertEqual(self.looks(), 2)
        self.assertIn('task #1 "Pick the logo" when the user began to speak; task #7 "Fix the gate" was opened while they spoke', self.last_read())
        self.assertEqual([name for name, _ in self.fetched()].count("list_agents"), 1)

    async def test_a_new_answer_is_not_asked_for_again(self):
        await self.say(pause=0)
        self.assertEqual(self.looks(), 1)
        self.assertIn('task #1 "Pick the logo"', self.last_read())

    async def test_after_a_failed_first_look_there_is_one_at_the_end(self):
        """The app says "stale" if the page changes while it is looking."""
        self.answers["get_context"] = {"error": "stale"}
        await self.say(pause=.4)
        self.assertEqual(self.looks(), on_screen.TRIES + 1)
        self.assertIn('On screen: task #7 "Fix the gate"', self.last_read())
        self.assertEqual([name for name, _ in self.fetched()].count("list_agents"), 1)

    async def test_dory_is_told_that_the_screen_could_not_be_read(self):
        self.answers["get_context"] = {"error": "stale"}
        await self.hear("Move the")
        await self.until(lambda: self.count("screen"))
        await self.ask("Move the logo.")
        self.assertIn("[On screen: couldn't be read just now.]\nMove the logo.", self.last_read())

    async def test_a_late_second_answer_is_not_waited_for(self):
        with unittest.mock.patch.object(on_screen, "WAIT", .05):
            await self.hear("Move the")
            await self.until(lambda: self.count("screen"))
            self.answers["get_context"] = None   # It never comes.
            await asyncio.sleep(.3)
            await self.ask("Move the logo.")
        self.assertIn('task #1 "Pick the logo"', self.last_read())
        self.assertLess(self.facts("answered")[-1]["waited"], .15)



class FurtherAway(Talk):
    """A television, or the user from across the room. Dory is told, and nothing else comes of it."""
    USER, QUIETER, FAR = .2, .1, .03

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.replies |= {"tasks": "Two tasks.", "Open": "It's open.", "weather": "-"}

    async def says(self, loudness, words):
        for block in tone(loudness, .4) + tone(.001, .2): await self.mode.from_app({"type": "input_audio_buffer.append", "audio": base64.b64encode(block).decode()})
        await self.ask(words)

    async def known(self):
        for words in ("Which tasks are there?", "Which tasks are done?", "Which tasks are mine?"): await self.says(self.USER, words)

    def marks(self): return [facts["far"] for facts in self.facts("request")]

    async def test_dory_is_told_that_words_came_from_further_away(self):
        await self.known()
        await self.says(self.FAR, "And now the weather for the north.")
        self.assertTrue(self.last_read().endswith(f"\n{M.FAR}And now the weather for the north."), self.last_read())
        self.assertEqual(self.marks(), [False, False, False, True])

    async def test_the_user_is_not_marked_for_talking_a_bit_more_quietly_or_louder(self):
        await self.known()
        await self.says(self.QUIETER, "Open the first one.")
        await self.says(3 * self.USER, "Open the second one.")
        self.assertNotIn(True, self.marks())

    async def test_nobody_is_marked_before_the_user_was_answered(self):
        await self.says(self.USER, "And now the weather.")
        await self.says(self.FAR, "Open the first one.")
        self.assertNotIn(True, self.marks())

    async def test_a_request_from_further_away_is_dealt_with_like_any_other(self):
        await self.known()
        self.replies |= {"Tell": 'send("Pip", "Commit.")', "Result of send": "I've told Pip."}
        await self.says(self.FAR, "Tell pip to commit.")
        self.assertEqual((self.marks()[-1], len(self.sent()), self.helpers.spoken[-1]), (True, 1, "I've told Pip."))

    async def test_a_user_who_stays_further_away_is_soon_not_marked(self):
        await self.known()
        for n in "one", "two", "three", "four": await self.says(self.FAR, f"Open number {n}.")
        self.assertEqual(self.marks()[3:], [True, True, True, False])

    async def test_a_television_is_still_marked_after_it_got_an_answer(self):
        await self.known()
        self.replies["weather"] = "I can't check the weather."
        for n in range(3): await self.says(self.FAR, "And now the weather for the north.")
        self.assertEqual(self.marks()[3:], [True, True, True])

    async def test_words_from_further_away_stop_the_reply(self):
        await self.known()
        self.helpers.lasts = 3
        self.replies |= {"yourself": "I'm the voice of Build and I can open pages for you.", "Stop": "Okay."}
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await asyncio.sleep(1)
        self.asked += 1
        await self.says(self.FAR, "Stop that please.")
        self.assertEqual((self.count("interrupted"), self.helpers.spoken[-1]), (1, "Okay."))


class Cuts(Talk):
    async def test_words_stop_the_reply_and_dory_knows_what_was_heard(self):
        self.helpers.lasts = 3
        self.replies |= {"yourself": "I'm the voice of Build and I can open pages for you.", "Stop": "Okay."}
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await asyncio.sleep(1)
        await self.hear("Stop that please.", True)
        await self.until(lambda: self.count("answered") == 2)
        self.assertEqual(self.count("interrupted"), 1)
        self.assertIn("The user interrupted you after", self.last_read())
        self.assertNotIn("for you", self.remembered())

    async def test_our_own_voice_does_not_stop_the_reply_or_start_another(self):
        self.helpers.lasts = 1
        self.replies["yourself"] = "I'm the voice of Build and I can open pages."
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await asyncio.sleep(.6)
        await self.hear("voice of build and i can")
        await self.until(lambda: self.count("answered"))
        await asyncio.sleep(1)
        self.assertEqual((self.count("interrupted"), len(self.helpers.read)), (0, 1))

    async def test_a_hum_does_not_stop_the_reply(self):
        self.helpers.lasts = 1
        self.replies["yourself"] = "I'm the voice of Build."
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await self.hear("Mm-hm.", True)
        await self.until(lambda: self.count("answered"))
        self.assertEqual(self.count("interrupted"), 0)

    async def test_a_hum_just_after_the_request_changes_nothing(self):
        for hum in ("Mm-hm.", "Okay."):
            read = len(self.helpers.read)
            self.replies["yourself"] = "I'm the voice of Build."
            await self.hear("Tell me about yourself.", True)
            await self.until(lambda: len(self.helpers.read) > read)
            await self.hear(hum, True)
            await self.until(lambda: self.count("answered") > self.asked)
            self.asked += 1
            self.assertEqual((self.count("interrupted"), len(self.helpers.read)), (0, read + 1))

    async def test_stop_on_screen_ends_it_and_begins_nothing(self):
        self.helpers.lasts = 3
        self.replies["yourself"] = "I'm the voice of Build."
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await self.mode.from_app({"type": "response.cancel"})
        await self.until(lambda: self.count("answered"))
        await asyncio.sleep(1)
        self.assertEqual((len(self.helpers.read), self.open_turn), (1, None))


class Mute(Talk):
    async def mute(self): await self.mode.from_app({"type": "edgeinstant.input.gate", "open": False})

    async def test_a_mute_ends_the_request_and_later_sound_is_not_used(self):
        self.replies["agents are working"] = "Two."
        await self.hear("Which agents are working?")
        await self.mute()
        await self.until(lambda: self.count("answered"))
        self.assertEqual(self.helpers.spoken, ["Two."])

    async def test_a_request_that_the_mute_cut_off_is_dropped(self):
        self.replies["Tell"] = 'send("Mossy Lane", "Stop the")'
        await self.hear("Tell Mossy Lane to stop the")
        await self.mute()
        await self.until(lambda: self.count("cut_off"))
        await asyncio.sleep(2)
        self.assertEqual((self.sent(), self.helpers.spoken), ([], []))


class Calls(Talk):
    async def test_results_go_back_until_nothing_more_is_called(self):
        self.answers |= {"list_agents": {"rows": CREW, "total": 3}, "status": {"status": "looked_up", "agent": "Pip", "state": "working"}}
        self.replies |= {"everyone": 'I\'ll look.\nsearch("agent")', "Result of search": 'read("Pip", "status")', "Result of read": "Pip is working."}
        await self.ask("What is everyone doing?")
        self.assertEqual(self.helpers.spoken[-1], "Pip is working.")
        self.assertEqual(self.facts("answered")[-1]["runs"], 3)

    async def test_three_calls_in_one_reply_are_three_messages(self):
        self.replies |= {"Tell": 'send("Paper Mill", "Commit.")\nsend("Mossy Lane", "Commit.")\nsend("Pip", "Commit.")', "Result of send": "I've told all three."}
        await self.ask("Tell paper mill mossy lane and pip to commit.")
        self.assertEqual([one["agent"] for one in self.sent()], ["Paper Mill", "Mossy Lane", "Pip"])
        self.assertEqual(self.result().count("The message was sent."), 3)
        self.assertEqual(self.helpers.spoken, ["I've told all three."])

    async def test_a_message_goes_out_as_dory_wrote_it_even_twice(self):
        """Nothing asks whether the user wanted it, or whether it was sent before."""
        self.replies |= {"Hello": 'send("Pip", "Hi.")', "Good": 'send("Pip", "Hi.")', "Result of send": "Done."}
        await self.ask("Hello there.")
        await self.ask("Good morning.")
        self.assertEqual(self.sent(), [{"agent": "Pip", "text": "Hi."}] * 2)

    async def test_a_declined_change_is_only_a_result(self):
        self.answers["send_instruction"] = {"error": "declined"}
        self.replies |= {"Tell": 'send("Pip", "Stop.")', "Result of send: declined by the user": "Okay."}
        await self.ask("Tell Pip to stop.")
        self.assertEqual((self.result(), self.helpers.spoken), ("[Result of send: declined by the user]", ["Okay."]))

    async def test_what_the_settings_never_allow_is_only_a_result(self):
        self.answers["send_instruction"] = {"error": "denied"}
        self.replies |= {"Tell": 'send("Pip", "Stop.")', "not allowed by Build's settings": "I'm not allowed to."}
        await self.ask("Tell Pip to stop.")
        self.assertEqual(self.helpers.spoken, ["I'm not allowed to."])

    def allow_status(self):
        TOOLS.append("change_task_status")
        self.addCleanup(TOOLS.remove, "change_task_status")
        self.mode.offered.add("change_task_status")
        self.answers["change_task_status"] = {"status": "changed", "task": "#3 Fix the gate", "to": "Done"}

    def changed(self): return [arguments["task"] for name, arguments in self.called() if name == "change_task_status"]

    async def test_a_number_is_the_task_last_seen_with_it(self):
        """Every project has its own task 1, and Build would only say that several fit."""
        self.allow_status()
        self.answers["get_context"] = {**stand_ins.NOTHING_OPEN, "task": {"id": "task-screen", "name": "Pick the logo", "number": 1}}
        self.answers["find_tasks"] = {"rows": [{"id": "task-other", "name": "Fix the gate", "number": 1}, {"id": "task-a", "name": "Red", "number": 2}, {"id": "task-b", "name": "Blue", "number": 2}], "total": 3}
        self.replies |= {"First": 'set_status("#1", "Done")', "Look": 'search("task")', "Result of search": "Three.", "Second": 'set_status("#1", "Done")',
                         "Third": 'set_status("#2", "Done")', "Fourth": 'set_status("#9", "Done")', "Result of set_status": "Done."}
        for words in ("First one.", "Look for all.", "Second one.", "Third one.", "Fourth one."): await self.ask(words)
        self.assertEqual(self.changed(), ["task-screen", "task-other", "#2", "#9"])

    async def test_both_tasks_that_were_open_while_the_user_spoke_go_by_their_numbers(self):
        self.allow_status()
        self.answers["get_context"] = {**stand_ins.NOTHING_OPEN, "tasks_open_while_user_spoke": [{"id": "task-a", "name": "Pick the logo", "number": 1}, {"id": "task-b", "name": "Fix the gate", "number": 7}]}
        self.replies |= {"First": 'set_status("#1", "Done")', "Second": 'set_status("#7", "Done")', "Result of set_status": "Done."}
        for words in ("First one.", "Second one."): await self.ask(words)
        self.assertEqual(self.changed(), ["task-a", "task-b"])


    async def test_a_number_can_be_written_in_words(self):
        """The words that are heard for one are "two one two" at one time and "two hundred and twelve" at another."""
        self.allow_status()
        self.answers["status"] = {"rows": [{"id": "task-gate", "name": "Fix the gate", "number": 212, "project": "Pear"}], "total": 1}
        self.replies |= {"About": 'read("task two hundred and twelve", "status")', "Result of read": "It's the gate.", "Mark": 'set_status("two one two", "Done")', "Result of set_status": "Done."}
        await self.ask("About two hundred and twelve.")
        self.assertIn(("status", {"name": "#212"}), self.called())
        await self.ask("Mark two one two as done.")
        self.assertEqual(self.changed(), ["task-gate"])

    async def test_a_search_for_a_number_finds_the_task_with_it(self):
        self.answers |= {"find_tasks": {"rows": [], "total": 0}, "status": {"rows": [{"id": "task-gate", "name": "Fix the gate", "number": 212, "project": "Pear"}], "total": 1}}
        self.replies |= {"About": 'search("task", words="two hundred and twelve")', "Result of search": "It's the gate."}
        await self.ask("About two hundred and twelve.")
        self.assertIn("Fix the gate", self.result())

    async def test_a_title_with_a_number_in_it_is_found_first(self):
        self.answers["find_tasks"] = {"rows": [{"id": "task-two", "name": "Two", "number": 9}], "total": 1}
        self.replies |= {"About": 'search("task", words="two")', "Result of search": "There is one."}
        await self.ask("About two.")
        self.assertEqual([name for name, _ in self.called()], ["find_tasks"])

    async def test_what_was_not_done_for_lost_sound_does_not_hide_what_was(self):
        self.answers["send_instruction"] = {"error": "part_not_heard", "hint": "Ask them to say all of it again."}
        self.replies |= {"Tell": 'send("Pip", "Stop.")', "Result of send": "Please say that again."}
        await self.ask("Tell Pip to stop.")
        self.assertIn("this one call was not done", self.result())
        self.assertNotIn("all of it", self.result())

    async def test_a_number_can_be_that_of_a_request(self):
        self.answers |= {"list_requests": {"rows": [{"id": "request-a", "name": "Pick the logo", "number": 1}], "total": 1}, "open_request": {"status": "opened"}}
        self.replies |= {"waiting": 'search("request")', "Result of search": "One.", "Open": 'open("#1", "request")', "Result of open": "It's open."}
        await self.ask("What's waiting on me?")
        await self.ask("Open number one.")
        self.assertIn(("open_request", {"request": "request-a"}), self.called())

    async def test_a_title_is_looked_up_in_every_project(self):
        """For a status Build itself looks only in the project that is open."""
        self.allow_status()
        self.answers["status"] = {"rows": [{"id": "task-gate", "name": "Fix the gate", "number": 3, "project": "Pear"}], "total": 1}
        self.replies |= {"Mark": 'set_status("fix the gate", "Done")', "Result of set_status": "Done."}
        await self.ask("Mark fix the gate as done.")
        self.assertEqual(self.changed(), ["task-gate"])

    async def test_a_status_is_changed_with_builds_own_tool(self):
        self.allow_status()
        self.replies |= {"Mark": 'set_status("this task", "Done")', "Result of set_status": "It's done."}
        await self.ask("Mark this as done.")
        self.assertEqual(self.called(), [("change_task_status", {"task": "this task", "to": "Done"})])
        self.assertEqual(self.helpers.spoken, ["It's done."])

    def allow_assigning(self, **answer):
        TOOLS.append("assign_task")
        self.addCleanup(TOOLS.remove, "assign_task")
        self.mode.offered.add("assign_task")
        self.answers["assign_task"] = answer or {"status": "assigned", "task": "#3 Fix the gate", "starts": "now", "assigned_to": {"agent": "Pip", "project": "Pear", "device": "Workshop"}}

    def assigned(self): return [arguments for name, arguments in self.called() if name == "assign_task"]

    async def test_a_task_is_assigned_with_builds_own_tool(self):
        self.allow_assigning()
        self.replies |= {"Give": 'assign("this task", "this agent")', "Result of assign": "Pip is on it."}
        await self.ask("Give this task to this agent.")
        self.assertEqual(self.called(), [("assign_task", {"task": "this task", "agent": "this agent"})])
        self.assertIn('"starts":"now"', self.result())
        self.assertEqual(self.helpers.spoken, ["Pip is on it."])

    async def test_the_task_to_assign_is_found_as_the_one_for_a_status_is(self):
        self.allow_assigning()
        self.answers["get_context"] = {**stand_ins.NOTHING_OPEN, "task": {"id": "task-screen", "name": "Pick the logo", "number": 1}}
        self.answers["status"] = {"rows": [{"id": "task-gate", "name": "Fix the gate", "number": 3, "project": "Pear"}], "total": 1}
        self.replies |= {"First": 'assign("#1", "Pip")', "Second": 'assign("fix the gate", "Pip")', "Result of assign": "Done."}
        for words in ("First one.", "Second one."): await self.ask(words)
        self.assertEqual(self.assigned(), [{"task": "task-screen", "agent": "Pip"}, {"task": "task-gate", "agent": "Pip"}])

    async def test_an_agent_to_assign_to_is_found_as_the_one_for_a_message_is(self):
        self.allow_assigning(error="no_exact_match", choices=[{"id": "agent-9", "name": "Shop builder", "project": "Pear"}])
        self.replies |= {"Give": 'assign("#3", "Shopbuilder")', "Result of assign": "I can't find it."}
        await self.ask("Give three to Shopbuilder.")
        self.assertEqual([one["agent"] for one in self.assigned()], ["Shopbuilder", "agent-9"])

    async def test_nothing_is_assigned_without_an_agent(self):
        self.allow_assigning()
        self.replies |= {"Give": 'assign("#3")', "Result of assign": "Who should have it?"}
        await self.ask("Give three to somebody.")
        self.assertEqual(self.assigned(), [])
        self.assertIn("agent was left out", self.result())

    async def test_an_app_that_can_not_assign_is_not_asked_to(self):
        self.replies |= {"Give": 'assign("#3", "Pip")', "Result of assign": "I can't do that."}
        await self.ask("Give three to Pip.")
        self.assertEqual(self.assigned(), [])
        self.assertIn("not allowed by Build's settings", self.result())


    async def test_a_name_that_build_does_not_know_comes_back_with_those_that_sound_like_it(self):
        self.answers["send_instruction"] = {"error": "no_exact_match", "choices": [{"id": "agent-9", "name": "Night Owl", "project": "Plum"}]}
        self.replies |= {"Tell": 'send("mossy lain", "Stop.")', "Result of send": "Do you mean Mossy Lane?"}
        await self.ask("Tell mossy lain to stop.")
        told = self.result()
        self.assertLess(told.index("Mossy Lane"), told.index("Night Owl"))
        self.assertNotIn("agent-", told)
        self.assertEqual(self.sent(), [{"agent": "mossy lain", "text": "Stop."}])

    async def test_a_change_waits_until_the_user_has_finished(self):
        self.replies |= {"Tell Pip to stop the": 'send("Pip", "Stop the build.")', "Tell Pip to stop": 'send("Pip", "Stop.")', "Result of send": "Done."}
        await self.hear("Tell Pip to stop")
        await self.until(lambda: self.helpers.read)
        await self.hear("Tell Pip to stop the build.", True)
        await self.until(lambda: "Done." in self.helpers.spoken)
        self.assertEqual(self.sent(), [{"agent": "Pip", "text": "Stop the build."}])

    async def test_an_unreadable_call_is_handed_back(self):
        self.replies |= {"working": 'search("agent", "wor', "could not be read": "Sorry."}
        await self.ask("Who is working?")
        self.assertEqual(self.helpers.spoken, ["Sorry."])


class LostSound(Talk):
    """It is never quiet, and a little sound is lost on the way. The bridge then refuses changes until the user begins to speak a second after that."""
    lost_at = None

    async def noise(self, seconds):
        for _ in range(round(seconds * 25)): await self.mode.from_app(stand_ins.LOUD)

    def lose(self): self.lost_at = self.mode.hearing.milliseconds

    def starts(self): return [m["audio_start_ms"] for m in self.app if m["type"] == "input_audio_buffer.speech_started"]

    def answer_send(self, _):
        if self.lost_at is not None and self.starts()[-1] >= self.lost_at + 1000: self.lost_at = None
        self.done.append(self.lost_at is None)
        return SENT if self.done[-1] else {"error": "part_not_heard"}

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.done, self.answers["send_instruction"] = [], self.answer_send
        self.replies |= {"Tell Pip to": 'send("Pip", "Stop.")', "Result of send": "Fine.", "Dinner": "-"}

    async def test_one_loss_costs_only_the_request_that_it_was_in(self):
        await self.noise(4)
        for _ in range(3):
            await self.noise(1)
            if not self.done: self.lose()
            await self.noise(1)
            await self.ask("Tell Pip to stop.")
        self.assertEqual(self.done, [False, True, True])

    async def test_nor_does_one_in_what_dory_was_not_meant_to_hear(self):
        await self.noise(4)
        self.lose()
        await self.noise(1.2)
        await self.ask("Dinner is ready, love.")
        await self.noise(1)
        await self.ask("Tell Pip to stop.")
        self.assertEqual(self.done, [True])

    async def test_a_request_that_goes_on_after_a_pause_began_where_it_did(self):
        self.helpers.thinks, self.replies["Tell Pip"] = .3, "What?"
        await self.noise(4)
        self.lose()
        await self.noise(1.2)
        await self.hear("Tell Pip")
        await self.until(lambda: self.count("request"))
        await self.noise(1)
        await self.hear("Tell Pip to stop.", True)
        await self.until(lambda: self.done)
        self.assertEqual(self.done, [False])

    async def test_so_did_one_that_was_cut_off(self):
        await self.noise(4)
        self.lose()
        await self.noise(1.2)
        await self.hear("Tell Pip to")
        await self.mode.from_app({"type": "edgeinstant.input.gate", "open": False})
        await self.until(lambda: self.count("cut_off"))
        await self.noise(1)
        await self.hear("stop the tests.", True)
        await self.until(lambda: self.done)
        self.assertEqual(self.done, [False])


class Late(Talk):
    async def test_after_two_seconds_dory_says_what_it_is_doing(self):
        self.takes = 1.5
        self.replies |= {"working": 'search("agent")', "Result of search": "Three."}
        await self.ask("Who is working?")
        self.assertEqual(self.helpers.spoken, ["I'm looking that up.", "Three."])
        self.assertIn("The user has been waiting", self.helpers.asides[0][0][-1]["content"])

    async def slow_change(self, *approvals):
        notes = {"working-approval": "Matching call is waiting.", "working-unsure": "Approval status is unknown."}
        self.mode.memory.profile = replace(self.mode.memory.profile, notes=self.mode.memory.profile.notes | notes)
        self.answers["send_instruction"] = None
        self.replies["Tell"] = 'send("Pip", "Stop.")'
        await self.hear("Tell Pip to stop.", True)
        await self.until(self.sent)
        for waiting in approvals:
            await self.mode.from_app({"type": "edgeinstant.approvals", "waiting": list(self.pending) if waiting else []})
        await self.until(lambda: self.helpers.asides)
        told = self.helpers.asides[0][0][-1]["content"]
        return [name for name, note in notes.items() if note in told]

    async def test_it_asks_to_hear_of_approvals(self): self.assertIs(self.app[0]["session"]["build"]["approvals"], True)
    async def test_dory_is_told_that_they_have_to_approve_it(self): self.assertEqual(await self.slow_change(False, True), ["working-approval"])
    async def test_dory_is_not_told_so_when_nothing_has_to_be_approved(self): self.assertEqual(await self.slow_change(False), [])
    async def test_dory_is_not_told_so_once_they_have_answered(self): self.assertEqual(await self.slow_change(False, True, False), [])
    async def test_with_an_app_that_does_not_tell_it_may_be_so(self): self.assertEqual(await self.slow_change(), ["working-unsure"])

    async def test_a_change_that_waits_does_not_block_the_conversation(self):
        self.answers["send_instruction"] = None
        self.replies |= {"Tell": 'send("Pip", "Stop.")', "projects": "Three.", "Result of send": "Pip has been told."}
        await self.hear("Tell Pip to stop.", True)
        await self.until(lambda: self.sent())
        await self.until(lambda: self.helpers.spoken)
        await asyncio.sleep(1)
        await self.hear("How many projects are there?", True)
        await self.until(lambda: "Three." in self.helpers.spoken)
        await asyncio.sleep(1)
        await self.answer(next(iter(self.pending)), SENT)
        await self.until(lambda: "Pip has been told." in self.helpers.spoken)
        self.assertEqual(len(self.sent()), 1)

    async def test_no_answer_to_a_change_is_not_known(self):
        self.answers["send_instruction"] = {"error": "dropped"}
        self.replies |= {"Tell": 'send("Pip", "Stop.")', "not_known": "I don't know if it was sent.", "may have been": "I don't know if it was sent."}
        await self.ask("Tell Pip to stop.")
        self.assertEqual(self.helpers.spoken, ["I don't know if it was sent."])

    async def confirm(self): await self.answer(next(iter(self.pending)), SENT)

    async def send_three(self):
        self.answers["send_instruction"] = None
        self.replies |= {"Tell": 'send("Paper Mill", "Commit.")\nsend("Mossy Lane", "Commit.")\nsend("Pip", "Commit.")', "Result of send": "I've told them."}
        await self.hear("Tell paper mill mossy lane and pip to commit.", True)
        await self.until(lambda: len(self.sent()) == 3)

    async def test_changes_that_are_confirmed_one_after_the_other_are_told_together(self):
        await self.send_three()
        for _ in range(3):
            await asyncio.sleep(1.2)
            await self.confirm()
        await self.until(lambda: self.count("answered"))
        self.assertEqual(self.helpers.spoken.count("I've told them."), 1)

    async def test_they_are_told_together_after_the_user_said_something_else_too(self):
        await self.send_three()
        self.replies["projects"] = "Four."
        await self.hear("How many projects are there?", True)
        await self.until(lambda: "Four." in self.helpers.spoken)
        for _ in range(3):
            await asyncio.sleep(1.2)
            await self.confirm()
        await self.until(lambda: "I've told them." in self.helpers.spoken)
        await asyncio.sleep(1)
        self.assertEqual(self.helpers.spoken.count("I've told them."), 1)

    async def test_one_that_waits_for_approval_does_not_hold_back_the_others(self):
        with unittest.mock.patch.object(M, "TOGETHER", 1):
            await self.send_three()
            self.replies["has started"] = "I've told them."
            await self.confirm()
            await self.until(lambda: "I've told them." in self.helpers.spoken)
        self.assertEqual(len(self.pending), 2)

    async def test_what_it_says_it_is_doing_comes_with_what_is_running(self):
        self.takes = 1.5
        self.replies |= {"Pip": 'read("Pip", "messages")', "Result of read": "It's done."}
        await self.ask("What did Pip say?")
        self.assertIn('read("Pip", "messages")', self.helpers.asides[0][0][-1]["content"])


if __name__ == "__main__": unittest.main()
