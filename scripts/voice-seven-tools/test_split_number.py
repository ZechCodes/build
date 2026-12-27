import unittest

from split_number import halves
from stand_ins import Conversation

THERE = {"status": "looked_up", "rows": [{"id": "task-9", "name": "Fix the gate", "number": 212}], "total": 1}
NOT_THERE = {"error": "no_exact_match", "choices": []}


class Words(unittest.TestCase):
    def test_two_halves_are_found(self):
        for words, whole, meant in (("Open task 2 and 12.", 212, "task 212"), ("Open review 2 and 5.", 205, "review 205"), ("Is number 2 and one done?", 201, "number 201"), ("Open task #3 40", 340, "task #340")):
            found = halves(words)
            self.assertEqual((found.whole, found.meant), (whole, meant), words)

    def test_three_digits_said_one_by_one_are_one_number(self):
        for words, whole, meant in (("Open task 2 one 2.", 212, "task 212"), ("Open task 2 2 5.", 225, "task 225"), ("Is number 2 oh 5 done?", 205, "number 205"), ("Open review 3 zero one.", 301, "review 301"), ("Open task one 2 3.", 123, "task 123")):
            found = halves(words)
            self.assertEqual((found.whole, found.meant, found.spelled), (whole, meant, True), words)

    def test_other_numbers_are_left_alone(self):
        for words in ("Open task 212.", "Open tasks 2 and 12.", "Open task 12 and 2.", "Open task 2 and 120.", "Open task 2 and the chart.", "Open task 2 and 12 and review 3 and 4.", "Paint 2 and 12 gates."):
            self.assertIsNone(halves(words), words)


class InAConversation(Conversation):
    def opened(self): return [arguments["name"] for name, arguments in self.called() if name == "navigate"]

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["navigate"] = {"status": "opened"}

    async def test_the_task_with_the_whole_number_is_opened(self):
        self.answers["status"] = THERE
        await self.ask("Open task two and twelve")
        self.assertEqual((self.opened(), self.helpers.read, self.helpers.spoken), (["#212"], [], ["Task 212 is open."]))
        self.assertIn("Open task 212.", self.remembered())

    async def test_without_such_a_task_voice_asks_and_opens_nothing(self):
        for answer in (NOT_THERE, {"error": "failed"}):
            self.answers["status"] = answer
            await self.ask("Open task two and twelve")
            self.assertEqual((self.opened(), self.helpers.spoken[-1]), ([], "Do you mean task 2 or task 12?"))

    async def test_a_number_said_digit_by_digit_is_opened(self):
        self.answers["status"] = THERE
        await self.ask("Open task two one two")
        self.assertEqual((self.opened(), self.helpers.spoken), (["#212"], ["Task 212 is open."]))

    async def test_without_a_task_with_those_digits_voice_says_so(self):
        self.answers["status"] = NOT_THERE
        await self.ask("Open task two one two")
        self.assertEqual((self.opened(), self.helpers.spoken), ([], ["I can't find task 212. Which task do you mean?"]))

    async def test_a_change_to_a_number_said_digit_by_digit_needs_no_question(self):
        self.answers["status"] = THERE
        self.replies |= {"Approve task 212": "Which part?"}
        await self.ask("Approve task two one two")
        self.assertNotIn("Do you mean task 212?", self.helpers.spoken)

    async def test_a_question_is_about_the_whole_number(self):
        self.answers["status"] = THERE
        self.answers["read_task"] = {"status": "looked_up", "body": "It squeaks."}
        self.replies |= {"task 212 about": 'read("#212", "details")', "squeaks": "The gate squeaks."}
        await self.ask("What is task two and twelve about?")
        self.assertEqual(self.helpers.spoken, ["The gate squeaks."])

    async def test_a_change_is_asked_about_first(self):
        self.answers["status"] = THERE
        await self.ask("Approve task two and twelve")
        self.assertEqual((self.changes(), self.helpers.spoken), ([], ["Do you mean task 212?"]))
        self.assertIn("Approve task 212.", self.remembered())  # So "yes" is about that one.

    async def test_the_agent_on_such_a_task_is_asked_about_too(self):
        self.answers["status"] = THERE
        await self.ask("Tell the agent on task two and twelve to add a test")
        self.assertEqual((self.changes(), self.helpers.spoken), ([], ["Do you mean task 212?"]))
        self.assertIn("Tell the agent on task 212 to add a test.", self.remembered())

    async def test_the_words_of_a_message_stay_as_they_are(self):
        self.answers |= {"status": THERE, "send_instruction": {"status": "queued", "sent_to": {"agent": "Paper Mill"}}}
        self.replies |= {"Tell Paper Mill": 'send("Paper Mill", "Look at task 2 and 12.")', "[Result": "Sent."}
        await self.ask("Tell Paper Mill to look at task two and twelve")
        self.assertEqual([arguments["text"] for name, arguments in self.called() if name == "send_instruction"], ["Look at task 2 and 12."])


if __name__ == "__main__": unittest.main()
