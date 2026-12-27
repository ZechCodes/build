import unittest

from stand_ins import Conversation
from who_has import number_of

AGENT = {"id": "agent-1", "name": "Paper Mill", "status": "idle", "project": "Pear", "device": "Workshop"}
TASK = {"id": "task-9", "name": "Fix the gate", "number": 212, "assignee": "Paper Mill", "project": "Pear", "device": "Workshop"}
ASK = "Ask the agent working on task 212 to run the tests."


class Words(unittest.TestCase):
    def test_the_number_of_the_task_whose_agent_is_meant(self):
        for who in ("the agent working on task 212", "the agent on task #212", "whoever is on task 212", "whoever has task 212", "the agent that's working on number 212", "the agent assigned to task 212", "agent for task 212",
                    "the one who has task number 212", "the task 212 agent", "task 212's agent", "whoever's working on 212"):
            self.assertEqual(number_of(f"Ask {who} to run the tests."), "212", who)
        for words in ("Let the agent on task 212 know that I'm out.", "Can you send a message to the agent on task 212 saying go on?"): self.assertEqual(number_of(words), "212", words)

    def test_anyone_else(self):
        for words in ("Ask the agent working on the gate to run the tests.", "Ask Paper Mill to work on task 212.", "Who is working on task 212?", "Tell the agent on Workshop to look at task 212.", "Ask the project agent about task 212.",
                      "Tell the agent on task 212 and Paper Mill to stop."):
            self.assertIsNone(number_of(words), words)


class InAConversation(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.tasks, self.agents = [TASK], [AGENT]
        self.answers |= {"status": self.status, "send_instruction": {"status": "queued", "sent_to": {"agent": "Paper Mill", "device": "Workshop"}}}

    def status(self, arguments):
        rows = self.tasks if arguments["name"] == "#212" else self.agents
        return {"status": "looked_up", "rows": rows, "total": len(rows)}

    def sent(self): return [(arguments["agent"], arguments["text"]) for name, arguments in self.called() if name == "send_instruction"]

    async def test_the_message_goes_to_whoever_has_the_task(self):
        self.replies["Ask the agent"] = 'send("Paper Mill", "Run the tests.")'
        await self.ask(ASK)
        self.assertEqual(self.sent(), [("agent-1", "Run the tests.")])
        self.assertIn('send(\\"Paper Mill\\", ', self.helpers.forms[-1])

    async def test_a_yes_to_voices_question_sends_it(self):
        self.replies |= {"Ask the agent": "Do you want me to ask Paper Mill to run the tests?", "Yes.": 'send("Paper Mill", "Run the tests.")'}
        self.tasks = []
        await self.ask(ASK)
        self.assertEqual(self.sent(), [])
        self.tasks = [TASK]
        await self.ask("Yes.")
        self.assertEqual(self.sent(), [("agent-1", "Run the tests.")])

    async def test_nobody_is_guessed(self):
        other = {**AGENT, "id": "agent-2"}
        for tasks, agents, said in (([{**TASK, "assignee": None}], [], "Nobody has task 212. Which agent do you mean?"), ([TASK], [AGENT, other], "Which agent do you mean?"), ([TASK], [], "Which agent do you mean?")):
            self.tasks, self.agents = tasks, agents
            await self.ask(ASK)
            self.assertEqual((self.sent(), self.helpers.spoken[-1]), ([], said))


if __name__ == "__main__": unittest.main()
