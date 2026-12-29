"""Misheard names: `python -m unittest test_by_ear`."""
import unittest

from by_ear import Known, Names, owner, put_right, sound, task_number
from stand_ins import Conversation, NAMES

FIXER = {"id": "agent-2", "name": "Relay fixer", "project": "Pear", "device": "Workshop"}
OTHERS = ["Notes tidier", "Quarry Maps", "Lantern Sync", "Shop builder", "Copper Ledger", "Build", "Harbor", "The Beast", "Goblin"]
ALL = Names([FIXER, *({"name": name} for name in OTHERS)])


class Sounds(unittest.TestCase):
    def test_what_sounds_the_same_is_the_same(self):
        for one, other in (("Relay fixer", "really fix her"), ("Quarry", "query"), ("phase", "faze"), ("Knots", "nots")):
            self.assertEqual(sound(one), sound(other), one)


class TaskNumbers(unittest.TestCase):
    def test_a_number_can_be_said_in_several_ways(self):
        for said in ("two one two", "two twelve", "two hundred and twelve", "two hundred twelve", "task two one two", "the task two twelve", "212", "Task 212", "number 212", "2 1 2"):
            self.assertEqual(task_number(said), 212, said)
        self.assertEqual([task_number(said) for said in ("four oh seven", "task one", "twenty one", "one thousand and five")], [407, 1, 21, 1005])

    def test_a_title_is_not_a_number(self):
        for said in ("Fix the gate", "task", "two gates", "#212", "one two buckle my shoe", "and", "", "two hundred and one two"): self.assertIsNone(task_number(said), said)


class PutRight(unittest.TestCase):
    def right(self, heard, wanted, asked=""): self.assertEqual(put_right(heard, ALL, asked), (wanted, []))

    def same(self, *all_heard, asked=""):
        for heard in all_heard: self.right(heard, heard, asked)

    def test_the_one_that_a_message_is_for(self):
        for heard in ("really fix her", "really fixer", "really fix sir", "relay fix her"):
            for form in ("Tell {} that the relay is down.", "Pass on to {} that the relay is down.", "Say to {} that the relay is down.", "Can you let {} know that the relay is down?", "Send a message to {}.",
                         "Ask {} to run the tests.", "Tell {} the relay is down.", "Tell the agent {} to stop.", "Please tell {}, the relay is down."):
                self.right(form.format(heard), form.format("Relay fixer"))

    def test_the_project_of_an_agent(self):
        self.right("Tell the project agent for lanterns sink to stop.", "Tell the project agent for Lantern Sync to stop.")
        self.right("Ask the project agent on query maps to stop.", "Ask the project agent on Quarry Maps to stop.")

    def test_the_owner_of_an_agent(self):
        projects = ["Build", "Build Relay", "Harbor", "Pear"]
        for heard, meant in {"Tell builds agent to run the tests.": "Tell Build's agent to run the tests.", "Tell bill's agent to stop.": "Tell Build's agent to stop.",
                             "Ask bills project agent to stop.": "Ask Build's project agent to stop.", "What is builds agent doing?": "What is Build's agent doing?", "Open harbors agent.": "Open Harbor's agent."}.items():
            self.assertEqual(owner(heard, projects), meant)
        for heard in ("Tell bells agent to stop.", "Tell Paris agent to stop.", "Tell Mira that bills agent is slow.", "Tell this agent to stop.", "The builds agent.", "Tell bills to stop.", "Create a task for bills agent."):
            self.assertEqual(owner(heard, projects), heard)
        self.assertEqual(owner("Tell bills agent to stop.", projects, ["Bill"]), "Tell bills agent to stop.")
        self.assertEqual(owner("Tell bills agent to stop.", ["Build", "Bild"]), "Tell bills agent to stop.")

    def test_names_that_parakeet_writes_in_many_ways(self):
        for heard in ("notes teddyr", "notes tddr", "notes tedier", "notes tied here", "notes tied ear", "notes tightier"):
            self.right(f"Tell {heard} that the notes are wrong.", "Tell Notes tidier that the notes are wrong.")

    def test_whether_after_a_name(self): self.right("Ask really fix her weather the build is done.", "Ask Relay fixer whether the build is done.")

    def test_a_question_or_something_to_open(self):
        for form in ("What is {} doing?", "What's {} doing?", "Open {}.", "Show me the agent {}.", "What tasks are there in {}?", "Is {} done?"):
            self.right(form.format("really fix her"), form.format("Relay fixer"))

    def test_the_words_of_a_message_stay(self):
        self.same("Tell Paper Mill that you should really fix her page.", "Tell Notes tidier to really fix her.", "Ask them if it's really fixed.", "Tell this agent to really fix her page.",
                  "Create a task to really fix her page.", "Can you tell Paper Mill that query maps are slow?", "You should really fix her page.", "Really fix her.")
        self.right("Tell really fix her to really fix her page.", "Tell Relay fixer to really fix her page.")

    def test_an_answer_to_what_the_message_is(self):
        self.same("Really fix her.", "Tell really fix her that it is down.", "Open query maps.", asked="What should I tell Paper Mill?")

    def test_an_answer_to_who_is_meant(self):
        for asked in ("Who should I tell?", "Which agent do you mean?", "I can't find an agent called Fix. What is it called?"):
            self.right("Really fix her.", "Relay fixer.", asked)
            self.right("To really fix her.", "To Relay fixer.", asked)
        self.same("The one that should really fix her page.", asked="Which agent do you mean?")

    def test_a_name_that_is_there_already_stays(self):
        both = Names([FIXER, {"name": "Really fix her"}])
        self.assertEqual(put_right("Tell really fix her that it is down.", both), ("Tell really fix her that it is down.", []))
        self.same("Tell Relay fixer that it is down.")

    def test_two_that_fit_about_equally_well_are_left_alone(self):
        both = Names([FIXER, {"name": "Relay faxer"}])
        words, alike = put_right("Tell really fix her that it is down.", both)
        self.assertEqual((words, [row["name"] for row in alike]), ("Tell really fix her that it is down.", ["Relay faxer", "Relay fixer"][::-1]))
        words, alike = put_right("Tell ray fixer that it is down.", Names([FIXER, {"name": "Review fixer"}]))
        self.assertEqual((words, len(alike)), ("Tell ray fixer that it is down.", 2))

    def test_another_name_is_not_taken_for_one_that_sounds_like_it(self):
        """It may be an agent that has ended."""
        self.same("Tell Relay mixer to stop.", "Tell Relay tester to stop.", "Ask Notes planner to stop.", "Tell Shop builders guide to stop.")

    def test_the_same_name_twice_is_one_name(self):
        both = Names([FIXER, {**FIXER, "id": "agent-3", "device": "Attic"}])
        self.assertEqual(put_right("Tell really fix her that it is down.", both), ("Tell Relay fixer that it is down.", []))

    def test_short_names_are_left_alone(self): self.same("Open the harbour.", "What is built doing?", "Open the best.")


