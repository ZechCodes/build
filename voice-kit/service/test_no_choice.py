import types, unittest

from no_choice import NOT_DONE, NOT_SENT, only_agrees, question_in, wants_choice
from stand_ins import Conversation

ASK, WHICH = "Ask one of the agents to run the tests.", "Which one are you referring to?"
SEND = 'send("Paper Mill", "Run the tests.")'


class Words(unittest.TestCase):
    def test_a_yes_cant_answer_these(self):
        for question in (WHICH, "Which agent do you mean?", "Sorry, which agent?", "Who should I send it to?", "And who is it for?", "Do you mean Relay fixer or Shop builder?", "Can you tell me which one?",
                         "Do you mean one of these?"):
            self.assertTrue(wants_choice(question, "Ask the agent to stop."), question)

    def test_a_yes_can_answer_these(self):
        for question in ("Do you want me to ask Paper Mill to run the tests?", "Do you mean Relay fixer?", "Should I tell the agent who has task 212?", "Should I ask Paper Mill, which is working on it?", "Should I send it or not?",
                         "Do you want the ones that are working or all of them?"):
            self.assertFalse(wants_choice(question, "Ask the agent to stop."), question)
        self.assertFalse(wants_choice("Should I ask Paper Mill to run the tests or the build?", "Ask Paper Mill to run the tests or the build."))

    def test_only_words_that_agree(self):
        for words in ("Yes.", "Yes, please.", "Yeah, go ahead and send it.", "Okay.", "Yes, that one."): self.assertTrue(only_agrees(words), words)
        for words in ("", "No.", "Yes, Paper Mill.", "Yes, the first one.", "Task 212.", "Yes, the one on Goblin.", "Okay, thanks."): self.assertFalse(only_agrees(words), words)

    def test_the_question_may_be_followed_by_one_sentence(self):
        said = [types.SimpleNamespace(text=text) for text in (WHICH, "I found three.", "Two are idle.")]
        self.assertEqual((question_in(said[:1]), question_in(said[:2]), question_in(said), question_in([])), (WHICH, WHICH, "", ""))


class InAConversation(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
        self.replies |= {ASK: f"{WHICH} I found three working agents.", "Yes.": SEND, "Yes, go ahead": SEND, "Paper Mill.": SEND}

    async def test_a_question_that_was_said_isnt_said_again(self):
        await self.ask(ASK)
        self.assertEqual((self.helpers.spoken, self.count("corrected")), ([WHICH, "I found three working agents."], 0))

    async def test_a_yes_doesnt_pick_one(self):
        await self.ask(ASK)
        await self.ask("Yes.")
        self.assertEqual((self.changes(), self.helpers.spoken[2:]), ([], [WHICH]))
        await self.ask("Yes, go ahead and send it.")
        self.assertEqual((self.changes(), self.helpers.spoken[3:]), ([], [NOT_SENT]))
        await self.ask("Yes, please send it.")
        self.assertEqual((self.changes(), self.helpers.spoken[4:]), ([], [NOT_SENT]))

    async def test_the_name_does(self):
        await self.ask(ASK)
        await self.ask("Yes.")
        await self.ask("Paper Mill.")
        self.assertEqual([arguments["text"] for name, arguments in self.called() if name == "send_instruction"], ["Run the tests."])

    async def test_a_list_to_pick_from_isnt_read_out_twice(self):
        self.replies["Ask the agent on"] = "Do you mean one of these? Shop sign, Paper route, or Hourly rain."
        await self.ask("Ask the agent on that chart to run the tests.")
        await self.ask("Yes.")
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], "Which one do you mean?"))

    async def test_something_else_isnt_called_a_message(self):
        self.replies["Which chart"] = "Do you mean the red one or the blue one?"
        await self.ask("Which chart is mine?")
        for _ in range(2): await self.ask("Yes.")
        self.assertEqual(self.helpers.spoken[1:], ["Do you mean the red one or the blue one?", NOT_DONE])


if __name__ == "__main__": unittest.main()
