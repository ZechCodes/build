"""A conversation against stand-ins for the bridge, the hearing, Dory and the speech model: `python -m unittest test_talking`."""
import asyncio, base64, json, unittest
from unittest import mock

import chime
import dory_words as D
import echo as E
import hearing as H
import lag
import plain_mode as M
from dory_calls import Pieces, parse, refusal
from stand_ins import AGENT, LOUD, MUTED, SOFT, Conversation, Sound


class Talking(Conversation):
    # Turns
    async def test_the_app_hears_its_own_settings_back(self):
        sent = [m["session"] for m in self.app if m["type"] == "session.updated"][-1]
        self.assertEqual((len(sent["tools"]), sent["tool_choice"]), (18, "auto"))
        self.assertTrue(sent["instructions"].startswith("theirs"))

    async def test_noise_without_words_starts_nothing(self):
        for _ in range(40):
            await self.mode.from_app(LOUD)
            await asyncio.sleep(.01)
        self.assertEqual((self.helpers.read, self.helpers.spoken), ([], []))

    async def test_words_are_answered(self):
        self.replies["projects"] = "You have three projects: Pear, Plum and Quince."
        await self.ask("What projects do I have?")
        self.assertEqual(self.helpers.spoken, ["You have three projects:", "Pear, Plum and Quince."])
        self.assertIn("3 projects in all", self.helpers.read[0][0]["content"])

    async def test_sound_that_comes_too_late_is_counted(self):
        class Slow(Sound):
            async def __aiter__(self):
                yield b"\x01\x10" * 700
                yield b"\x01\x10" * 3200
                await asyncio.sleep(.35)
                yield b"\x01\x10" * 1700
        self.mode.voice.speak = lambda text: Slow(0)
        self.replies["yourself"] = "I open pages."
        await self.ask("Tell me about yourself.")
        await self.until(lambda: self.count("played"))
        sizes = [len(base64.b64decode(m["delta"])) for m in self.app if m["type"] == "response.output_audio.delta"]
        self.assertEqual((sizes, [size % 1920 for size in sizes]), ([3840, 3840, 1920, 1920], [0, 0, 0, 0]))
        facts = next(facts for event, facts in self.notes if event == "played")
        self.assertEqual((facts["pieces"], facts["late"], facts["by_speech"], facts["within"]), (4, 1, 1, 1))
        self.assertGreater(facts["worst"], .1)

    # Tools
    async def test_a_lookup_is_answered_from_its_result(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "Result of search": "Paper Mill is."}
        await self.ask("Who is working?")
        self.assertEqual(self.called(), [("list_agents", {"status": "working"})])
        self.assertEqual(self.helpers.spoken, ["Paper Mill is."])
        self.assertIn("Paper Mill", self.last_read())

    async def test_dory_sees_no_ids(self):
        self.answers["list_agents"] = {"rows": [AGENT], "total": 1, "note": "Use its ID."}
        self.answers["read_task"] = {"error": "stale", "hint": "That ID's task is gone. Get a current ID."}
        self.replies |= {"working": 'search("agent")', "Result of search": "Paper Mill."}
        await self.ask("Who is working?")
        self.assertNotRegex(self.last_read(), r"agent-1|\bID")

    # Changes
    def message(self):
        self.replies |= {"Tell Paper Mill": 'send("Paper Mill", "Run the tests.")', "Result of send": "Sent."}
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill", "project": "Pear", "device": "Workshop"}}

    # While the user waits
    async def test_a_long_lookup_is_announced_once_from_the_second_place(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "Result of search": "Paper Mill is."}
        self.takes = .9
        await self.ask("Who is working?")
        self.assertEqual(self.helpers.spoken, ["I'm looking that up.", "Paper Mill is."])
        self.assertEqual(len(self.helpers.asides), 1)
        self.assertEqual(self.helpers.asides[0][1]["grammar"], M.ONE_SENTENCE)

    async def test_dory_itself_can_be_what_takes_long(self):
        self.helpers.thinks = .8
        self.replies["yourself"] = "I'm the voice of Build."
        await self.ask("Tell me about yourself.")
        self.assertEqual(self.helpers.spoken, ["I'm looking that up.", "I'm the voice of Build."])
        self.assertTrue(self.facts("first_sound")[0]["nudged"])

    async def test_the_announcement_is_dropped_when_the_answer_is_first(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "Result of search": "Paper Mill is."}
        self.takes, self.helpers.aside_thinks, self.helpers.lasts = .5, 1, 2
        await self.ask("Who is working?")
        await self.until(lambda: self.count("aside_written"))
        self.assertEqual(self.helpers.spoken, ["Paper Mill is."])

    async def test_nothing_is_announced_after_an_answer_that_was_over_soon(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "Result of search": "Paper Mill is."}
        self.takes, self.helpers.aside_thinks = .5, .8
        await self.ask("Who is working?")
        await self.until(lambda: self.count("aside_written"))
        self.assertEqual((self.helpers.spoken, self.facts("aside_written")[0]["used"]), (["Paper Mill is."], False))

    # Interruptions
    async def begin_reply(self):
        self.helpers.lasts = 1.0
        self.replies["yourself"] = "One two three four five six seven eight nine ten."
        await self.hear("Tell me about yourself.", True)
        await self.until(self.playing)
        await asyncio.sleep(.35)

    async def test_an_answer_in_the_words_of_the_question_is_heard(self):
        self.replies |= {"Look": "Do you mean Pear on the tower or on Laptop?", "On the tower": "The tower it is."}
        await self.ask("Look at Pear.")
        await self.ask("On the tower.")
        self.assertEqual((self.helpers.spoken[-1], self.facts("not_taken")), ("The tower it is.", []))

    async def test_an_answer_that_repeats_the_end_of_the_question_is_heard(self):
        self.replies |= {"Look": "Do you mean the tower or the one on Laptop?", "The one on": "Laptop it is."}
        await self.ask("Look at Pear.")
        await asyncio.sleep(.8)
        await self.ask("The one on Laptop.")
        self.assertEqual((self.helpers.spoken[-1], self.facts("not_taken")), ("Laptop it is.", []))

    async def test_an_answer_while_the_question_still_plays_is_heard(self):
        self.helpers.lasts = 2.0
        self.replies |= {"Look": "Green or black?", "Green": "Green it is."}
        await self.hear("Look at the shelf.", True)
        await self.until(self.playing)
        await asyncio.sleep(1.2)
        await self.hear("Green.", True)
        await self.until(lambda: self.helpers.spoken[-1] == "Green it is.")
        self.assertEqual(self.facts("not_taken"), [])

    async def test_one_misheard_word_of_its_own_does_not_stop_it(self):
        self.helpers.lasts, H.PAUSE = 2.0, .5
        self.replies["agents"] = "There are 20 agents total. I can see 8 so far."
        await self.hear("How many agents are there?", True)
        await self.until(self.playing)
        await asyncio.sleep(1.3)
        await self.hear("There are twenty eight's")
        await asyncio.sleep(.1)
        await self.hear("total", True)
        await asyncio.sleep(.3)
        self.assertEqual((self.stops, {facts["why"] for facts in self.facts("not_taken")}), (0, {"echo"}))

    async def test_one_word_after_its_own_is_heard_when_nothing_follows(self):
        self.helpers.lasts = 2.0
        self.replies["agents"] = "There are 20 agents total. I can see 8 so far."
        await self.hear("How many agents are there?", True)
        await self.until(self.playing)
        await asyncio.sleep(.8)
        await self.hear("There are twenty Quince", True)
        await self.until(lambda: self.stops)

    async def test_an_answer_before_its_word_is_played_is_no_echo(self):
        self.helpers.lasts = 2.0
        self.replies |= {"Look": "Do you mean the one that is on the tower or on Laptop?", "Laptop": "Laptop it is."}
        await self.hear("Look at Pear.", True)
        await self.until(self.playing)
        await asyncio.sleep(.2)
        await self.hear("Laptop.", True)
        await self.until(lambda: self.helpers.spoken[-1] == "Laptop it is.")
        self.assertEqual((self.stops, self.facts("not_taken")), (1, []))

    async def test_the_end_of_what_we_said_is_not_an_answer(self):
        self.replies["Look"] = "Do you mean Pear on the tower or on Laptop?"
        E.LATEST = E.AT_ONCE = 60
        await self.ask("Look at Pear.")
        await self.hear("tower or on Laptop.", True)
        await self.until(lambda: self.facts("not_taken"))
        self.assertEqual((self.facts("not_taken")[0]["why"], len(self.helpers.read)), ("echo", 1))

    async def test_our_waiting_sentence_does_not_belong_to_the_request(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "Result of search": "Paper Mill is."}
        self.helpers.says_aside, found, self.answers["list_agents"], M.LOOKUP = "I'm looking up who is working.", self.answers["list_agents"], None, 60
        E.LATEST = 60
        await self.hear("Who is working?", True)
        await self.until(lambda: self.helpers.spoken and not self.mode.voice.busy)
        await self.hear("I'm looking up who is working.", True)
        await self.until(lambda: self.facts("not_taken"))
        for call_id in list(self.pending): await self.answer(call_id, found)
        await self.until(lambda: self.count("answered"))
        self.assertEqual((self.helpers.spoken[1:], len(self.facts("request")), self.facts("not_taken")[0]["words"]), (["Paper Mill is."], 1, 6))

    async def test_a_late_result_is_not_said_after_the_user_moved_on(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "What projects": 'search("project")', "Result of search": "Here they are."}
        self.takes = .7
        await self.hear("Who is working?", True)
        await self.until(lambda: self.helpers.spoken)  # That it is looking.
        await self.until(lambda: not self.mode.voice.busy)
        await self.hear("What projects do I have?", True)
        await self.until(lambda: "Here they are." in self.helpers.spoken)
        await asyncio.sleep(.4)
        self.assertEqual(self.helpers.spoken.count("Here they are."), 1)

    async def test_small_talk_does_not_end_a_lookup(self):
        self.replies |= {"Who is working": 'search("agent", status="working")', "how are you": "Fine, thanks.", "Result of search": "Paper Mill is."}
        found, self.answers["list_agents"], M.LOOKUP = self.answers["list_agents"], None, 60   # It comes when the test says so.
        await self.hear("Who is working?", True)
        await self.until(lambda: self.helpers.spoken)
        await self.until(lambda: not self.mode.voice.busy)
        await self.hear("Hey, how are you?", True)
        await self.until(lambda: self.helpers.spoken[-1] == "Fine, thanks.")
        for call_id in list(self.pending): await self.answer(call_id, found)
        await self.until(lambda: self.helpers.spoken[-1] == "Paper Mill is.")
        self.assertEqual(self.helpers.spoken[1:], ["Fine, thanks.", "Paper Mill is."])

    async def test_a_message_on_its_way_survives_new_words_and_is_not_sent_again(self):
        self.message()
        self.replies["how are you"] = "Fine, thanks."
        self.takes = .8
        await self.hear("Tell Paper Mill to run the tests.", True)
        await self.until(self.changes)
        await self.hear("Hey, how are you?", True)
        await asyncio.sleep(1.6)
        self.assertEqual(self.changes(), ["send_instruction"])
        self.assertIn("Fine, thanks.", self.helpers.spoken)
        self.assertIn("The message was sent", self.remembered())

    async def closes_after(self, seconds):
        """The microphone is closed so long after the last word."""
        for _ in range(round(seconds / .04)): await self.mode.from_app(SOFT)
        await self.mode.from_app(MUTED)

    async def test_nothing_is_asked_for_again_when_nobody_spoke_while_parakeet_was_behind(self):
        self.message()
        for _ in range(180): await self.mode.from_app(SOFT)
        self.helpers.behind = 5.5
        await asyncio.sleep(.05)
        self.helpers.heard = 100
        await self.ask("Tell Paper Mill to run the tests.")
        self.assertEqual((self.changes(), self.facts("fell_behind")), (["send_instruction"], [{"seconds": 5.5, "dropped": False}]))
        self.assertIsNone(self.mode.failed)
        self.expect_end = True
        self.running.cancel()   # `serve.py` closes it after it has ended too.
        await asyncio.gather(self.running, return_exceptions=True)
        await self.mode.close()   # What is written then is read by `voice-kit doctor`.
        self.assertEqual([(facts["behind"], facts["losses"]) for facts in self.facts("listened")], [(5.5, 1)])

    async def test_nothing_is_sent_while_words_may_still_come(self):
        self.message()
        await self.hear("Tell Paper Mill to run the tests")
        self.helpers.behind = 3.0
        await asyncio.sleep(.8)
        self.assertEqual((self.changes(), self.helpers.read), ([], []))
        self.helpers.behind = .2
        await self.until(self.changes)

    async def test_the_conversation_ends_when_parakeet_never_catches_up(self):
        self.expect_end = True
        self.helpers.behind = 5.5
        with mock.patch.object(lag, "PATIENCE", .2), self.assertRaisesRegex(RuntimeError, "keep up"): await asyncio.wait_for(self.running, 2)

    async def test_words_that_parakeet_hears_only_after_the_mute_belong_to_what_was_said_before_it(self):
        self.message()
        await self.hear("Tell Paper Mill")
        await self.closes_after(0)
        await asyncio.sleep(.1)
        self.helpers.listener("Tell Paper Mill to run the tests", True)
        await self.until(self.changes)
        self.assertEqual((self.chimes(), "Tell Paper Mill to run the tests" in self.remembered()), (0, True))

    async def test_a_mute_when_nothing_was_said_makes_no_sound(self):
        await self.begin_reply()
        await asyncio.sleep(.4)
        for words in ("", "mm-hm", "One two three"):  # A noise, a hum, and Dory's own voice.
            await self.mode.from_app(LOUD)
            await self.mode.from_app(MUTED)
            if words: self.helpers.listener(words, True)
            await asyncio.sleep(.05)
        self.assertEqual((self.count("chimed"), self.count("interrupted"), self.playing()), (0, 0, True))

    async def test_taking_it_back_counts_after_a_mute(self):
        self.message()
        self.replies = self.helpers.replies = {"No wait": "Okay, I won't.", **self.replies}  # The first that fits is the answer.
        await self.hear("Tell Paper Mill to run the tests")
        await self.closes_after(0)
        await asyncio.sleep(.1)
        await self.hear("Tell Paper Mill to run the tests. No wait, don't.", True)
        await self.closes_after(0)
        await self.until(lambda: self.count("answered") > 1)
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], "Okay, I won't."))

    # The rising notes
    async def test_two_rising_notes_say_once_that_the_user_can_talk(self):
        await asyncio.sleep(.05)
        self.assertEqual(self.sounds(), [], "Parakeet hasn't taken in any sound.")
        self.helpers.heard = 960
        await self.until(lambda: self.sounds() and not self.open_turn)
        self.replies["projects"] = "Three."
        await self.ask("What projects do I have?")
        for _ in range(2):
            await self.closes_after(0)
            await self.mode.from_app(SOFT)
        await asyncio.sleep(.1)
        self.assertEqual((self.sounds().count(chime.RISING), len(self.sounds()), self.chimes()), (1, 2, 0))
        self.assertEqual([facts["notes"] for facts in self.facts("ready")], [True])

    async def test_someone_who_is_talking_already_hears_no_notes(self):
        self.replies["projects"] = "Three."
        await self.mode.from_app(LOUD)
        self.helpers.heard = 960
        await asyncio.sleep(.02)
        await self.ask("What projects do I have?")
        self.assertEqual((len(self.sounds()), [facts["notes"] for facts in self.facts("ready")]), (1, [False]))

    async def test_the_notes_come_through_noise(self):
        self.helpers.heard = 960
        with mock.patch.object(M, "WORDS_COME", .1):
            while not self.sounds():
                await self.mode.from_app(LOUD)
                await asyncio.sleep(.01)
        self.assertEqual(self.sounds()[0], chime.RISING[:len(self.sounds()[0])])

    async def test_an_answer_that_has_begun_goes_on_after_muting(self):
        await self.begin_reply()
        await self.closes_after(0)
        await self.until(lambda: self.count("answered"))
        self.assertIn("ten", self.remembered())
        self.assertEqual(self.chimes(), 0)

    async def test_a_message_is_sent_when_the_microphone_closes_after_enough_quiet(self):
        self.message()
        await self.hear("Tell Paper Mill to run the tests.", True)
        await self.closes_after(H.QUIET + .1)
        await self.until(self.changes)

    async def test_no_sound_or_words_are_logged(self):
        self.message()
        await self.ask("Tell Paper Mill to run the tests.")
        self.assertNotRegex(json.dumps(self.notes), "(?i)paper|tests")