class Fetching(unittest.IsolatedAsyncioTestCase):
    async def fetch(self, *answers):
        self.asked, self.notes, left = [], [], list(answers)

        async def call(tool, arguments, longest):
            self.asked.append((tool, arguments))
            return left.pop(0)
        known = Known(call, lambda event, **facts: self.notes.append((event, facts)))
        await known.fetch()
        await known.fetch()
        return known

    async def test_every_page_is_fetched_once(self):
        known = await self.fetch({"rows": [FIXER], "next_offset": 1}, {"rows": [{**FIXER, "id": "agent-3", "name": "Relay fixers"}]})
        self.assertEqual(self.asked, [("list_agents", '{"offset": 0}'), ("list_agents", '{"offset": 1}')])
        self.assertEqual(len(known.agents), 2)

    async def test_a_refusal_is_the_last_time(self):
        known = await self.fetch({"error": "denied"})
        self.assertEqual((known.agents, known.fetch_at, self.notes), ([], float("inf"), []))

    async def test_no_answer_is_tried_again_later(self):
        for answer in (None, {"error": "dropped"}):
            known = await self.fetch(answer)
            self.assertEqual(len(self.asked), 1)
            self.assertLess(known.fetch_at, float("inf"))

    async def test_no_words_are_logged(self):
        known = await self.fetch({"rows": [FIXER]})
        known.put_right("Tell really fix her that it is down.")
        self.assertEqual([event for event, _ in self.notes], ["agents_known", "name_put_right"])
        self.assertFalse([value for _, facts in self.notes for value in facts.values() if isinstance(value, str)])


