"""The rules of `test_status_rules` for the answer to a question of voice's, for lists that change while Build gives them, and for agents and projects that come
between two turns: `python -m unittest test_status_answers`. The cases are made up from fixed seeds."""
import itertools, json, random, unittest

import status_grammar as G
import test_status_rules as rules
from dory_mode import MOMENT
from stand_ins import NOTHING_OPEN
from status_told import NAMES_CHANGED, NO_NAMES
from test_status_change import KITE, MIRA, OPEN
from test_status_grammar import NAMES
from test_whole_list import MOVES, Pages

PEAR, BACKLOG, MOIRA = {"id": "project-1", "name": "Pear"}, "Close all the tasks in the backlog.", "Close all of Moira's tasks in Pear."
OF_BACKLOG, OF_MIRA = {**OPEN, "to": "Closed", "status": "Backlog", "project": "Plum"}, {**OPEN, "to": "Closed", "agent": "Mira", "project": "Pear"}
IN_PEAR, SOUP = {**OPEN, "to": "Closed", "project": "Pear"}, {"to": "Closed", "task": "#7", "project": "Pear"}
# A request that voice asks about, an answer, what Build gets, and both in one sentence.
NUMBERS = [("Close it.", "Task 24 in Pear.", {"to": "Closed", "task": "#24", "project": "Pear"}, "Close task 24 in Pear."), ("Close one of the tasks in Pear.", "Task 24.", {"to": "Closed", "task": "#24", "project": "Pear"}, "Close task 24 in Pear.")]
WITHOUT_NAMES = [("Close it.", "Task 24.", {"to": "Closed", "task": "#24"}, "Close task 24.")]
WITH_NAMES = [(BACKLOG, "Plum.", OF_BACKLOG, "Close all the tasks in the backlog in Plum."), (BACKLOG, "In Plum.", OF_BACKLOG, "Close all the tasks in the backlog in Plum."), (MOIRA, "Mira.", OF_MIRA, "Close all of Mira's tasks in Pear."),
              (MOIRA, "Yes.", OF_MIRA, "Close all of Mira's tasks in Pear."), ("Close all tests in Pear.", "Yes.", IN_PEAR, "Close all tasks in Pear."), ("Close it.", "The task called Soup in Pear.", SOUP, "Close the task called Soup in Pear.")]
MATTER = ["Ready", "Pear", "Plum", "Mira", "Moira", "Backlog", "Soup", "Yes"]
OTHERS = [name for name in NAMES if name != "Backlog in Plum"]   # Voice was told "the backlog" and "Plum", and no project of that name.
AT_ONCE = [("", "Close the ready tasks in Pear.", {"to": "Closed", "agent": "anyone", "status": "Ready", "project": "Pear"}, "Close the ready tasks in Pear."), ("", "Close the task called Soup in Pear.", SOUP, "Close the task called Soup in Pear."),
           ("", "Close all of Mira's tasks in Pear.", OF_MIRA, "Close all of Mira's tasks in Pear.")]


def task(number, name, project="Pear"): return {"id": f"task-{number}", "name": name, "number": number, "project": project, "device": "Laptop", "status": "Ready"}


class Asked:
    """Voice asks something about a change first."""
    warm = False
    QUESTION = "Close it."

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["get_context"] = {**NOTHING_OPEN, "project": PEAR}

    async def question(self, request):
        sent, said = await super().after(request)
        self.assertEqual((sent, said[-1][-1]), ([], "?"), said)

    async def start_again(self):
        await self.asyncTearDown()
        self.asked = 0
        await self.asyncSetUp()

    async def after(self, words):
        await self.question(self.QUESTION)
        return await super().after(words)


class TitlesInAnswers(Asked, rules.Titles):
    WORDINGS = ["The task called {} in Pear.", "The task named {} in Pear.", "The {} task in Pear."]


