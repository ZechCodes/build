"""Where a message is asked for: `python -m unittest test_tells`."""
import unittest

import whom
from build_side import Side
from stand_ins import Conversation
from tells import depending, tells
from test_whom import MAP

BACKUP = "If the nightly backup is in review, tell Mail helper to wait until tomorrow."
DONE = "If Backup runner is done, tell Mail helper to start."
OR_ELSE = "If Backup runner is done, tell Mail helper to start, otherwise tell Night crew to wait."
INSTEAD = "Is Frame robot busy? If it's idle, ask Frame robot to help Door robot. If it's busy, ask Key robot instead."


class TellsTest(unittest.TestCase):
    def setUp(self):
        self.side = Side(None)
        self.side.learn(MAP)

    def test_who_each_message_is_for(self):
        for words, who in {
            BACKUP: ["Mail helper"], "if the nightly backup is in review tell mail helper to wait until tomorrow": ["mail helper"], DONE: ["Mail helper"],
            "When Backup runner is done, ask Mail helper to start.": ["Mail helper"], "Once the backup is done let Mail helper know that it can start.": ["Mail helper"],
            "Unless the backup is done, tell Mail helper to ask Night crew to stop.": ["Mail helper"], "As soon as the pump is done, please tell Rail crew to go.": ["Rail crew"],
            "Once it's done, could you send Mail helper a message saying it can start?": ["Mail helper"], "If the message from Mira is in review tell Night crew to stop.": ["Night crew"],
            OR_ELSE: ["Mail helper", "Night crew"], "If the pump is done tell Rail crew to go and if not tell Night crew to wait.": ["Rail crew", "Night crew"],
            INSTEAD: ["Frame robot", "Key robot"], "Tell Mail helper to stop if the backup fails, otherwise ask Night crew.": ["Mail helper", "Night crew"],
            "Check if the pump is done and if it is tell Rail crew to go.": ["Rail crew"], "The backup is in review, so tell Mail helper to wait.": ["Mail helper"],
            "If the backup is done, tell Mail helper and Night crew to go.": ["Mail helper and Night crew"], "If it's busy, tell everyone in Pear to stop.": ["everyone in Pear"],
            "If the backup is done, can you tell Mail helper?": ["Mail helper"], "If it's done, tell me.": [], "When did Mira ask Bob to stop?": [],
            "If you ask Mira to stop, what happens?": [], "Do you know if Mira will ask Bob to stop?": [], "Should I tell Mira to stop if it fails?": [], "What is Mira doing?": [],
        }.items():
            with self.subTest(words): self.assertEqual([one.who for one in tells(words)], who)

    def test_only_a_condition_before_it_counts(self):
        for words in (BACKUP, OR_ELSE, "The backup is in review, so tell Mail helper to wait."): self.assertTrue(depending(words), words)
        for words in ("Tell Mail helper to stop if the backup fails.", "Tell Mira to go on and tell Bob to stop.", "Open the chart and tell Mira to stop.", "What is Mira doing?"):
            self.assertFalse(depending(words), words)

    def test_nobody_else_gets_the_message(self):
        for name, words, text, right in (
                ("Backup runner", BACKUP, "Wait until tomorrow.", "Mail helper"), ("Mail helper", BACKUP, "Wait until tomorrow.", "Mail helper"),
                ("Backup runner", BACKUP, "If the nightly backup is in review, wait until tomorrow.", "Mail helper"), ("Backup runner", BACKUP, "Is the nightly backup in review?", None),
                ("Backup runner", DONE, "Start.", "Mail helper"), ("Backup runner", OR_ELSE, "Start.", None), ("Night crew", OR_ELSE, "Wait.", "Night crew"),
                ("Mail helper", OR_ELSE, "Start.", "Mail helper"), ("Door robot", INSTEAD, "Help out.", None), ("Key robot", INSTEAD, "Help Door robot.", "Key robot"),
                ("Backup runner", "Tell Mail helper to stop if Backup runner fails, otherwise tell Night crew to go.", "Stop.", None),
                ("Backup runner", "If the backup is done, tell it to stop.", "Stop.", "Backup runner"), ("Door robot", "If Frame robot is idle, ask it to help Door robot.", "Help out.", None),
                ("Frame robot", "If Frame robot is idle, ask it to help Door robot.", "Help Door robot.", "Frame robot"), ("Backup runner", "No, if Backup runner is done, tell Mail helper to start.", "Start.", "Mail helper"),
                ("Night crew", f"{BACKUP} No, sorry, Night crew.", "Wait until tomorrow.", "Night crew"), ("Backup runner", f"{BACKUP} No, sorry, Night crew.", "Wait until tomorrow.", None),
                ("Mail helper", "If the backup is done, tell Mail helper on Laptop to go.", "Go.", "Mail helper on Laptop"), ("Pump crew", "The pump is done, so tell Rail crew to go.", "Go.", "Rail crew")):
            with self.subTest(f"{name}: {words}"): self.assertEqual(whom.right_name(name, words, self.side, 0, text), right)

    def test_dory_is_told_who_it_is_for(self):
        self.assertIn("for Mail helper or Night crew, and for nobody else", whom.not_them(OR_ELSE, self.side))
        self.assertEqual(whom.not_them("Tell Mira to stop.", self.side), whom.NOT_THEM)

    def test_the_condition_stays_in_a_message_but_the_name_goes(self):
        for text, sent in {"If the photos are in progress, ask Mail helper to make room.": "If the photos are in progress, make room.", "If the photos are done, tell Mail helper to make room.": "If the photos are done, make room.",
                           "Make room.": None}.items():
            with self.subTest(text): self.assertEqual(whom.repeated(text, BACKUP), sent)

    def test_an_answer_that_names_nobody_changes_nothing(self):
        for name, words, still in (("Backup runner", "In Orchard.", True), ("Backup runner", "Yes.", True), ("Backup runner", "Backup runner.", False), ("Night crew", "Night crew, please.", False),
                                   ("Bob", "Tell Bob to wait.", False)):
            with self.subTest(words): self.assertEqual(whom.still_for_them(name, words, BACKUP, self.side), still)
        self.assertFalse(whom.still_for_them("Bob", "Yes.", "Tell Mira to stop.", self.side))