class Conversations(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.known([FIXER])
        self.replies["Hello"] = "Hi."
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Relay fixer"}}

    async def ask(self, words):
        """The names are fetched while the user says their first words, which takes no time here."""
        if not self.asked: await super().ask("Hello there.")
        await super().ask(words)

    def known(self, rows): self.answers["list_agents"] = {"rows": rows, "total": len(rows)}

    async def test_a_misheard_name_gets_the_message(self):
        self.replies["Tell Relay fixer"] = 'send("Relay fixer", "The relay is down.")'
        await self.ask("Pass on to really fix her that the relay is down.")
        self.assertEqual(self.called(), [("send_instruction", {"agent": "Relay fixer", "text": "The relay is down."})])

    async def test_two_that_fit_equally_well_are_asked_about(self):
        self.known([FIXER, {**FIXER, "id": "agent-3", "name": "Relay faxer"}])
        self.answers["send_instruction"] = {"error": "no_exact_match", "choices": []}
        self.replies["Tell really"] = 'send("Really fix her", "The relay is down.")'
        await self.ask("Tell really fix her that the relay is down.")
        self.assertEqual(self.helpers.spoken[1:], ["Do you mean Relay fixer or Relay faxer?"])
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Relay fixer"}}
        await self.ask("Relay fixer.")
        self.assertEqual(self.called()[-1], ("send_instruction", {"agent": "agent-2", "text": "The relay is down."}))

    async def test_dory_does_not_pick_one_either(self):
        self.known([FIXER, {**FIXER, "id": "agent-3", "name": "Relay faxer"}])
        self.answers["send_instruction"] = {"error": "no_exact_match", "choices": []}
        self.replies["Tell really"] = 'send("Relay fixer", "The relay is down.")'
        await self.ask("Tell really fix her that the relay is down.")
        self.assertNotIn("Relay fixer", [arguments["agent"] for _, arguments in self.called()])
        self.assertEqual(self.helpers.spoken[1:], ["Do you mean Relay fixer or Relay faxer?"])

    async def test_a_lookup_does_not_pick_one_either(self):
        faxer = {**FIXER, "id": "agent-3", "name": "Relay faxer"}
        self.known([FIXER, faxer])
        self.answers["status"] = {"error": "no_exact_match", "choices": [FIXER, {**faxer, "name": "Harbor Site"}]}
        self.replies["What is really"] = 'read("Really fixer")'
        await self.ask("What is really fixer doing?")
        self.assertEqual(self.called(), [("status", {"name": "really fixer"})])
        self.assertEqual(self.helpers.spoken[1:], ["Do you mean Relay fixer or Relay faxer?"])

    async def test_the_only_one_that_sounds_like_it_is_looked_up(self):
        self.answers["status"] = lambda arguments: {"rows": [FIXER], "total": 1} if arguments["name"] == "agent-2" else {"error": "no_exact_match", "choices": []}
        self.replies |= {"This is about Relay fixer": "Relay fixer is testing."}
        await self.ask("What is really fisher doing?")
        self.assertEqual(self.called(), [("status", {"name": "really fisher"}), ("status", {"name": "agent-2"})])
        self.assertEqual(self.helpers.spoken[1:], ["Relay fixer is testing."])

    async def test_a_message_for_a_name_that_sounds_like_one_is_asked_about(self):
        self.answers["send_instruction"] = {"error": "no_exact_match", "choices": []}
        self.replies["Tell really"] = 'send("Really fisher", "Stop.")'
        await self.ask("Tell really fisher to stop.")
        self.assertEqual((len(self.called()), self.helpers.spoken[1:]), (1, ["I can't find an agent called Really fisher. Do you mean Relay fixer?"]))

    async def test_a_name_that_sounds_like_nobody_stays_unknown(self):
        self.answers["status"] = {"error": "no_exact_match", "choices": []}
        self.replies["no_exact_match"] = "I can't find Mira."
        await self.ask("What is Mira doing?")
        self.assertEqual(self.called(), [("status", {"name": "Mira"})])

    async def test_build_may_know_an_agent_that_is_new(self):
        self.known([FIXER, {**FIXER, "id": "agent-3", "name": "Relay faxer"}])
        self.replies["Tell Relay mixer"] = 'send("Relay mixer", "The relay is down.")'
        await self.ask("Tell Relay mixer that the relay is down.")
        self.assertEqual(self.called(), [("send_instruction", {"agent": "Relay mixer", "text": "The relay is down."})])

    async def test_one_that_fits_less_well_is_offered(self):
        self.answers["send_instruction"] = {"error": "no_exact_match", "choices": []}
        self.replies["Let really"] = 'send("Really fix a", "I am out.")'
        await self.ask("Let really fix a know that I am out.")
        self.assertEqual(self.helpers.spoken[1:], ["I can't find an agent called Really fix a. Do you mean Relay fixer?"])

    async def test_names_are_not_fetched_before_build_shows_the_screen(self):
        self.answers["get_context"] = {"error": "denied"}
        await self.ask("Hello there.")
        self.assertNotIn(NAMES, self.fetched())


if __name__ == "__main__": unittest.main()