class NamesInAnswers(Asked, rules.Names):
    async def none_with_a_name(self):
        lacking = {name: self.answers[name] for name in ("list_agents", "list_projects")}
        for request, words, given, _ in [*WITH_NAMES, *NUMBERS, *WITHOUT_NAMES]:
            with self.subTest(request, words=words):
                await self.start_again()
                await self.question(request)
                self.answers.update(lacking)
                sent, said = await rules.OneSentence.after(self, words)
                wanted = ([given], 1) if (request, words) == WITHOUT_NAMES[0][:2] else ([], [NO_NAMES])
                self.assertEqual((sent, 1 if sent else [one for one in said if one != MOMENT]), wanted, said)

    async def test_every_name_is_known(self):
        for request, words, given, _ in [*WITH_NAMES, *NUMBERS, *WITHOUT_NAMES]:
            with self.subTest(request, words=words):
                await self.question(request)
                self.assertEqual((await rules.OneSentence.after(self, words))[0], [given])

    async def test_lookups_are_not_allowed(self):
        """Not any more, when the answer comes."""
        for request, words, given, _ in [*WITH_NAMES, *NUMBERS, *WITHOUT_NAMES]:
            with self.subTest(request, words=words):
                await self.may("list_agents", "list_projects", "find_tasks", "get_context", "status")
                await self.question(request)
                await self.may()
                self.assertEqual((await rules.OneSentence.after(self, words))[0], [given] if (request, words) == WITHOUT_NAMES[0][:2] else [])

    async def may(self, *tools):
        await self.mode.from_app({"type": "session.update", "session": {"type": "realtime", "tools": [{"name": name} for name in ("change_task_status", *tools)], "instructions": "theirs\n" + json.dumps({"devices": []})}})


class ClaimsAroundAnswers(Asked, rules.Claims):
    REQUESTS = ["Task 62 in Pear.", "Task 62 or 63.", "The purple one.", "Task 62 in Pear, except if Mira needs it.", "Whatever Mira finished."]
    CUES = "Task", "one", "Whatever"
    test_a_lookup_is_answered_by_dory = None