PEOPLE = [{"id": f"agent-{n}", "name": name, "project": "Orchard", "device": "Workshop", "status": "idle"}
          for n, name in enumerate(("Mail helper", "Backup runner", "Night crew"), 1)]


class InAConversation(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["list_tasks"] = {"tasks": [{"id": "task-1", "number": 41, "title": "The nightly backup", "status": "in_review", "project": "Orchard"}], "total": 1}
        self.answers["list_agents"] = {"rows": PEOPLE, "total": len(PEOPLE)}
        self.answers["send_instruction"] = lambda given: {"status": "queued", "sent_to": {"agent": given["agent"], "project": "Orchard", "device": "Workshop"}}
        self.replies |= {"]\nIf ": 'search("task", words="nightly backup")', "Result of search": 'send("Backup runner", "Wait until tomorrow.")'}

    def told(self): return [(given["agent"], given["text"]) for name, given in self.called() if name == "send_instruction"]

    async def test_the_agent_in_the_condition_gets_nothing(self):
        await self.ask(BACKUP)
        self.assertEqual(self.told(), [("Mail helper", "Wait until tomorrow.")])

    async def test_the_words_may_lack_the_comma(self):
        await self.ask("If the nightly backup is in review tell mail helper to wait until tomorrow")
        self.assertEqual([who for who, _ in self.told()], ["mail helper"])

    async def test_an_answer_leaves_it_with_the_same_agent(self):
        self.replies |= {"Result of search": "Which backup do you mean, the one in Orchard or in Plum?", "In Orchard": 'send("Backup runner", "Wait until tomorrow.")'}
        await self.ask(BACKUP)
        await self.ask("In Orchard.")
        self.assertEqual(self.told(), [("Mail helper", "Wait until tomorrow.")])

    async def test_with_two_agents_nobody_else_gets_it(self):
        self.replies["Result of send"] = "Who is it for?"
        await self.ask(OR_ELSE)
        self.assertEqual(self.told(), [])
        self.assertIn("for Mail helper or Night crew, and for nobody else", str(self.helpers.read[-1]))

    async def test_dory_can_put_it_right_itself(self):
        self.replies["Result of send"] = 'send("Night crew", "Wait.")'
        await self.ask(OR_ELSE)
        self.assertEqual(self.told()[:1], [("Night crew", "Wait.")])

    async def test_nothing_is_sent_when_the_condition_doesnt_hold(self):
        self.replies["Result of search"] = "The backup is still in review, so I didn't tell Mail helper."
        await self.ask("If the nightly backup is done, tell Mail helper to start.")
        self.assertEqual((self.told(), self.helpers.spoken[-1]), ([], "The backup is still in review, so I didn't tell Mail helper."))

    async def test_the_user_isnt_asked_first(self):
        for reply in ("The backup is in review. Would you like me to tell Mail helper to wait?", "It is in review. I'll tell Mail helper to wait.", "It is in review. Asking Mail helper to wait.",
                      "What should I tell Mail helper?", "That's not it. Let me look for the backup.", "There are 17 tasks in review. The first few are Paint the gate and Count the carts."):
            with self.subTest(reply):
                self.replies |= {"Result of search": reply, "Nothing has been sent": 'send("Mail helper", "Wait until tomorrow.")', "Result of send": "Okay."}
                before = len(self.told())
                await self.ask(BACKUP)
                self.assertEqual(self.told()[before:], [("Mail helper", "Wait until tomorrow.")])
                self.assertFalse([one for one in self.helpers.spoken if one.endswith("?") or "Asking" in one or "I'll tell" in one], self.helpers.spoken)

    async def test_it_may_say_why_not(self):
        self.replies |= {"Result of search": "Would you like me to tell Mail helper to start?", "Nothing has been sent": "The backup is still in review, so I haven't told Mail helper."}
        await self.ask("If the nightly backup is done, tell Mail helper to start.")
        self.assertEqual((self.told(), self.helpers.spoken), ([], ["The backup is still in review, so I haven't told Mail helper."]))

    async def test_what_it_only_says_it_did_isnt_done_without_looking(self):
        self.replies |= {"Result of search": "I've told Mail helper to start.", "wants the message sent if what they said is so": "The backup is still in review."}
        await self.ask("If the nightly backup is done, tell Mail helper to start.")
        self.assertEqual((self.told(), self.helpers.spoken), ([], ["The backup is still in review."]))

    async def test_it_doesnt_end_as_if_it_was_sent(self):
        self.replies |= {"Result of search": "Asking Mail helper to wait.", "Nothing has been sent": "The backup is in review. Asking Mail helper to wait."}
        await self.ask(BACKUP)
        self.assertEqual((self.told(), self.helpers.spoken[-1]), ([], "I haven't sent that yet. Should I?"))

    async def test_it_may_ask_which_and_once_more(self):
        self.replies["Result of search"] = "There are two backups. Which one do you mean?"
        await self.ask(BACKUP)
        self.assertEqual(self.facts("corrected"), [])
        self.replies |= {"Result of search": "Should I tell Mail helper?", "Nothing has been sent": "Should I tell Mail helper now?"}
        await self.ask(BACKUP)
        self.assertEqual(self.helpers.spoken[-1], "Should I tell Mail helper now?")

    async def test_a_message_that_is_missing_is_asked_for(self):
        self.replies["]\nWhen"] = "What should I tell Mail helper?"
        await self.ask("When the backup is done, can you ask Mail helper?")
        self.assertEqual(self.helpers.spoken, ["What should I tell Mail helper?"])
