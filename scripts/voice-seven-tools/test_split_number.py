import asyncio, unittest
from types import SimpleNamespace

import hearing as H
from dory_mode import Request
from dory_words import heard
from split_number import JoinsNumbers, heard_number
from stand_ins import Conversation

THERE = {"status": "looked_up", "rows": [{"id": "task-9", "name": "Fix the gate", "number": 212}], "total": 1}
NOT_THERE = {"error": "no_exact_match", "choices": []}


class Words(unittest.TestCase):
    def test_ask_heard_as_asked(self):
        self.assertEqual(heard("asked the agent on task five to run the tests"), "Ask the agent on task 5 to run the tests.")
        self.assertEqual(heard("as the agent working on test two hundred twelve to run the tests"), "Ask the agent working on test 212 to run the tests.")
        self.assertEqual(heard("as the project agent to stop"), "Ask the project agent to stop.")
        for words in ("As the agent finishes, tell it to stop.", "As the agent on Workshop is out, ask Paper Mill.", "As I said, ask the agent to stop."): self.assertEqual(heard(words), words)
        for words in ("Asked the agent about it.", "I asked the agent to run the tests."): self.assertEqual(heard(words), words)

    def test_two_halves_are_found(self):
        for words, whole, meant in (("Open task 2 and 12.", 212, "task 212"), ("Open review 2 and 5.", 205, "review 205"), ("Is number 2 and one done?", 201, "number 201"), ("Open task #3 40", 340, "task #340")):
            found = heard_number(words)
            self.assertEqual((found.whole, found.meant), (whole, meant), words)

    def test_three_digits_said_one_by_one_are_one_number(self):
        for words, whole, meant in (("Open task 2 one 2.", 212, "task 212"), ("Open task 2 2 5.", 225, "task 225"), ("Is number 2 oh 5 done?", 205, "number 205"), ("Open review 3 zero one.", 301, "review 301"), ("Open task one 2 3.", 123, "task 123")):
            found = heard_number(words)
            self.assertEqual((found.whole, found.meant, found.sure), (whole, meant, True), words)

    def test_other_numbers_are_left_alone(self):
        for words in ("Open task 212.", "Open tasks 2 and 12.", "Open task 12 and 2.", "Open task 2 and 120.", "Open task 2 and the chart.", "Open task 2 and 12 and review 3 and 4.", "Paint 2 and 12 gates."):
            self.assertIsNone(heard_number(words), words)

    def test_what_parakeet_makes_of_a_number_after_task(self):
        for words, meant, sure in (("Ask the agent working on test two hundred twelve to run the tests", "task 212", True), ("Tell the agent on task two onetwo that I'm out", "task 212", True), ("Who has tossed task twotwo five", "task 225", True),
                                   ("Ask the agent on tas threeforty five to stop", "task 345", True), ("Who is working on task twond twelve", "task 212", False), ("Ask the agent on task tune twelve to stop", "task 212", False),
                                   ("Tell whoever has test two and twelve to stop", "task 212", False), ("Ask the agent on task five or seven to stop", "task 507", False), ("Okentask two or three three", "task 2033", False),
                                   ("Open tests two hundred twelve", "task 212", True), ("Open task fivezero seven", "task 507", True), ("Open task twenty twenty", "task 2020", True)):
            found = heard_number(heard(words))
            self.assertEqual(found and (found.meant, found.sure), (meant, sure), (words, heard(words)))

    def test_the_word_test_is_left_alone_elsewhere(self):
        for words in ("Tell Paper Mill to run test two hundred twelve.", "Ask the agent on the gate to run tests two and twelve.", "Run test two one two.", "Did test two hundred twelve pass?", "What does test five or six do?", "Ask the agent on task 212 to run test 5."):
            self.assertIsNone(heard_number(heard(words)), words)

    def test_only_words_made_of_numbers_are_taken_apart(self):
        self.assertEqual(heard("Ask the agent on task two twelvepm to go on"), heard("Ask the agent on task two twelve to go on"))
        self.assertIn("pm", heard("Tell the agent on task two that lunch is at twelvepm"))
        self.assertEqual(heard("The onetwo and threeforty."), heard("The one two and three forty."))
        for words in ("Someone often weighs a tentone.", "Bone tone."): self.assertEqual(heard(words), words)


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

    async def test_two_halves_that_are_the_same_are_no_choice(self):
        self.answers["status"] = NOT_THERE
        await self.ask("Open task two and two")
        self.assertEqual((self.opened(), self.helpers.spoken[-1]), ([], "Which task number do you mean?"))

    async def test_the_first_half_isnt_opened_while_the_rest_is_on_its_way(self):
        H.SURE = 1.0   # The rest comes in time, however busy the computer is.
        self.answers["status"] = THERE
        await self.hear("Open task two")
        await self.until(lambda: self.count("request") == 1)
        await asyncio.sleep(.03)
        await self.hear("Open task two and twelve", True)
        await self.until(lambda: self.helpers.spoken)
        self.assertEqual((self.opened(), self.helpers.spoken), (["#212"], ["Task 212 is open."]))

    async def test_the_first_half_isnt_opened_in_the_moment_when_the_rest_comes(self):
        """The rest may bring its end mark with it, before the request with the first half is given up."""
        numbers, r = JoinsNumbers(), Request("open task two", "Open task 2.")
        numbers.hearing = SimpleNamespace(text="open task two and twelve", sure=lambda: True)
        with self.assertRaises(TimeoutError): await asyncio.wait_for(numbers.whole_number(r), .2)
        numbers.hearing.text = r.raw
        await asyncio.wait_for(numbers.whole_number(r), .2)

    async def test_a_task_with_one_digit_is_opened_once_nothing_follows(self):
        await self.hear("Open task two")
        await self.until(lambda: self.count("answered") == 1)
        self.assertEqual((self.opened(), self.helpers.spoken), (["#2"], ["Task 2 is open."]))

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

    async def test_a_task_heard_as_a_test_is_the_task_if_there_is_one(self):
        self.answers["status"] = THERE
        await self.ask("Open test two hundred twelve")
        self.assertEqual(self.opened(), ["#212"])

    async def test_a_test_with_no_such_task_stays_a_test(self):
        self.answers["status"] = NOT_THERE
        await self.ask("Open test two hundred twelve")
        self.assertEqual(self.opened(), ["test 212"])

    async def test_the_words_of_a_message_stay_as_they_are(self):
        self.answers |= {"status": THERE, "send_instruction": {"status": "queued", "sent_to": {"agent": "Paper Mill"}}}
        self.replies |= {"Tell Paper Mill": 'send("Paper Mill", "Look at task 2 and 12.")', "[Result": "Sent."}
        await self.ask("Tell Paper Mill to look at task two and twelve")
        self.assertEqual([arguments["text"] for name, arguments in self.called() if name == "send_instruction"], ["Look at task 2 and 12."])


if __name__ == "__main__": unittest.main()
