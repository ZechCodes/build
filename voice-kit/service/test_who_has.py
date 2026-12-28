import unittest

import dory_mode as M
from stand_ins import Conversation
from who_has import ANSWER, digits, number_of

AGENT = {"id": "agent-1", "name": "Paper Mill", "status": "idle", "project": "Pear", "device": "Workshop"}
TASK = {"id": "task-9", "name": "Fix the gate", "number": 212, "assignee": "Paper Mill", "project": "Pear", "device": "Workshop"}
QUEUED = {"status": "queued", "sent_to": {"agent": "Paper Mill", "device": "Workshop"}}
ASK = "Ask the agent working on task 212 to run the tests."


class Words(unittest.TestCase):
    def test_the_number_of_the_task_whose_agent_is_meant(self):
        for who in ("the agent working on task 212", "the agent on task #212", "whoever is on task 212", "whoever has task 212", "the agent that's working on number 212", "the agent assigned to task 212", "agent for task 212",
                    "the one who has task number 212", "the agent working on test 212", "the task 212 agent", "task 212's agent", "whoever's working on 212"):
            self.assertEqual(number_of(f"Ask {who} to run the tests."), "212", who)
        for words in ("Let the agent on task 212 know that I'm out.", "Can you send a message to the agent on task 212 saying go on?"): self.assertEqual(number_of(words), "212", words)

    def test_anyone_else(self):
        for words in ("Ask the agent working on the gate to run the tests.", "Ask Paper Mill to work on task 212.", "Who is working on task 212?", "Tell the agent on Workshop to look at task 212.", "Ask the project agent about task 212.",
                      "Tell the agent on task 212 and Paper Mill to stop."):
            self.assertIsNone(number_of(words), words)


    def test_a_number_as_the_answer(self):
        for words in ("Task 212.", "Yes, task 212.", "#212", "212.", "The one on task 212.", "The agent working on task 212, please.", "To task 212's agent."): self.assertEqual(digits(ANSWER.fullmatch(words)), "212", words)
        for words in ("2.", "Open task 212.", "Task 212 is done.", "Paper Mill.", "The one with 3 tasks."): self.assertIsNone(ANSWER.fullmatch(words), words)


