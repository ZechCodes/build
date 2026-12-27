"""Words that make no sense, in whole conversations: `python -m unittest test_unclear`."""
import unittest

import echo as E
from stand_ins import Conversation
from unclear import BOTH_TALKED, DIDNT_CATCH


class Unclear(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.replies |= {"Heavy rain": "Which project do you mean?", "She left": "What should I send?", "Told you": "Which agent is that?", "Tuesday then": "Do you want a task?",
                         "Paper Mill to go on": 'send("Paper Mill", "Go on.")', "Create": "What should it be called?", "Fix the menu": "In which project?"}
        self.answers["send_instruction"] = {"status": "queued"}

    async def hear_noise(self, *words):
        for one in words or ("Heavy rain across the north.", "She left on the train.", "Told you about it.", "Tuesday then it was."): await self.ask(one)

    async def test_voice_asks_once_then_says_so_once_then_is_quiet(self):
        await self.hear_noise()
        self.assertEqual(self.helpers.spoken, ["Which project do you mean?", DIDNT_CATCH])

    async def test_a_clear_request_is_dealt_with_as_always(self):
        await self.hear_noise()
        await self.ask("Tell Paper Mill to go on.")
        self.assertIn("sent that to Paper Mill", self.helpers.spoken[-1])
        await self.hear_noise("Heavy rain across the north.", "She left on the train.")
        self.assertEqual(self.helpers.spoken[-2:], ["Which project do you mean?", DIDNT_CATCH])

    async def test_what_is_missing_from_a_clear_request_is_still_asked_for(self):
        await self.hear_noise()
        await self.ask("Create a task.")
        await self.ask("Fix the menu.")
        self.assertEqual(self.helpers.spoken[-2:], ["What should it be called?", "In which project?"])
        await self.hear_noise("She left on the train.")
        await self.hear_noise("Told you about it.")
        self.assertEqual(len(self.helpers.spoken), 5)

    async def test_a_statement_is_said_but_does_not_start_it_anew(self):
        self.replies["glue is dry"] = "Good to hear."
        await self.hear_noise("Heavy rain across the north.", "The glue is dry.", "She left on the train.", "Told you about it.")
        self.assertEqual(self.helpers.spoken, ["Which project do you mean?", "Good to hear.", DIDNT_CATCH])

    async def test_a_clear_request_that_dory_does_not_understand_is_not_asked_about_for_ever(self):
        self.replies |= dict.fromkeys(("What does it want", "What is that"), "I'm not sure what you mean. Could you tell me more?")
        await self.hear_noise("What does it want?", "What is that?", "What does it want?")
        self.assertEqual(self.helpers.spoken, ["I'm not sure what you mean.", "Could you tell me more?", DIDNT_CATCH, DIDNT_CATCH])

    async def test_nothing_is_added_to_what_was_said_already(self):
        self.replies["on Tuesday"] = "You're welcome. Is there anything else I can help you with?"
        await self.hear_noise("Heavy rain across the north.", "The bus on Tuesday was late.")
        self.assertEqual(self.helpers.spoken, ["Which project do you mean?", "You're welcome."])

    async def test_what_a_television_says_is_not_sent_once_nothing_made_sense(self):
        self.replies |= {"winter penalty": 'send("Paper Mill", "The final winter penalty.")', "[Result of send": "What should I send?"}
        await self.hear_noise("Heavy rain across the north.", "She left on the train.", "The final winter penalty.")
        self.assertEqual(self.helpers.spoken, ["Which project do you mean?", DIDNT_CATCH])
        self.assertNotIn("send_instruction", self.called())


class BothTalked(Conversation):
    """The user talked while voice did, and only the end of it wasn't lost."""
    async def asyncSetUp(self):
        await super().asyncSetUp()
        E.LATEST = 60
        self.replies |= {"What is there": "The other is about deleting old snapshots.", "reviews for backup": "Got it.", "Which tasks": "Two of them are.",
                         "Which one": "Do you mean the red shelf or the blue shelf?", "Paper Mill please": "Paper Mill it is."}
        await self.ask("What is there?")

    async def test_voice_asks_for_it_again(self):
        await self.ask("the other is about deleting old snapshots and reviews for backup")
        self.assertEqual((self.helpers.spoken[-1], len(self.helpers.read)), (BOTH_TALKED, 1))
        await self.ask("Which tasks are in review?")
        self.assertEqual(self.helpers.spoken[-1], "Two of them are.")

    async def test_voice_does_not_ask_that_twice_in_a_row(self):
        await self.ask("the other is about deleting old snapshots and reviews for backup")
        await self.ask("sorry we were both talking and reviews for backup")
        self.assertNotEqual(self.helpers.spoken[-1], BOTH_TALKED)

    async def test_a_request_that_is_whole_is_dealt_with(self):
        await self.ask("the other is about deleting old snapshots which tasks are in review?")
        self.assertEqual(self.helpers.spoken[-1], "Two of them are.")

    async def test_an_answer_to_a_question_is_one(self):
        await self.ask("Which one do you mean?")
        await self.ask("do you mean the red shelf or the blue shelf Paper Mill please")
        self.assertEqual(self.helpers.spoken[-1], "Paper Mill it is.")


if __name__ == "__main__": unittest.main()
