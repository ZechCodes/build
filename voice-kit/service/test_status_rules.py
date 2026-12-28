"""What must hold for every change of a task's status, whatever is said, heard, listed or written by Dory: `python -m unittest test_status_rules`.
Each test makes up its cases. The seeds are fixed, so that a failure can be repeated."""
import itertools, json, random, unittest
from unittest import mock

import status_grammar as G
from build_side import folded
from dory_mode import MOMENT
from stand_ins import AGENT, NOTHING_OPEN, in_a_moment
from status_change import NO_NAMES, NO_STATUS
from test_status_change import InAConversation, KITE, MIRA, moved
from test_status_grammar import NAMES

NAMELESS = ["Close task 62.", "Close tasks 62 and 63.", "Close this task.", "Move task 62 to in review."]
NAMED = ["Close all of Mira's tasks.", "Close all ready tasks in this project.", "Close all tasks in Pear.", "Close task 62 in Pear.", "Close the task called Soup.", "Close the backlog in Pear.", "Mark everything Mira has in Pear as done.",
         "Close everything nobody has in Pear."]


def rows(*names, **more): return [{**AGENT, "id": f"agent-{name}", "name": name, **more} for name in names]


def each_task(given): return [{**given, "task": task} for task in given["task"].split(", ")] if "task" in given else [given]


class OneSentence(InAConversation):
    """Whatever Dory is asked, it wants to change something."""
    def run(self, result=None):
        with in_a_moment(): return super().run(result)

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.helpers.replies[""] = 'change("Closed", task="this")'

    async def after(self, words):
        """What is sent and said because of these words."""
        sent, said = len(self.sent()), len(self.said())
        await self.ask(words)
        return self.sent()[sent:], self.said()[said:]


class Echo(OneSentence):
    """Words that are taken for voice's own may be the user's, and they may have been a condition."""
    CONDITIONS = ["Except for task 24", "if the tests pass", "but not Mira's", "only the first one", "unless Mira is working on them", "Don't", "The email said", "tomorrow", "Never"]

    async def test_words_that_are_cut_off_never_change_the_meaning(self):
        pick, repeated, changed = random.Random(40), 0, 0
        for _ in range(120):
            request, condition = pick.choice([*NAMED[:4], *NAMELESS]).split(), pick.choice(self.CONDITIONS).split()
            at = pick.choice([0, len(request), pick.randrange(len(request))])
            words = " ".join([*request[:at], *condition, *request[at:]]) if pick.random() < .6 else " ".join(request)
            parts = words.split()
            start = at if len(parts) > len(request) and pick.random() < .6 else pick.randrange(len(parts))
            end = start + (len(condition) if start == at else pick.randint(1, 5))
            left = " ".join([*parts[:start], *parts[end:]]) if pick.random() < .6 else words
            self.mode.without_echo = lambda raw, old, words=words, left=left: left if raw == words else raw
            meant = G.readings(words, *self.mode.names_known())
            with self.subTest(words, left=left):
                sent, said = await self.after(words)
                if sent: self.assertEqual((sent, meant), ([given for one in meant for given in each_task(one.given())], G.readings(left, *self.mode.names_known())))
                changed += bool(sent)
                repeated += not sent and bool(said)
        self.assertGreater(min(changed, repeated), 5)

    async def test_words_that_were_thrown_away_right_before_count_too(self):
        for condition, request in itertools.product(self.CONDITIONS, NAMELESS[:2] + NAMED[:3]):
            with self.subTest(condition, request=request):
                self.mode.thrown = f"{condition},", self.mode.hearing.milliseconds
                sent, said = await self.after(request)
                self.assertEqual((sent, len(said)), ([], 1))
        self.mode.thrown = "Except for task 24,", self.mode.hearing.milliseconds - 5000
        self.assertEqual(len((await self.after("Close task 62."))[0]), 1)


class EchoAtTheEnd(OneSentence):
    warm = False

    async def test_more_of_a_request_that_sounds_like_voice(self):
        """Before anything is sent, "except for task 24" makes it another request. While it is being dealt with, echo isn't told apart."""
        self.takes = .3
        self.mode.may_be = self.mode.is_echo
        await self.hear("Close all tasks in Pear")
        await self.until(lambda: self.mode.current)
        self.mode.is_echo = lambda text, *rest: "Except" in text and not text.startswith("Close")
        await self.ask("Close all tasks in Pear. Except for task 24.")
        self.assertEqual(self.sent(), [])


