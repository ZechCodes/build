import unittest

from build_side import Side
from dory_words import promises
from several import ASKS_WHAT, Agent, group, how_it_went, says_told, who_for
from stand_ins import NOTHING_OPEN, Conversation

ROWS = [{"id": f"agent-{n}", "name": name, "project": "Pear", "device": "Workshop", "status": status}
        for n, (name, status) in enumerate({"Paper Mill": "working", "Shop sign": "working", "Hourly rain": "working", "Old well": "idle"}.items(), 1)]
TELL_ALL = "Tell every working agent in Pear to stop."
SEARCH = 'search("agent", status="working", place="Pear")'
SENT_TO_ALL = "I've sent that to Paper Mill, Shop sign and Hourly rain."


def send(name): return f'send("{name}", "Stop.")'


class Words(unittest.TestCase):
    def test_several(self):
        for words, which in {TELL_ALL: "every working agent in Pear", "Tell the idle agents in Pear to help.": "the idle agents in Pear", "Tell both of them to stop.": "both of them",
                             "Let everyone know that lunch is ready.": "everyone", "Find the tasks waiting on me and tell each agent to go ahead.": "each agent"}.items():
            self.assertEqual(group(words, Side(None)), which, words)

    def test_one(self):
        for words in ("Ask Mira to run all the tests.", "Tell one of the agents to stop.", "Ask any of the agents to help.", "Ask who has the payment page and ask them when it works.", "What are all the agents doing?",
                      "Ask the project's agent to stop.", "Tell the agent to stop everything."):
            self.assertIsNone(group(words, Side(None)), words)

    def test_what_they_should_do_says_nothing_of_who_they_are(self):
        for words, who in {"Tell every robot to save their work.": "Tell every robot", "Tell all agents that are working to stop.": "Tell all agents that are working"}.items(): self.assertEqual(who_for(words), who)
        for words in ("Tell all of them to stop if they are working.", "Let the agents know that work is over."): self.assertEqual(who_for(words), words)

    def test_whom_a_sentence_says_was_told(self):
        for words, is_one in {"I've told Mira.": True, "I've told Shop sign and Mira to stop.": True, "I've sent that to Mira.": True, "I've told Shop sign that Mira is done.": False, "I've asked Shop sign to help Mira.": False,
                              "I've told Shop sign about Mira's task.": False, "I've told Miranda.": False}.items():
            self.assertEqual(says_told(words, "Mira"), is_one, words)

    def test_how_it_went(self):
        a, b, c = map(Agent, "ABC")
        self.assertEqual(how_it_went([a], [], [b, c]), "I've sent that to A. I haven't told B and C.".replace("B and C", "B or C"))
        self.assertEqual(how_it_went([a, b], [c], []), "I've sent that to A and B. I'm not sure whether it reached C.")
        self.assertEqual(how_it_went([Agent(str(n)) for n in range(7)], [], [a], 8), "I've sent that to 7 agents. I haven't told 9 others.")
        self.assertEqual(how_it_went([], [], [a]), "I haven't sent that to anyone yet.")

    def test_what_is_promised(self):
        for sentence in ("Frame robot is idle, so I'll ask it to help.", "I will now tell both.", "Let me ask its project agent what's left.", "I'm going to send that to each of them."): self.assertTrue(promises(sentence), sentence)
        for sentence in ("I'll let you know.", "I'll tell you when it's done.", "Say who it's for and I'll send it.", "If you like, I'll ask it.", "I'll send it once you approve it.", "Should I ask it?", "Let me ask again with offset 8.", "Let me check their details.", "It says it will tell them."):
            self.assertFalse(promises(sentence), sentence)


    def test_asking_for_the_message(self):
        for sentence in ("What should I say?", "What would you like me to tell them?", "What message should I send?", "What do you want to say to them?", "Just tell me what to say.", "What should it say?", "What's the message?",
                         "What would you like them to know?", "What should they do?", "What exactly should I ask Mira?"): self.assertTrue(ASKS_WHAT.search(sentence), sentence)
        for sentence in ("What should I do?", "What would you like to do?", "What did Mira say?", "What's the message from Mira?", "Which one should I tell?", "What is it called?"): self.assertFalse(ASKS_WHAT.search(sentence), sentence)