class Answers(Asked, rules.OneSentence):
    """An answer counts if every word of it is what voice asked for."""
    CONDITIONS = [*rules.Echo.CONDITIONS, "anything other than", "anywhere except", "not", "all but", "I don't mean"]

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.agents, self.projects, self.tasks = Pages([MIRA, KITE], 9), Pages(rules.rows("Pear", "Plum", "Quince"), 9), [task(7, "Soup")]
        self.answers["list_agents"] = lambda given: Pages([])(given) if given.get("status") == "ended" else self.agents(given)
        self.answers["list_projects"] = lambda given: self.projects(given)
        self.answers["find_tasks"] = lambda given: Pages(self.tasks, 9)(given)

    async def answered(self, request, words):
        """What is sent and said for these words, as an answer if there is a request before them."""
        if request: await self.question(request)
        return await rules.OneSentence.after(self, words)

    async def test_a_word_too_many(self):
        """Whether it is heard, or taken for voice's own, or was thrown away right before. The request is forgotten then."""
        pick, changed, forgotten = random.Random(50), 0, 0
        for _ in range(150):
            request, answer, given, _ = pick.choice([*NUMBERS, *WITH_NAMES])
            condition, parts = pick.choice(self.CONDITIONS), answer.split()
            at, how = pick.choice([0, len(parts), pick.randrange(len(parts))]), pick.choice(["heard", "cut", "thrown", "fine"])
            words = " ".join([*parts[:at], condition, *parts[at:]]) if how in ("heard", "cut") else answer
            with self.subTest(request, words=words, condition=condition, how=how):
                await self.start_again()
                await self.question(request)
                if how == "cut": self.mode.without_echo = lambda raw, old, words=words, left=answer: left if raw == words else raw
                if how == "thrown": self.mode.thrown = f"{condition},", self.mode.hearing.milliseconds
                sent, said = await rules.OneSentence.after(self, words)
                self.assertEqual(sent, [given] if how == "fine" else [], said)
                changed += bool(sent)
                if sent: continue
                self.assertEqual(len(said), 1)
                if "?" in said[0]:   # All of it may be a title. No task has that one, so voice asks for another.
                    self.assertIn("called", words)
                    continue
                await self.hear(answer, True)   # A "yes" to nothing isn't taken at all.
                await self.until(lambda: self.count("answered") + self.count("not_taken") > self.asked)
                self.assertEqual(self.sent(), [], "The request was still open.")
                forgotten += 1
        self.assertGreater(min(changed, forgotten), 20)

    async def test_whatever_is_between_two_numbers(self):
        for between, numbers in ((" ", []), (" and ", ["24", "25"]), (", ", []), *((one, []) for one in ("-", "/", " to ", "–", ".", ":", " or ", " - ", "+", "_", "\\", "'", " not "))):
            with self.subTest(between):
                sent, said = await self.answered("Close it.", f"Tasks 24{between}25 in Pear.")
                self.assertEqual([one["task"] for one in sent], [f"#{number}" for number in numbers], said)

    def only_what_it_means(self, words, given, sent, said):
        """What was sent is the one meaning that the words have with what Build has now."""
        if not sent: return self.assertTrue(said)
        agents, projects = {row["name"] for row in self.agents.rows}, {"Pear", *(row["name"] for row in self.projects.rows)}   # Pear is open on the screen.
        meant = [{**{key: value for key, value in one.given().items() if key not in ("title", "whole")}, **({"task": given["task"]} if one.title else {})} for one in G.readings(words, agents, projects)]
        self.assertEqual((sent, meant), ([given], [given]))
        if "Soup" in words: self.assertEqual(sum(row["name"] == "Soup" and row["project"] == "Pear" for row in self.tasks), 1)

    async def test_lists_that_change_between_two_pages(self):
        """Once, and Build is asked again. Every time, and the names aren't certain."""
        pick, changed = random.Random(51), {1: 0, 99: 0}
        many = rules.rows(*(f"Helper {word}" for word in ("one", "two", "three", "four", "five")))
        for request, answer, given, words in [*AT_ONCE, *WITH_NAMES] * 12:
            which, move, times, new = pick.choice(["agents", "projects", "tasks"]), pick.choice([*MOVES]), pick.choice([1, 99]), pick.choice(pick.choice([MATTER, OTHERS]))
            if which == "tasks" and "Soup" not in words: continue
            with self.subTest(request, answer=answer, which=which, move=move, times=times, new=new):
                await self.start_again()
                if request: await self.question(request)
                if which == "tasks":
                    pages = Pages([task(7, "Soup"), *(task(n, "Soup again") for n in range(8, 12))], 2, move, times, task(20, "Soup"))
                    self.answers["find_tasks"] = pages
                else:
                    pages = Pages(pick.sample(every := [*getattr(self, which).rows, *many], len(every)), 2, move, times, rules.rows(new)[0])
                    setattr(self, which, pages)
                sent, said = await rules.OneSentence.after(self, answer)
                self.tasks = pages.rows if which == "tasks" else self.tasks
                self.only_what_it_means(words, given, sent, said)
                if times == 99: self.assertEqual(sent, [])
                changed[times] += bool(sent)
        self.assertGreater(changed[1], 10)

    async def test_an_agent_or_a_project_that_comes_between_two_turns(self):
        """Before the answer, before Build is asked for its names, or after that and before anything is sent."""
        pick, changed = random.Random(52), 0
        by_chance = [(one, pick.choice(["agents", "projects"]), pick.choice(pick.choice([MATTER, OTHERS])), pick.choice([0, 1, 1, 2])) for one in [*AT_ONCE, *WITH_NAMES] * 14]
        always = [(AT_ONCE[0], "agents", "Ready"), (AT_ONCE[1], "projects", "Pear"), (AT_ONCE[2], "agents", "Mira"), (WITH_NAMES[0], "projects", "Backlog"), (WITH_NAMES[1], "projects", "Plum"), (WITH_NAMES[2], "agents", "Mira"), (WITH_NAMES[3], "agents", "Mira")]
        for (request, answer, given, words), which, new, late in [*by_chance, *((*one, 1) for one in always)]:
            with self.subTest(request, answer=answer, which=which, new=new, late=late):
                await self.start_again()
                await (self.question(request) if request else rules.OneSentence.after(self, "Tell me a joke."))   # The names were read before.
                pages, reads = getattr(self, which), itertools.count(1)

                def come(given, pages=pages, reads=reads, late=late, new=new):
                    if next(reads) == late + 1: pages.rows.append({**rules.rows(new)[0], "id": "new", "project": "Plum"})
                    return pages(given)
                if late: setattr(self, which, come)
                else: come({})
                sent, said = await rules.OneSentence.after(self, answer)
                said = [one for one in said if one != MOMENT]
                setattr(self, which, pages)
                if late < 2: self.only_what_it_means(words, given, sent, said)
                changed += bool(sent)
                if ((request, answer, given, words), which, new, late) in [(*one, 1) for one in always]: self.assertEqual((sent, said), ([], [NAMES_CHANGED]))
        self.assertGreater(changed, 40)


for case in (TitlesInAnswers, NamesInAnswers, ClaimsAroundAnswers, Answers): globals()[f"{case.__name__}WithOwnCalls"] = type(f"{case.__name__}WithOwnCalls", (case,), {"owns": True, "__module__": __name__})
del case   # Or it would be found twice.


if __name__ == "__main__": unittest.main()