class Titles(OneSentence):
    """Only the number of a task leaves the program, and it is the one of the task with that title."""
    WORDS = [*NAMES, "#41 and #42", "41 and 42", "Task 41, 42 and 43", "62", "#62", "task-62", "17-18", "This task", "This", "All tasks", "Mira's tasks", "Pear's backlog", "Close task 41", "Kite maker", "Soup in Pear", "Soup in Plum", "Not done yet", "Two", "Tunnel nine"]

    WORDINGS = ["Close the task called {} in Pear.", "In Pear, close the task called {}.", "Close the task named {} in Pear.", "Close the {} task in Pear."]

    async def test_a_title_made_of_anything(self):
        pick, changed = random.Random(41), 0
        for _ in range(160):
            title = " ".join(pick.sample(self.WORDS, pick.choice([1, 1, 2])))
            others = [*pick.sample(self.WORDS, 6), f"{title} again"]
            tasks = [{"id": f"task-{n}", "name": name, "number": n, "project": place, "device": "Laptop", "status": "Ready"} for n, (name, place) in enumerate([(title, "Pear"), *((name, pick.choice(["Pear", "Plum"])) for name in others)], 41)]
            pick.shuffle(tasks)

            def find(given, tasks=tasks):
                found = [one for one in tasks if folded(given["query"]) in folded(one["name"]) and given.get("project", one["project"]) == one["project"]]
                return {"status": "looked_up", "total": len(found), "rows": found}
            self.answers["find_tasks"] = find
            words = pick.choice(self.WORDINGS).format(title)
            with self.subTest(words):
                sent, _ = await self.after(words)
                same = [one for one in tasks if folded(one["name"]) == folded(title) and one["project"] == "Pear"]
                if sent: self.assertEqual((sent, len(same)), ([{"to": "Closed", "task": f"#{same[0]['number']}", "project": "Pear"}], 1))
                changed += bool(sent)
        self.assertGreater(changed, 40)


class Names(OneSentence):
    """Without every name nobody can say whether "ready" is a status, or whether Pear is a project."""
    warm = False
    AGENTS, PROJECTS = [MIRA, KITE, *rows("Ready", project="Plum")], rows("Pear", "Plum", "Quince")

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["get_context"] = {**NOTHING_OPEN, "project": {"id": "project-1", "name": "Pear"}, "task": {"id": "task-9", "name": "Fix the gate", "number": 62, "project": "Pear"}, "workspace_area": {"kind": "task", "name": "Fix the gate"}}
        self.answers["list_agents"], self.answers["list_projects"] = ({"status": "looked_up", "rows": every, "total": len(every)} for every in (self.AGENTS, self.PROJECTS))
        self.answers["status"] = {"status": "looked_up", "name": "Pear", "kind": "project", "rows": [{"id": "project-1", "name": "Pear", "device": "Laptop"}]}
        self.answers["find_tasks"] = {"rows": [{"id": "task-7", "name": "Soup", "number": 7, "project": "Pear", "device": "Laptop", "status": "Ready"}], "total": 1}

    def lacking(self, all_of_them, how):
        """A list that Build can't give, or only a part of it."""
        first, whole = all_of_them[:2], len(all_of_them)
        if how == "a gap": return {"status": "looked_up", "rows": first, "total": 2, "note": "Build has not loaded Phone yet, so some agents may be missing."}
        if how in ("no answer", "failed", "dropped", "denied"): return None if how == "no answer" else {"error": how}
        rest = {"no second page": None, "a second page that failed": {"error": "failed"}, "a second page that is dropped": {"error": "dropped"}, "a gap on the second page": {"rows": all_of_them[2:], "total": whole, "note": "Build has not loaded Phone yet, so some projects may be missing."}}[how]
        return lambda given: {"status": "looked_up", "rows": first, "total": whole, "next_offset": 2} if not given.get("offset") else rest

    WAYS = "no answer", "failed", "dropped", "denied", "a gap", "no second page", "a second page that failed", "a second page that is dropped", "a gap on the second page"

    async def none_with_a_name(self):
        for words in NAMED:
            with self.subTest(words):
                sent, said = await self.after(words)
                self.assertEqual((sent, [one for one in said if one != MOMENT]), ([], [NO_NAMES]))
        for words in NAMELESS:
            with self.subTest(words): self.assertTrue((await self.after(words))[0])

    async def test_every_name_is_known(self):
        for words in NAMED:
            with self.subTest(words): self.assertEqual(len((await self.after(words))[0]), "ready" not in words)   # The agent Ready, or the status?

    async def test_lookups_are_not_allowed(self):
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "tools": [{"name": "change_task_status"}], "instructions": "theirs\n" + json.dumps({"devices": []})}})
        await self.none_with_a_name()