class InAConversation(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["list_agents"] = lambda given: {"rows": [row for row in ROWS if given.get("status", row["status"]) == row["status"]], "total": len([row for row in ROWS if given.get("status", row["status"]) == row["status"]])}
        self.answers["send_instruction"] = self.sent
        self.replies |= {"Tell every": SEARCH, "Result of search": send("Paper Mill")}
        self.fails = {}

    def sent(self, given):
        name = given["agent"]
        return self.fails.get(name) or {"status": "queued", "sent_to": {"agent": name, "project": "Pear", "device": "Workshop"}}

    def told(self): return [given["agent"] for name, given in self.called() if name == "send_instruction"]

    async def test_one_of_two_with_the_same_name(self):
        """The project that the user named says which. Without one, they are asked."""
        mills = [ROWS[0], {**ROWS[0], "id": "agent-9", "project": "Plum"}]
        self.answers["send_instruction"] = lambda given: {"error": "ambiguous", "choices": mills} if given["agent"] == "Paper Mill" else {"status": "queued", "sent_to": mills[0] | {"agent": "Paper Mill"}}
        self.answers["get_context"] = {**NOTHING_OPEN, "project": {"id": "project-1", "name": "Pear", "device": "Workshop"}}
        self.replies |= {"Tell the working": 'search("agent", status="working")'}
        for request, told in {"Tell every working agent in Pear to stop.": ["Paper Mill", "agent-1"], "Tell every agent in this project to stop.": ["Paper Mill", "agent-1"], "Tell the working agents to stop.": ["Paper Mill"]}.items():
            with self.subTest(request):
                self.replies |= {"Not told yet": "I've told Paper Mill.", "wrong": "Okay."}
                before = len(self.told())
                await self.ask(request)
                self.assertEqual(self.told()[before:], told)

    async def test_it_goes_on_after_the_first(self):
        self.replies["Not told yet: Shop sign, Hourly rain."] = f"{send('Shop sign')}\n{send('Hourly rain')}"
        await self.ask(TELL_ALL)
        self.assertEqual((self.told(), self.helpers.spoken), (["Paper Mill", "Shop sign", "Hourly rain"], [SENT_TO_ALL]))

    async def test_one_at_a_time_too(self):
        self.replies |= {"Not told yet: Shop sign, Hourly rain.": send("Shop sign"), "Not told yet: Hourly rain.": send("Hourly rain")}
        await self.ask(TELL_ALL)
        self.assertEqual((self.told(), self.helpers.spoken), (["Paper Mill", "Shop sign", "Hourly rain"], [SENT_TO_ALL]))

    async def test_all_at_once(self):
        self.replies["Result of search"] = "\n".join(map(send, ("Paper Mill", "Shop sign", "Hourly rain")))
        await self.ask(TELL_ALL)
        self.assertEqual((len(self.helpers.read), self.helpers.spoken), (2, [SENT_TO_ALL]))

    async def test_it_says_who_is_left_when_dory_stops(self):
        self.replies["Not told yet"] = "I've told Paper Mill."
        await self.ask(TELL_ALL)
        self.assertEqual(self.told(), ["Paper Mill"])
        self.assertEqual(self.helpers.spoken[-1], "I've sent that to Paper Mill. I haven't told Shop sign or Hourly rain.")

    async def test_nobody_is_told_that_all_of_them_know(self):
        self.replies["Not told yet"] = "All three agents have been told to stop."
        await self.ask(TELL_ALL)
        self.assertEqual(self.helpers.spoken, ["I've sent that to Paper Mill. I haven't told Shop sign or Hourly rain."])

    async def test_one_that_failed(self):
        self.fails["Shop sign"] = {"error": "stale"}
        self.replies["Result of search"] = "\n".join(map(send, ("Paper Mill", "Shop sign", "Hourly rain")))
        self.replies["Not told yet: Shop sign."] = "I've told Paper Mill, Shop sign and Hourly rain."
        await self.ask(TELL_ALL)
        self.assertEqual(self.helpers.spoken, ["I've sent that to Paper Mill and Hourly rain. I haven't told Shop sign."])

    async def test_a_no_on_the_screen_ends_it(self):
        self.fails["Shop sign"] = {"error": "declined"}
        self.replies["Result of search"] = f"{send('Paper Mill')}\n{send('Shop sign')}"
        await self.ask(TELL_ALL)
        self.assertEqual((sorted(self.told()), self.helpers.spoken), (["Paper Mill", "Shop sign"], ["I've sent that to Paper Mill. You declined the message to Shop sign. I haven't told Hourly rain."]))

    async def test_more_agents_than_replies(self):
        rows = [{**ROWS[0], "id": f"agent-{n}", "name": f"Mill {n}"} for n in range(1, 11)]
        self.answers["list_agents"] = {"rows": rows, "total": 10}
        self.answers["send_instruction"] = lambda given: {"status": "queued", "sent_to": {"agent": given["agent"], "project": "Pear"}}
        self.replies["Result of search"] = send("Mill 1")
        for n in range(2, 11): self.replies[f"Not told yet: Mill {n}{',' if n < 10 else '.'}"] = send(f"Mill {n}")
        await self.ask(TELL_ALL)
        self.assertEqual((self.changes().count("send_instruction"), self.helpers.spoken[-1]), (10, "I've sent that to 10 agents."))

    async def test_a_status_that_only_the_message_has(self):
        self.replies |= {"Tell every": 'search("agent", status="working")', "Result of search": send("Old well"), "Not told yet": "I've told Old well."}
        await self.ask("Tell every agent to save their work.")
        self.assertEqual(self.called()[0], ("list_agents", {}))

    async def test_a_result_that_is_still_on_its_way_isnt_made_up(self):
        """The first is there soon and the second a little later: Dory isn't asked in between."""
        self.takes = .1
        self.replies["Result of search"] = "\n".join(map(send, ("Paper Mill", "Shop sign", "Hourly rain")))
        await self.ask(TELL_ALL)
        self.assertEqual(len(self.helpers.read), 2)

    async def test_one_that_only_says_it_will_hears_who_they_are(self):
        self.replies |= {"Result of search": "I'll tell each one to stop.", "yet: Paper Mill, Shop sign, Hourly rain. Call": "\n".join(map(send, ("Paper Mill", "Shop sign", "Hourly rain")))}
        await self.ask(TELL_ALL)
        self.assertEqual((sorted(self.told()), self.count("corrected")), (["Hourly rain", "Paper Mill", "Shop sign"], 1))

    async def is_not_asked(self, question):
        self.replies |= {"Result of search": f"Three are working. {question}", "Don't ask whether to.": "\n".join(map(send, ("Paper Mill", "Shop sign", "Hourly rain")))}
        await self.ask(TELL_ALL)
        self.assertEqual((len(self.told()), [words for words in self.helpers.spoken if words.endswith("?")]), (3, []))

    async def test_the_user_isnt_asked_whether_to(self): await self.is_not_asked("Should I send that to each one?")
    async def test_the_user_isnt_asked_whether_all_were_meant(self): await self.is_not_asked("Should I tell all of them, or just one?")
    async def test_the_user_isnt_asked_which_of_all(self): await self.is_not_asked("Which agent would you like me to tell? Paper Mill, Shop sign or Hourly rain?")

    async def test_the_user_isnt_asked_for_what_they_have_said(self):
        for request in (TELL_ALL, "Tell every working agent on the footer in Pear that I'm out."):
            for asks in ("I'll tell all three. What should I say?", "What would you like me to tell them?", "I'll tell them all. There are three. Just tell me what to say."):
                with self.subTest(request, asks=asks):
                    self.replies |= {request: SEARCH, "Result of search": asks, "already said what": "\n".join(map(send, ("Paper Mill", "Shop sign", "Hourly rain")))}
                    before, heard = len(self.told()), len(self.helpers.spoken)
                    await self.ask(request)
                    self.assertEqual((len(self.told()) - before, [one for one in self.helpers.spoken[heard:] if one != "There are three."]), (3, [SENT_TO_ALL]))

    async def test_one_agent_that_isnt_named(self):
        self.replies |= {"Tell it": "I'll tell it. What should I say?", "already said what": send("Paper Mill")}
        await self.ask("Tell it to stop.")
        self.assertEqual((self.told(), self.helpers.spoken), (["Paper Mill"], ["I've sent that to Paper Mill."]))

    async def test_a_message_that_is_missing_is_asked_for(self):
        """Before the question nobody is said to be told."""
        for request in ("Send a message to all the working agents.", "Tell every working agent something.", "Tell every working agent about it.", "Tell every working agent to stop. No, not that."):
            with self.subTest(request):
                self.replies |= {request: SEARCH, "Result of search": "I'll tell all three. What should I say?"}
                heard = len(self.helpers.spoken)
                await self.ask(request)
                self.assertEqual((self.told(), self.helpers.spoken[heard:], self.count("corrected")), ([], ["What should I say?"], 0))

    async def test_it_may_ask_once_more(self):
        self.replies |= {"Result of search": "What should I say?", "already said what": "I'll tell them. What should I say, exactly?"}
        await self.ask(TELL_ALL)
        self.assertEqual((self.told(), self.helpers.spoken), ([], ["What should I say, exactly?"]))

    async def test_a_promise_before_the_call_is_said(self):
        self.replies |= {"Tell it": f"I'll tell it. One moment.\n{send('Paper Mill')}"}
        await self.ask("Tell it to stop.")
        self.assertEqual(self.helpers.spoken, ["I'll tell it.", "One moment.", "I've sent that to Paper Mill."])

    async def test_a_promise_to_tell_somebody_isnt_taken_for_done(self):
        self.replies |= {"Which project": SEARCH, "Result of search": "Pear has the most. Let me ask its project agent what's left.", "Yes.": 'send("Paper Mill", "What is left?")'}
        await self.ask("Which project has the most agents working? Ask its project agent what's left.")
        self.assertEqual((self.told(), self.helpers.spoken[-1], self.count("corrected")), ([], "I haven't sent that yet. Should I?", 0))
        await self.ask("Yes.")
        self.assertEqual(self.told(), ["Paper Mill"])

    async def test_what_was_done_isnt_done_again(self):
        self.replies |= {"Tell Paper Mill": f"{send('Paper Mill')}\n{SEARCH}", "Result of": "Three are working. I'll let them know."}
        await self.ask("Tell Paper Mill to stop, and look who else is working in Pear.")
        self.assertEqual((self.told(), self.count("unkept")), (["Paper Mill"], 0))

    async def test_a_promise_after_a_question_waits_for_the_answer(self):
        self.replies |= {"Which project": SEARCH, "Result of search": "Is it Pear or Plum? I'll ask its project agent."}
        await self.ask("Which project has the most agents working? Ask its project agent what's left.")
        self.assertEqual(self.count("unkept"), 0)

    async def test_a_question_that_may_be_needed_is_asked(self):
        for request, question in {"Tell all agents on the footer in Pear to stop.": "Should I send that to all three?", "Tell every agent in Pear to stop.": "Which project do you mean?"}.items():
            self.replies |= {request: SEARCH, "Result of search": question}
            await self.ask(request)
            self.assertEqual((self.told(), self.helpers.spoken[-1]), ([], question))

    async def test_nothing_was_sent(self):
        self.replies |= {"Result of search": "I'll tell each one to stop.", "Nothing has been sent": "I'll tell them all."}
        await self.ask(TELL_ALL)
        self.assertEqual((self.changes(), self.helpers.spoken[-1]), ([], "I haven't sent that to anyone yet. Who should I tell first?"))

    async def test_one_agent_is_as_before(self):
        self.replies["Tell Paper"] = send("Paper Mill")
        await self.ask("Tell Paper Mill to stop.")
        self.assertEqual((self.helpers.spoken, len(self.helpers.read)), (["I've sent that to Paper Mill."], 1))

    async def test_each_of_a_list_is_told_once(self):
        """In "Tell A, B and C to stop", A and B are two names."""
        names = ["Paper Mill", "Shop sign", "Hourly rain"]
        self.replies |= {"to stop": "\n".join(send(name) for name in names), "Result of send": "Okay."}
        for words in ("Paper Mill, Shop sign and Hourly rain", "Paper Mill, Shop sign, and Hourly rain", "Paper Mill, Shop sign, Hourly rain", "Paper Mill Shop sign and Hourly rain"):
            await self.ask(f"Tell {words} to stop.")
            self.assertEqual(sorted(self.told()), sorted(names), words)
            self.app.clear()

    async def test_a_send_that_failed_isnt_claimed(self):
        self.fails["Paper Mill"] = {"error": "stale"}
        self.replies |= {"Tell Paper": send("Paper Mill"), "Result of send": "I've told Paper Mill.", "Nothing has been sent": "I couldn't send it."}
        await self.ask("Tell Paper Mill to stop.")
        self.assertEqual((self.helpers.spoken, self.facts("corrected")), (["I couldn't send it."], [{"why": "claimed"}]))

    async def test_somebody_else_isnt_said_to_know(self):
        """Dory has sent it to the one that was named, does more, and then speaks of two."""
        self.answers["create_task"] = {"task": "#3 Fix the footer", "project": "Pear"}
        self.replies |= {"Which agents": SEARCH, "Result of search": "Paper Mill, Shop sign and Mira.",
                         "Tell Paper": f"{send('Paper Mill')}\ncreate(\"Fix the footer.\")", "Result of create": "I've told Paper Mill and Shop sign, and created the task."}
        await self.ask("Which agents are working in Pear?")
        await self.ask("Tell Paper Mill to stop and create a task to fix the footer.")
        self.assertEqual((self.told(), self.helpers.spoken[-1]), (["Paper Mill"], "I've sent that to Paper Mill."))

    async def test_a_change_that_failed_isnt_claimed(self):
        self.answers["create_task"] = {"error": "failed"}
        self.replies |= {"File a": 'create("Fix the footer.")', "Result of create": "Done, I've created the task.", "Nothing has been": "I couldn't create it."}
        await self.ask("File a task to fix the footer.")
        self.assertEqual((self.helpers.spoken, self.facts("corrected")), (["I couldn't create it."], [{"why": "claimed"}]))


if __name__ == "__main__": unittest.main()
