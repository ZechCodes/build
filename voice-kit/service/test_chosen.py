"""Whom the user has already said they mean, in whole conversations: `python -m unittest test_chosen`."""
import asyncio

from stand_ins import NOTHING_OPEN, Conversation

BUILDS = {"error": "ambiguous", "hint": "Ask which, then use the ID of that choice.", "choices": [
    {"id": f"agent-{n}", "name": "Project agent for Quince", "project": "Quince", "device": device} for n, device in enumerate(("Attic", "Workshop"))]}
WHICH = "Do you mean the project agent for Quince on Attic or on Workshop?"
QUINCE = {"id": "project-2", "name": "Quince", "device": "Workshop"}
SENT = {"status": "queued", "sent_to": {"agent": "Project agent for Quince", "project": "Quince", "device": "Attic"}}
SEND = 'send("Project agent for Quince", "The tests broke.")'


class Chosen(Conversation):
    def told(self): return [arguments for name, arguments in self.called() if name == "send_instruction"]

    async def choose(self, words="Attic."):
        """The user is asked which one they mean, and says it."""
        self.answers["send_instruction"], self.replies["Tell Quince"] = BUILDS, SEND
        await self.ask("Tell Quince's agent that the tests broke.")
        self.assertEqual(self.helpers.spoken[-1], WHICH)
        self.answers["send_instruction"] = SENT
        await self.ask(words)
        self.assertEqual(self.told()[-1]["agent"], "agent-0")

    async def test_the_same_question_is_not_asked_again(self):
        await self.choose()
        self.replies["joke"] = "No."
        await self.ask("Tell me a joke.")
        await self.ask("Tell Quince's agent that the tests broke again.")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Attic")
        self.assertIn("on Attic", self.helpers.spoken[-1])

    async def test_a_device_in_the_words_counts_more(self):
        await self.choose()
        await self.ask("Tell Quince's agent on the workshop that the tests broke again.")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Workshop")
        await self.ask("Tell Quince's agent that the tests broke once more.")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Workshop")

    async def test_the_choice_holds_for_lookups(self):
        await self.choose()
        self.answers["recent_messages"] = {"messages": [{"text": "All done."}]}
        self.replies |= {"say?": 'read("Project agent for Quince", "messages")', "All done": "It said all done."}
        await self.ask("What did Quince's agent say?")
        self.assertEqual(self.called()[-1], ("recent_messages", {"agent": "Project agent for Quince on Attic"}))

    async def test_the_project_agent_is_the_one_just_spoken_of(self):
        await self.choose()
        self.replies["let the project agent know"] = 'send("the project agent", "The tests broke.")'
        await self.ask("And let the project agent know that the tests broke again.")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Attic")

    async def test_or_else_that_of_the_open_project(self):
        self.answers |= {"get_context": {**NOTHING_OPEN, "project": QUINCE}, "send_instruction": SENT}
        self.replies["ask the project agent"] = 'send("the project agent", "What is left to do?")'
        await self.ask("Can you ask the project agent what is left to do?")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Workshop")

    async def test_the_open_project_settles_which_of_two(self):
        self.answers |= {"get_context": {**NOTHING_OPEN, "project": QUINCE}, "send_instruction": {**SENT, "sent_to": {**SENT["sent_to"], "device": "Workshop"}}}
        self.replies["Tell Quince"] = SEND
        await self.ask("Tell Quince's agent that the tests broke.")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Workshop")
        self.assertIn("on Workshop", self.helpers.spoken[-1])
        await self.ask("Tell Quince's agent on Attic that the tests broke.")
        self.assertEqual(self.told()[-1]["agent"], "Project agent for Quince on Attic")

    async def test_another_open_project_does_not(self):
        self.answers |= {"get_context": {**NOTHING_OPEN, "project": {**QUINCE, "name": "Pear"}}, "send_instruction": BUILDS}
        self.replies["Tell Quince"] = SEND
        await self.ask("Tell Quince's agent that the tests broke.")
        self.assertEqual((self.told()[-1]["agent"], self.helpers.spoken[-1]), ("Project agent for Quince", WHICH))

    async def test_the_message_does_not_repeat_the_request(self):
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
        for words, text in (("And let Paper Mill know that the tests broke.", "The tests broke."), ("Tell Paper Mill to run the tests.", "Run the tests."),
                            ("Tell Paper Mill to tell Mira that lunch is ready.", "Tell Mira that lunch is ready.")):
            self.replies |= {words: f'send("Paper Mill", "{words}")'}
            await self.ask(words)
            self.assertEqual(self.told()[-1]["text"], text)

    async def test_nor_does_it_when_it_says_them_or_me(self):
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
        self.replies["twice"] = 'send("Paper Mill", "Let me know that I had to say it twice.")'
        await self.ask("Let Paper Mill know that I had to say it twice.")
        self.assertEqual(self.told()[-1]["text"], "I had to say it twice.")
        self.replies["done"] = 'send("Paper Mill", "Let me know that it is done.")'
        await self.ask("Tell Paper Mill to let me know that it is done.")
        self.assertEqual(self.told()[-1]["text"], "Let me know that it is done.")

    async def test_a_message_to_be_passed_on_stays_whole(self):
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
        self.replies["pass"] = 'send("Paper Mill", "Tell Mira that lunch is ready.")'
        await self.ask("Tell Paper Mill to pass it on to Mira that lunch is ready.")
        self.assertEqual(self.told()[-1]["text"], "Tell Mira that lunch is ready.")

    async def test_naming_the_same_one_again_changes_nothing(self):
        await self.choose()
        await asyncio.sleep(1.3)  # Longer than an echo takes. Nobody can say all of that sooner.
        await self.ask("I mean the project agent for Quince on Attic.")
        self.assertEqual((self.helpers.spoken[-1], len(self.told())), ("Yes, it went to the project agent for Quince on Attic.", 2))

    async def test_an_agent_with_only_its_name_can_be_named_again_too(self):
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Paper Mill", "device": "Attic"}}
        self.replies["Tell Paper"] = 'send("Paper Mill", "The tests broke.")'
        await self.ask("Tell Paper Mill that the tests broke.")
        await asyncio.sleep(.8)
        await self.ask("I mean Paper Mill.")
        self.assertEqual((self.helpers.spoken[-1], len(self.told())), ("Yes, it went to Paper Mill on Attic.", 1))