class Calls(unittest.TestCase):
    def test_other_names_for_arguments(self):
        for line, meant in {
            'search("agent", device="Attic")': {"kind": "agent", "place": "Attic"}, 'search("task", title="login", status="done")': {"kind": "task", "words": "login", "status": "done"},
            'search("agent", project="Pear")': {"kind": "agent", "place": "Pear"}, 'search("agent", environment="Home")': {"kind": "agent", "place": "Home"},
            'search("task", project="Pear", device="Attic")': {"kind": "task", "place": "Pear on Attic"}, 'search("task", place="Pear", project="Pear")': {"kind": "task", "place": "Pear"},
            'search("agent", status=working)': {"kind": "agent", "status": "working"}, 'read(agent="Quill", what="messages")': {"name": "Quill", "what": "messages"},
            'send(to="Quill", text="Stop.")': {"agent": "Quill", "message": "Stop."}, 'approve("#212")': {"task": "#212", "verdict": "approve"},
        }.items(): self.assertEqual(parse(line)[2], meant, line)

    def test_what_cannot_be_read(self):
        for line, why in {
            'search("task", assignee="Quill")': "no argument assignee. The only ones it has are kind, status, place, words, offset", 'search("task", words="a", title="b")': "words twice",
            'read("Quill", "messages", 5)': "at most 2 arguments: name, what", 'search("task", status="done)': "double quotes",
        }.items():
            self.assertIsNone(parse(line)[2], line)
            self.assertIn(why, refusal(line))