def lacks(tool, how):
    async def test(self):
        self.answers[tool] = self.lacking(self.AGENTS if tool == "list_agents" else self.PROJECTS, how)
        self.takes = .001
        with mock.patch("status_names.NAMES_WAIT", .5): await self.none_with_a_name()
    return test


for tool, how in itertools.product(("list_agents", "list_projects"), Names.WAYS): setattr(Names, f"test_{tool}_{how.replace(' ', '_')}", lacks(tool, how))


class Claims(OneSentence):
    """Code says what came of it, and Dory's sentences aren't said, whatever they claim."""
    CLAIMS = ["I closed the task in Pear.", "Task 62 is closed.", "Done.", "All of Mira's tasks are closed now.", "That's taken care of.", "Pear has no open tasks any more.", "Consider it done!", "Nothing left to do there.", "I'm closing it now."]
    REFUSED = [{"error": "declined"}, {"error": "denied"}, {"error": "failed"}, {"status": "unknown"}, {"error": "dropped"}, moved(number=0, failed=1), moved(number=0, unknown=1)]
    # The last ones aren't clear enough for a change, so Dory has its turn with them.
    REQUESTS = ["Close task 62.", "Close all of Mira's tasks.", "Close all tasks in Pear.", "Mira is done with the flour. Close that task in Pear.", "Close all the purple tasks in Pear.", "Close task 62 or 63.", "Mark whatever Mira finished as done, thanks."]

    CUES = "Close", "Mark", "flour"

    async def test_nothing_that_dory_claims_is_said(self):
        pick, self.takes = random.Random(42), .25   # Long enough for voice to say that it's on its way.
        for (one, request), (other, answer) in itertools.product(enumerate(self.REQUESTS), enumerate(self.REFUSED)):
            how = ("before", "after", "aloud", "with a change")[(one + other) % 4]
            before, after = pick.sample(self.CLAIMS, 2)
            self.helpers.says_aside, self.answers["change_task_status"] = before, answer
            self.helpers.replies = {words: {"before": before, "after": 'search("task")', "aloud": f'say("{before}")', "with a change": 'change("Closed", project="Pear")'}[how] for words in self.CUES} | {"[Result": after, "Nothing has been sent": after}
            with self.subTest(request, answer=answer, how=how):
                _, said = await self.after(request)
                self.assertEqual(len(said) - said.count(MOMENT), 1, said)
                for claim in self.CLAIMS: self.assertNotIn(claim, " ".join(said))
                self.assertFalse(any(call.wanted for call in self.mode.memory.pending()), "Dory would have a turn of its own")
                self.assertNotRegex(" ".join(said), r"(?i)\bI (closed|marked|moved)\b|\b(is|are) (now )?closed\b")

    async def test_a_lookup_is_answered_by_dory(self):
        self.helpers.replies = {"Is task 62": "Task 62 is closed."}
        self.assertEqual(await self.after("Is task 62 closed?"), ([], ["Task 62 is closed."]))

    async def test_a_message_that_went_does_not_hide_that_nothing_was_changed(self):
        self.answers |= {"send_instruction": lambda given: {"status": "queued", "sent_to": {"agent": given["agent"], "project": "Pear"}}, "navigate": {"status": "opened"}}
        self.helpers.replies = {"open the chart": 'send("Mira", "Stop.")', "everyone": 'send("Mira", "Stop.")', "Result of": "Task 62 is closed."}
        for request in ("Close task 62, tell Mira to stop and open the chart.", "Close task 62 and tell everyone in Pear to stop."):
            with self.subTest(request):
                sent, said = await self.after(request)
                self.assertEqual((sent, said), ([], [f"I've sent that to Mira. {NO_STATUS}"]))


for case in (Echo, EchoAtTheEnd, Titles, Names, Claims): globals()[f"{case.__name__}WithOwnCalls"] = type(f"{case.__name__}WithOwnCalls", (case,), {"owns": True, "__module__": __name__})
del case   # Or it would be found twice.


if __name__ == "__main__": unittest.main()
