"""Who a message is for, in the user's own words: `python -m unittest test_whom`."""
import unittest

import whom
from build_side import Side

MAP = ('{"devices":[{"name":"Goblin","environments":[{"name":"Work","projects":["Build","Build Relay","Orchard Shop"]}]},'
       '{"name":"The Beast","environments":[{"name":"Home","projects":["Notes"]},{"name":"Build","projects":["Build App"]}]}]}')


class WhomTest(unittest.TestCase):
    def setUp(self):
        self.side = Side(None)
        self.side.learn(MAP)

    def test_who_a_message_is_for(self):
        agent = "Project agent for "
        for words, names in {
            "Tell Shop builder to use the test card numbers, not the real ones.": ["Shop builder"], "tell shop builder to go on": ["shop builder"],
            "Tell Shopbuilder to go on.": ["Shopbuilder"], "Tell the Shop builder agent to go on.": ["Shop builder"], "Okay, ask Notes tidier if it's done.": ["Notes tidier"],
            "Let Relay fixer know that the key changed.": ["Relay fixer"], "Send a message to Relay fixer saying the key changed.": ["Relay fixer"],
            "Send Relay fixer a message that the key changed.": ["Relay fixer"], "Tell Relay fixer on Goblin to go on.": ["Relay fixer on Goblin"],
            "Tell Mira to go on and tell Relay fixer to stop.": ["Mira", "Relay fixer"], "Tell Mira and Relay fixer to stop.": ["Mira", "Relay fixer"],
            "Tell Mira, Relay fixer and Notes tidier to stop.": ["Mira", "Relay fixer", "Notes tidier"], "Tell Mira, Relay fixer, and Notes tidier to stop.": ["Mira", "Relay fixer", "Notes tidier"],
            "Tell Mira to buy milk, eggs and bread.": ["Mira"], "Tell Mira, please, to buy milk, eggs and bread.": ["Mira"], "Ask Bob on the Beast, Mira and Ann to help.": ["Bob on the Beast", "Mira", "Ann"], "Tell Mira, the pump, valve and hose are done.": ["Mira"],
            "Let Mira, Bob on Goblin and Ann know that tea, cake and jam are here.": ["Mira", "Bob on Goblin", "Ann"],
            "Open the chart and tell Mira to stop.": ["Mira"], "Send a message to Shop builder.": ["Shop builder"],
            "Tell Build's agent to go on.": [agent + "Build"], "Tell the agent for Build Relay to go on.": [agent + "Build Relay"],
            "Tell Build to go on.": ["Build"], "Tell Build's agent on the Beast to go on.": [agent + "Build on The Beast"],
            "Tell it to go on.": [], "Tell the other one to go on.": [], "Tell the agent working on the shop to stop.": [], "Tell the project agent to stop.": ["the project agent"],
            "Tell Bill's agent to go on.": [], "Tell whoever draws the map to hurry.": [], "Tell the agent on Goblin to stop.": [], "What is Mira doing?": [],
            "Tell me what Mira said.": [], "Tell everyone to stop.": [],
        }.items():
            with self.subTest(words): self.assertEqual(whom.named(words, self.side), names)

    def test_names_in_a_row_are_told_apart_by_what_build_has_listed(self):
        self.side.agents = lambda: ["Mira", "Relay fixer", "Relay", "Notes tidier", "Salt and pepper"]
        for words, names in {
            "Tell Mira, Relay fixer to stop.": ["Mira", "Relay fixer"], "Tell Mira Relay fixer and Notes tidier to stop.": ["Mira", "Relay fixer", "Notes tidier"],
            "Tell Mira, Relay fixer, Notes tidier to stop.": ["Mira", "Relay fixer", "Notes tidier"], "Tell Relay fixer to stop.": ["Relay fixer"],
            "Tell Salt and pepper to stop.": ["Salt and pepper"], "Tell Mira, Salt and pepper and Relay to stop.": ["Mira", "Salt and pepper", "Relay"],
            "Tell Mira Bell to stop.": ["Mira Bell"], "Tell the Mira agent and Relay fixer to stop.": ["Mira", "Relay fixer"], "Tell Mira and the other one to stop.": [],
        }.items():
            with self.subTest(words): self.assertEqual(whom.named(words, self.side), names)

    def test_what_is_asked_about_a_named_agent(self):
        for words, asked in {
            "What is Shop builder doing?": ("Shop builder", "status"), "what's relay fixer up to": ("relay fixer", "status"), "How is Notes tidier getting on?": ("Notes tidier", "status"),
            "What did Shop builder say?": ("Shop builder", "messages"), "What's the latest from Relay fixer?": ("Relay fixer", "messages"),
            "What was Notes tidier's last message?": ("Notes tidier", "messages"), "What did Build's agent say last?": ("Project agent for Build", "messages"),
            "What's the latest from Build?": ("Build", "messages"), "What is Mira working on right now?": ("Mira", "status"),
            "What is it doing?": None, "What are you doing?": None, "What did they say?": None, "What is everyone working on?": None, "What did task 12 say?": None,
            "What did I say?": None, "What is Goblin doing?": None, "What are Mira and Ann doing?": None, "What did Mira say about the tests?": None, "How are you doing?": None,
            "What is Home doing?": None, "What are the agents doing?": None, "What's the latest?": None, "What is the agent on Goblin doing?": None,
        }.items():
            with self.subTest(words): self.assertEqual(whom.asked_about(words, self.side), asked and dict(zip(("name", "what"), asked, strict=True)))

    def test_a_question_about_the_agent_just_talked_about(self):
        for words, what in {"What did the project agent say last?": "messages", "And what is that agent doing?": "status", "What's the latest from the agent?": "messages",
                            "What did the other agent say?": None, "What did the agent on Goblin say?": None, "What did it say?": None, "Tell the agent to go on.": None}.items():
            with self.subTest(words): self.assertEqual(whom.asked_about_the_agent(words), what)

    def test_a_question_about_a_task(self):
        for words, task in {"What's the status of the voice task?": "voice", "How is the rain chart task going?": "rain chart", "Okay, how's my login task coming along?": "login",
                            "What is the status of the other task?": None, "What's the status of the current task?": None, "How is the first task going?": None,
                            "What's the status of the task?": None, "What is the status of the 2020 task?": None, "How is Mira's task going?": None,
                            "What's the status of the voice task and the rain task?": None}.items():
            with self.subTest(words): self.assertEqual(whom.asked_to_find(words), task and {"kind": "task", "words": task})

    def test_a_question_that_waits_is_looked_for_by_what_it_is_about(self):
        for words, about in {"What's the question about the logo?": "logo", "What is the question about paging?": "paging", "What was the question on the old snapshots?": "old snapshots",
                             "What's the question about?": None, "What's the question about it?": None, "What's the question about the other one?": None,
                             "What's the question about the logo and what does Mira say?": None, "What's the question here?": None}.items():
            with self.subTest(words): self.assertEqual(whom.asked_to_find(words), about and {"kind": "request", "words": about})

    def test_the_users_name_wins(self):
        for name, words, sent, right in (
                ("Build Relay", "Tell Relay fixer to go on.", 0, "Relay fixer"), ("Project agent for Build Relay", "Tell relay fixer to go on.", 0, "relay fixer"),
                ("Shop builder", "Tell shopbuilder to go on.", 0, "Shop builder"), ("Relay fixer", "Tell Relay fixer on Goblin to go on.", 0, "Relay fixer on Goblin"),
                ("Build", "Tell Build's agent to go on.", 0, "Build"), ("Ann", "Tell Mira to stop and tell Ann to go on.", 1, "Ann"), ("Quill", "Tell Mira to stop and tell Ann to go on.", 1, None),
                ("Build Relay", "Tell Relay fixer to go on.", 1, None), ("Relay fixer", "Tell it to go on.", 0, "Relay fixer")):
            with self.subTest(f"{name}: {words}"): self.assertEqual(whom.right_name(name, words, self.side, sent), right)

    def test_whether_the_user_may_have_changed_their_mind(self):
        for words in ("Tell Shop builder to delete the old tests. No wait, don't.", "Tell Shop builder to delete the old tests. Hmm, no, don't do that.",
                      "Tell Shop builder to run the tests. No, I meant Relay fixer.", "Tell Shop builder to run the tests, wait, not Shop builder, Relay fixer.",
                      "Tell Shop builder to run the tests. No, sorry, tell Relay fixer.", "Tell Shop builder, no, Relay fixer to run the tests.",
                      "Tell Shop builder to run the tests. Relay fixer.", "Tell Shop builder to run the tests, tell Relay fixer.", "tell shop builder to run the tests relay fixer",
                      "Tell Mira to go on and tell Relay fixer to stop.", "Open the chart and tell Shop builder to stop. No, Relay fixer.", "Send a message to Mira. No, Ann.",
                      "Tell Shop builder to run the tests, not the build.", "Tell Shop builder to run the tests, actually forget it.", "Let Shop builder know that it's done. Scratch that."):
            with self.subTest(words): self.assertTrue(whom.reconsidered(words, ["Shop builder", "Relay fixer"]))
        for words in ("Tell Shop builder to delete the old tests.", "No, tell Shop builder to stop.", "Okay. Tell Shop builder to go on.", "Let Relay fixer know that the key changed.",
                      "Send Relay fixer a message that the key changed.", "Send a message to Relay fixer.", "Tell Mira and Relay fixer to stop.", "What is Shop builder doing? Not much?"):
            with self.subTest(words): self.assertFalse(whom.reconsidered(words, ["Shop builder", "Relay fixer"]))

    def test_dorys_name_counts_after_a_correction_if_the_user_said_it(self):
        words = "Tell Shop builder to run the tests. No, I meant Relay fixer."
        for name, right in {"Relay fixer": "Relay fixer", "Relayfixer": "Relayfixer", "Shop builder": "Shop builder", "Relay fixer on Goblin": "Relay fixer on Goblin", "Build": None, "Quill": None}.items():
            with self.subTest(name): self.assertEqual(whom.right_name(name, words, self.side, 0), right)
        self.assertEqual(whom.right_name("Project agent for Build", "Tell Mira to stop. No, Build's agent.", self.side, 0), "Project agent for Build")

    def test_a_projects_name_is_its_agents_only_if_the_user_says_it_alone(self):
        self.assertTrue(whom.says_project("Build", "Tell build to go on.", self.side))
        self.assertFalse(whom.says_project("Build Relay", "Tell Relay fixer to go on.", self.side))

    def test_a_projects_agent_is_not_offered_for_another(self):
        relay, fixer = {"name": "Project agent for Build Relay"}, {"name": "Relay fixer"}
        self.assertEqual(whom.offer("Relay fixture", [relay, fixer]), fixer)
        self.assertIsNone(whom.offer("Build Relays", [relay]))
        self.assertEqual(whom.offer("agent for Build Relays", [relay]), relay)

    def test_a_name_that_is_nothing_like_it_is_not_a_choice(self):
        fixer, logo, contrast = ({"name": name} for name in ("Relay fixer", "Pick the new logo", "Fix dark mode contrast"))
        self.assertEqual(whom.like("Lost otter", [fixer, logo, contrast]), [])
        self.assertEqual(whom.like("logo", [fixer, logo, contrast]), [logo])
        self.assertEqual(whom.like("the dark mode", [fixer, logo, contrast]), [contrast])

    def test_other_ways_to_ask_for_a_message(self):
        for words, usual in {"Pass on to Relay fixer that the relay is down.": "Tell Relay fixer that the relay is down.", "Please relay to Mira that I'm out.": "Please tell Mira that I'm out.",
                             "Can you pass this on to the Shop builder, that it can go on?": "Can you tell the Shop builder that it can go on?", "Say to Relay fixer that it can go on.": "Tell Relay fixer that it can go on.", "Mention to Mira to stop.": "Tell Mira to stop.",
                             "Message Shop builder.": "Send a message to Shop builder.",
                             "Okay, message Shop builder": "Okay, send a message to Shop builder", "I want Shop builder to use the test cards.": "Tell Shop builder to use the test cards."}.items():
            with self.subTest(words): self.assertEqual(whom.in_usual_words(words, self.side), usual)
        for words in ("I want the footer to be blue.", "I want you to stop.", "I want to stop.", "I want it to run.", "I want Build Relay to look better.", "Message received.", "Say to me that it is done.", "Report the bug to Mira.", "Say that to me.", "Message me.", "Text for the footer.",
                      "Message Mira that I'm out.", "Pass.", "Pass the tests to go on.", "To Relay fixer.", "Relay fixer.", "What did Mira say?"):
            with self.subTest(words): self.assertEqual(whom.in_usual_words(words, self.side), words)

    def test_a_message_that_says_nothing(self):
        for text in ("To Relay fixer.", "Relay fixer", "Send a message.", "Please write a note", "Send a message to Relay fixer.",
                     "I want to send a message to someone."):
            with self.subTest(text): self.assertTrue(whom.says_nothing(text, "Relay fixer", "To Relay fixer."))
        for text in ("Stop.", "Yes.", "To Mira.", "Mira.", "Send a message to Mira.", "Relay fixer is done.", "Send a message when you are done.", "Send it."):
            with self.subTest(text): self.assertFalse(whom.says_nothing(text, "Relay fixer", "To Relay fixer."))
        self.assertFalse(whom.says_nothing("Send a message.", "Relay fixer", "Tell Relay fixer to send a message."))

    def test_a_message_that_the_user_didnt_give(self):
        for words in ("Send a message to all the working agents in Nightjar.", "Please send a message to the agent on the payment page.", "Can you write a note to everyone?"):
            with self.subTest(words): self.assertTrue(whom.says_nothing("Hey, what's up?", "Relay fixer", words))
        for words, text in {"Send a message to all the agents in Nightjar lunch is ready.": "Lunch is ready.", "Send a message to all the agents in Nightjar stop now.": "Stop now.", "Send a message to every agent saying stop.": "Stop.", "Send a message to the working agents, lunch is ready.": "Lunch is here.",
                            "Send a message to the working agents about lunch.": "It's lunch time.", "Tell every agent to stop.": "Stop.", "Lunch is ready.": "Lunch is ready."}.items():
            with self.subTest(words): self.assertFalse(whom.says_nothing(text, "Relay fixer", words))

    def test_another_name_after_an_unknown_one(self):
        for words, name in {"No, Relay fixer.": "Relay fixer", "I meant Relay fixer": "Relay fixer", "It's called Relay fixer.": "Relay fixer", "Sorry, the Relay fixer agent.": "Relay fixer",
                            "No.": None, "Never mind.": None, "No, thanks.": None, "What is Mira doing?": None, "No, the other one.": None, "No, what's waiting for me?": None}.items():
            with self.subTest(words): self.assertEqual(whom.instead(words, self.side), name)


if __name__ == "__main__":
    unittest.main()