class Sentences(unittest.TestCase):
    """What can be said while Dory is still writing."""
    def pieces(self, text):
        pieces = Pieces()
        return [piece for _, piece in pieces.add(text)]

    def test_what_comes_before_a_list_is_said_while_the_list_is_written(self):
        self.assertEqual(self.pieces("You have two projects on Laptop: Pear an"), ["You have two projects on Laptop:"])

    def test_a_question_and_a_few_words_stay_whole(self):
        for text in ("Do you mean one of these: Pear or Plum", "Two projects: Pear and Plum", "It is at 10:30 on the other", "It works. Two projects: Pear"):
            with self.subTest(text): self.assertNotIn(":", " ".join(self.pieces(text)))

    def test_a_long_list_is_said_in_parts_while_it_is_written(self):
        names = [f"Project agent for Orchard {n}" for n in range(20)]
        pieces = self.pieces("They are " + ", ".join(names) + ", and v1.2 of Pear. Anything else?")
        self.assertEqual(" ".join(pieces), "They are " + ", ".join(names) + ", and v1.2 of Pear.")
        self.assertGreater(len(pieces), 3)
        self.assertTrue(all(len(piece) < 200 and piece[-1] in ",." for piece in pieces), pieces)
        self.assertEqual(self.pieces("The first are " + ", ".join(names[:4]) + ", and"), [])

    def test_a_call_stays_whole(self):
        self.assertEqual(self.pieces('send("Pear tester", "' + "Check this, please. " * 20 + '")'), [])
        self.assertEqual(self.pieces('send("Pear tester", "Please check all of these: a and b.")'), [])