class InAConversation(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.tasks, self.agents = [TASK], [AGENT]
        self.answers |= {"status": self.status, "send_instruction": QUEUED}

    def status(self, arguments):
        rows = self.tasks if arguments["name"] == "#212" else self.agents
        return {"status": "looked_up", "rows": rows, "total": len(rows)}

    def sends_slowly(self, sent=QUEUED):
        """Looking something up is quick, but a message may wait for the user."""
        M.NUDGE = 10   # No "I'm looking that up." before the message is on its way, however busy the computer is.

        def send(arguments):
            self.takes, M.NUDGE = .8, .4
            return sent

        def status(arguments):
            self.takes = .01
            return self.status(arguments)
        self.answers |= {"status": status, "send_instruction": send}

    def sent(self): return [(arguments["agent"], arguments["text"]) for name, arguments in self.called() if name == "send_instruction"]

    async def test_the_message_goes_to_whoever_has_the_task(self):
        self.replies["Ask the agent"] = 'send("Paper Mill", "Run the tests.")'
        await self.ask(ASK)
        self.assertEqual(self.sent(), [("agent-1", "Run the tests.")])
        self.assertIn('send(\\"Paper Mill\\", ', self.helpers.forms[-1])

    async def test_voice_names_the_task_while_it_waits_and_when_it_is_sent(self):
        """A number that was heard wrong is then heard at once."""
        self.replies |= {"on task 212": 'send("Paper Mill", "Run the tests.")', "Tell Paper Mill": 'send("Paper Mill", "Go on.")'}
        for words, waits in ((ASK, "I'm asking Paper Mill, on task 212, to run the tests."),
                             ("Tell whoever is on task 212 not to run the tests.", "I'm telling Paper Mill, on task 212, not to run the tests."),
                             ("Tell the agent on task 212 that I'm out.", "I'm sending that to Paper Mill, on task 212."),
                             ("Ask the agent on task 212 to wait for me.", "I'm sending that to Paper Mill, on task 212.")):
            self.sends_slowly()
            self.helpers.spoken.clear()
            await self.ask(words)
            self.assertEqual(self.helpers.spoken, [waits, "I've sent that to Paper Mill, on task 212."])
        await self.ask("Tell Paper Mill to go on.")
        self.assertEqual(self.helpers.spoken[-1], "I've sent that to Paper Mill.")

    async def test_the_task_is_named_even_after_another_waiting_sentence(self):
        """With Ask on, the user hears it before they approve the message."""
        self.replies["on task 212"] = 'send("Paper Mill", "Run the tests.")'
        self.answers["send_instruction"], self.takes = None, .4
        await self.hear(ASK, True)
        await self.until(lambda: len(self.helpers.spoken) > 1, 4.0)
        self.assertEqual(self.helpers.spoken, ["I'm looking that up.", "I'm asking Paper Mill, on task 212, to run the tests."])

    async def test_a_yes_to_voices_question_sends_it(self):
        self.replies |= {"Ask the agent": "Do you want me to ask Paper Mill to run the tests?", "Yes.": 'send("Paper Mill", "Run the tests.")'}
        self.tasks = []
        await self.ask(ASK)
        self.assertEqual(self.sent(), [])
        self.tasks = [TASK]
        await self.ask("Yes.")
        self.assertEqual(self.sent(), [("agent-1", "Run the tests.")])

    async def test_a_number_answers_which_agent(self):
        self.replies |= {"Ask one of": "Which one do you mean?", "Task 212.": 'send("Paper Mill", "Run the tests.")'}
        for yes in (0, 1, 2):
            await self.ask("Ask one of the agents to run the tests.")
            for _ in range(yes): await self.ask("Yes.")
            await self.ask("Task 212.")
            self.assertEqual(self.sent(), [("agent-1", "Run the tests.")] * (yes + 1))
            self.assertEqual(self.helpers.spoken[-1], "I've sent that to Paper Mill, on task 212.")

    async def test_a_number_that_no_task_has(self):
        """ "Task two one two" is often heard as 202."""
        self.replies |= {"Task 212.": 'send("Paper Mill", "Run the tests.")', "Paper Mill.": 'send("Paper Mill", "Run the tests.")'}
        for times, answer in enumerate(("Task 212.", "Paper Mill."), 1):
            self.answers["status"] = {"error": "no_exact_match", "choices": []}
            await self.ask("Ask the agent working on task 202 to run the tests.")
            self.assertEqual(self.helpers.spoken[-1], "I can't find task 202. Which task do you mean?")
            await self.ask("Yes.")
            self.assertEqual(self.helpers.spoken[-1], "I can't find task 202. Which task do you mean?")
            self.answers["status"] = self.status
            await self.ask(answer)
            self.assertEqual(len(self.sent()), times, answer)

    async def test_a_number_is_no_answer_to_another_question(self):
        """Then it's what they should be told, or something else."""
        self.replies |= {"Tell the agent": "What should I tell the agent?", "Task 212.": "Okay."}
        await self.ask("Tell the agent something.")
        await self.ask("Task 212.")
        self.assertEqual((self.sent(), self.count("agent_of_task")), ([], 0))

    async def test_nobody_is_guessed(self):
        other = {**AGENT, "id": "agent-2"}
        for tasks, agents, said in (([{**TASK, "assignee": None}], [], "Nobody has task 212. Which agent do you mean?"), ([TASK], [AGENT, other], "Which agent do you mean?"), ([TASK], [], "Which agent do you mean?")):
            self.tasks, self.agents = tasks, agents
            await self.ask(ASK)
            self.assertEqual((self.sent(), self.helpers.spoken[-1]), ([], said))


if __name__ == "__main__": unittest.main()
