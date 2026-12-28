"""Messages whose first words were lost: `python -m unittest test_lost_verb`."""
import unittest

from by_ear import Names, put_right
from lost_verb import message_in
from stand_ins import Conversation

FIXER, BUILDER = {"id": "agent-2", "name": "Relay fixer", "project": "Pear"}, {"id": "agent-3", "name": "Shop builder", "project": "Pear"}
NAMES = ["Relay fixer", "Shop builder", "Relay"]
QUESTION = "Do you want me to tell Relay fixer that the relay is down?"
SENT = ("send_instruction", {"agent": "Relay fixer", "text": "The relay is down."})


class Words(unittest.TestCase):
    def test_words_that_make_no_sense(self):
        for lead in ("Has some", "Pass some", "Past on", "Passed on", "Path on", "As on", "Said", "Sent", "Really", "For word", "Has on"):
            for words in (f"{lead} to Relay fixer that the relay is down?", f"{lead} two the relay fixer, that the relay is down."):
                with self.subTest(words): self.assertEqual(message_in(words, NAMES), ("Relay fixer", "the relay is down"))

    def test_words_that_mean_something_else(self):
        for words in ("What did you say to Relay fixer that took so long?", "What did you say to Relay fixer that the tests need?", "Did you say to Shop builder that the menu is broken?",
                      "Open the message to Relay fixer that failed.", "Open message to Relay fixer that the relay is down.", "Relay fixer said to Shop builder that the menu is broken.",
                      "I said to Relay fixer that the relay is down.", "Someone wrote to Relay fixer that the relay is down.", "Has anyone said to Relay fixer that the relay is down?",
                      "Has Shop builder said to Relay fixer that the relay is down?", "Compare this to Relay fixer that the relay is down.", "Go to Relay fixer that the relay is down.",
                      "Don't pass on to Relay fixer that the relay is down.", "It's up to Relay fixer that the relay is down.", "Has some to Relay fixer that failed.", "Has some to Relay fixer that.",
                      "Has some to Relay fixer that is down again.", "Has some to Relay fixer.", "Has some to Relay fixer to run the tests.", "Has some to Mira that the relay is down.",
                      "To Relay fixer that the relay is down.", "What is Relay fixer doing?", "Has Relay fixer said anything?"):
            with self.subTest(words): self.assertIsNone(message_in(words, NAMES))
        self.assertIsNone(message_in("Has some to Relay fixer that the relay is down.", []))

    def test_the_name_is_put_right_first(self):
        names = Names([FIXER, BUILDER])
        self.assertEqual(put_right("Has some to relay fix or that the relay is down.", names), ("Has some to Relay fixer that the relay is down.", []))
        for words in ("He said to really fix her that it is down.", "Has some to really fix her."): self.assertEqual(put_right(words, names), (words, []))


class Asking(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers |= {"list_agents": {"rows": [FIXER, BUILDER], "total": 2}, "send_instruction": {"status": "queued", "sent_to": {"agent": "Relay fixer"}}}
        self.replies["Hello"] = "Hi."
        await self.ask("Hello there.")

    async def lost(self): await self.ask("Has some to relay fix or that the relay is down.")

    async def test_it_asks_and_sends_nothing(self):
        await self.lost()
        self.assertEqual((self.called(), self.helpers.spoken[1:]), ([], [QUESTION]))

    async def test_a_yes_sends_it(self):
        await self.lost()
        await self.ask("Yes, please.")
        self.assertEqual(self.called(), [SENT])

    async def test_a_no_sends_nothing(self):
        await self.lost()
        await self.ask("No.")
        self.assertEqual((self.called(), self.helpers.spoken[-1]), ([], "Okay, I won't."))

    async def test_other_words_are_a_new_request(self):
        self.replies["Tell Shop builder"] = 'send("Shop builder", "Stop.")'
        await self.lost()
        await self.ask("Tell Shop builder to stop.")
        self.assertEqual(self.called(), [("send_instruction", {"agent": "Shop builder", "text": "Stop."})])

    async def test_i_and_you_are_read_out_as_a_message(self):
        await self.ask("Has some to Relay fixer that I need you tomorrow.")
        self.assertEqual(self.helpers.spoken[-1], "Should I tell Relay fixer: I need you tomorrow?")

    async def test_a_name_keeps_its_capital(self):
        await self.ask("Has some to Relay fixer that Shop builder is done.")
        self.assertEqual(self.helpers.spoken[-1], "Do you want me to tell Relay fixer that Shop builder is done?")

    async def test_the_log_says_so_without_any_words(self):
        await self.lost()
        self.assertEqual([facts for event, facts in self.notes if event == "verb_lost"], [{"words": 4}])