class ALongList(unittest.TestCase):
    def test_how_many_of_a_long_list_there_are_is_counted_for_dory(self):
        def told(offset, shown, note=""):
            rows = [{"name": f"Agent {n}"} for n in range(offset, offset + shown)]
            return D.for_dory({"rows": rows, "total": 20, "next_offset": offset + shown, "note": f"{20 - offset - shown} more not shown. Ask again with offset {offset + shown}." + note})["note"]
        self.assertEqual(told(0, 8), "There are 20 in total. These are the first 8, which leaves 12 more. Say that there are 20 and name the first few. To go on, ask again with offset 8.")
        self.assertEqual(told(8, 8), "There are 20 in total. These are 9 to 16, which leaves 4 more. Say that there are 20 and name the first few. To go on, ask again with offset 16.")
        self.assertTrue(told(0, 8, " Attic is offline.").endswith("offset 8. Attic is offline."))
        self.assertEqual(D.for_dory({"rows": [{"name": "Ann"}], "total": 1, "note": "Attic is offline."})["note"], "Attic is offline.")


class TheBridgeTellsOfMutes(Conversation):
    async def gate(self, open): await self.mode.from_app({"type": "edgeinstant.input.gate", "open": open})

    async def test_a_phones_silence_is_not_taken_for_a_mute(self):
        await self.gate(True)
        await self.mode.from_app(SOFT)
        await self.mode.from_app(MUTED)
        await self.mode.from_app(SOFT)
        self.assertEqual((self.count("muted"), self.count("opened")), (0, 0))

    async def test_a_mute_counts_as_soon_as_the_bridge_tells_of_it(self):
        await self.gate(True)
        await self.mode.from_app(SOFT)
        await self.gate(False)
        self.assertEqual((self.count("muted"), self.count("opened")), (1, 0))
        await self.mode.from_app(MUTED)
        await self.gate(True)
        await self.mode.from_app(SOFT)
        self.assertEqual((self.count("muted"), self.count("opened")), (1, 1))


if __name__ == "__main__": unittest.main()
