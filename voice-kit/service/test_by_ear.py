"""Misheard names: `python -m unittest test_by_ear`."""
import unittest

from by_ear import Known, sound, task_number
from stand_ins import Conversation, NAMES

FIXER = {"id": "agent-2", "name": "Relay fixer", "project": "Pear", "device": "Workshop"}
OTHERS = ["Notes tidier", "Quarry Maps", "Lantern Sync", "Shop builder", "Build", "The Tower"]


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
        await self.fetch({"rows": [FIXER]})
        self.assertEqual([event for event, _ in self.notes], ["agents_known"])
        self.assertFalse([value for _, facts in self.notes for value in facts.values() if isinstance(value, str)])


class Unknown(unittest.TestCase):
    """What a name that Build doesn't know may stand for."""

    def known(self, *names):
        known = Known(None, None)
        known.agents = [FIXER, *({"name": name} for name in names)]
        return known

    def names(self, rows): return [row["name"] for row in rows]

    def test_the_one_that_sounds_like_it(self):
        for heard in ("Really fix her", "relay fixer", "Really fisher"): self.assertEqual(self.names(self.known(*OTHERS).meant(heard)), ["Relay fixer"], heard)

    def test_all_that_fit_about_equally_well(self):
        self.assertEqual(self.names(self.known("Relay faxer", *OTHERS).meant("Really fix her")), ["Relay fixer", "Relay faxer"])

    def test_nobody(self):
        for heard in ("Mira", "", "Bill", "The hour"): self.assertEqual(self.known(*OTHERS).meant(heard), [], heard)

    def test_the_closest_come_first(self):
        self.assertEqual(self.names(self.known("Relay mixer", *OTHERS).closest("Really fix it"))[:2], ["Relay fixer", "Relay mixer"])
        self.assertEqual(self.known(*OTHERS).closest("Zoe"), [])


class Conversations(Conversation):
    async def test_dory_is_told_which_agents_a_name_is_like(self):
        self.answers |= {"list_agents": {"rows": [FIXER], "total": 1}, "send_instruction": {"error": "no_exact_match", "choices": []}}
        self.replies |= {"Hello": "Hi.", "Tell really": 'send("Really fix a", "Stop.")', "[Result of send": "Do you mean Relay fixer?"}
        await self.ask("Hello there.")
        await self.ask("Tell really fix a to stop.")
        self.assertIn("Relay fixer", self.last_read())
        self.assertEqual(self.called(), [("send_instruction", {"agent": "Really fix a", "text": "Stop."})])

    async def test_names_are_not_fetched_before_build_shows_the_screen(self):
        self.answers["get_context"], self.replies["Hello"] = {"error": "denied"}, "Hi."
        await self.ask("Hello there.")
        self.assertNotIn(NAMES, self.fetched())


if __name__ == "__main__": unittest.main()
