"""A message that may have come from a TV is read back, in whole conversations: `python -m unittest test_doubt`."""
import base64, unittest

import dory_mode as M
from doubt import NO, YES
from near import Near
from stand_ins import LOUD, Conversation

USER, TV, ASKED = .1, .03, "What should I tell Paper Mill?"
BACKGROUND = {"type": "input_audio_buffer.append", "audio": base64.b64encode((400).to_bytes(2, "little") * 960).decode()}
READ_BACK = "Should I tell Paper Mill: The winter penalty?"


class Doubt(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        M.NUDGE = M.NUDGE_SENT = 60   # No waiting sentence, however busy the computer is.
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
        self.replies |= {"Send a message": 'send("Paper Mill", "Hello.")', "not said what": ASKED, "The winter penalty": 'send("Paper Mill", "The winter penalty.")'}

    async def say(self, words, loud):
        near = self.mode.hearing.near
        near.latest.extend([0.0] * len(near.latest))   # The stand-in's own sound is as loud each time.
        near.peak = loud
        await self.ask(words)

    async def wanted(self, answer="The winter penalty.", loud=TV):
        """The user wants something sent, and this is heard when they are asked what."""
        await self.say("Send a message to Paper Mill.", USER)
        self.assertEqual(self.helpers.spoken, [ASKED])
        await self.say(answer, loud)

    async def test_much_quieter_words_are_read_back(self):
        await self.wanted()
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], READ_BACK))

    async def test_a_yes_sends_them_as_they_are_however_quiet(self):
        await self.wanted()
        await self.say("Yeah, send it.", TV)
        self.assertEqual((self.changes(), self.called()[-1][1]), (["send_instruction"], {"agent": "Paper Mill", "text": "The winter penalty."}))

    async def in_the_background(self, words):
        for _ in range(130): await self.mode.from_app(BACKGROUND)
        self.helpers.listener(words, True)
        await self.until(lambda: self.count("answered") > self.asked)
        self.asked += 1
        self.assertEqual(self.count("not_taken"), 1)

    async def test_a_yes_in_the_background_sends_nothing_and_the_users_own_still_does(self):
        await self.wanted()
        await self.in_the_background("Thanks.")
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], READ_BACK))
        for _ in range(5): await self.mode.from_app(LOUD)
        await self.say("Yes.", USER)
        self.assertEqual(self.changes(), ["send_instruction"])

    async def test_what_dory_makes_of_an_answer_in_the_background_changes_nothing_either(self):
        self.replies |= {"Of course": 'send("Paper Mill", "The winter penalty.")', "Result of send": "I haven't sent it."}
        await self.wanted()
        await self.in_the_background("Of course it will snow.")
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], READ_BACK))

    async def test_nor_does_it_agree_to_what_dory_offers(self):
        self.answers["create_task"] = {"status": "filed", "number": 7}
        self.replies |= {"Delete the old": "Should I file a task for that?", "Yes": 'create("Delete the old files.")', "Result of create": "I've filed it."}
        await self.say("Delete the old files.", USER)
        await self.in_the_background("Yes, go on then.")
        self.assertEqual(self.changes(), [])
        for _ in range(5): await self.mode.from_app(LOUD)
        await self.say("Yes, go on then.", USER)
        self.assertEqual(self.changes(), ["create_task"])

    async def test_a_no_sends_nothing(self):
        await self.wanted()
        await self.say("No, don't.", USER)
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], "Okay, I won't."))

    async def test_other_words_from_the_user_are_the_message(self):
        self.replies["Run the tests"] = 'send("Paper Mill", "Run the tests.")'
        await self.wanted()
        await self.say("Run the tests.", USER)
        self.assertEqual(self.called()[-1], ("send_instruction", {"agent": "Paper Mill", "text": "Run the tests."}))

    async def test_it_is_read_back_only_once(self):
        self.replies["It snowed"] = 'send("Paper Mill", "It snowed all day.")'
        await self.wanted()
        await self.say("It snowed all day.", TV)
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], "I didn't send anything, because I couldn't tell if that was you."))

    async def test_what_is_as_loud_as_the_user_goes_out_at_once(self):
        await self.wanted(loud=.06)
        self.assertEqual((len(self.changes()), len(self.helpers.spoken)), (1, 2))

    async def test_a_request_that_names_the_agent_goes_out_at_once(self):
        self.replies["Tell Paper Mill"] = 'send("Paper Mill", "Run the tests.")'
        await self.wanted("Tell Paper Mill to run the tests.")
        self.assertEqual(len(self.changes()), 1)

    async def test_an_answer_that_says_who_a_message_is_for_goes_out_at_once(self):
        self.replies |= {"Tell them to run": "Who should I tell?", "Paper Mill": 'send("Paper Mill", "Run the tests.")', "The agent": 'send("Paper Mill", "Run the tests.")'}
        await self.say("Tell them to run the tests.", USER)
        await self.say("The agent for the mill.", TV)
        self.assertEqual(len(self.changes()), 1)

    async def test_it_is_measured_against_the_last_requests_that_were_acted_on(self):
        self.mode.hearing.near.requests.extend((.04, .1, .1))
        await self.wanted()
        self.assertEqual(len(self.changes()), 1)

    async def test_the_log_says_so_without_any_words(self):
        await self.wanted()
        self.assertEqual([facts for event, facts in self.notes if event == "read_back"], [{"loudness": .03, "usual": .1}])


class Rules(unittest.TestCase):
    def test_what_counts_as_a_yes_or_a_no(self):
        for words in ("Yes.", "Yeah, send it.", "Go ahead.", "Yes, please do.", "Sure, tell them."): self.assertRegex(words, rf"^(?i:{YES.pattern})$")
        for words in ("No.", "No, don't.", "Nope, that wasn't me."): self.assertRegex(words, rf"^(?i:{NO.pattern})$")
        for words in ("Yes, but later.", "No, tell it to stop.", "It is right behind you."): self.assertFalse(YES.fullmatch(words) or NO.fullmatch(words))

    def test_nobody_is_quieter_while_nothing_is_known(self):
        self.assertFalse(Near().is_quieter(.01, 0))
        self.assertFalse(Near().is_quieter(0, .1))
