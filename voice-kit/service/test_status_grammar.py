"""What the user may say to change a task's status, word for word: `python -m unittest test_status_grammar`."""
import random, re, string, unittest

import status_grammar as G

AGENTS, PROJECTS = {"Mira", "Photo sorter", "South crew", "Pear builder"}, {"Pear", "Red Bicycle", "Salt Mill"}
CLOSED, OPEN = {"to": "Closed"}, {"status": "unfinished"}   # "All tasks" are those that aren't done.
MIRA, ALL = {**CLOSED, "agent": "Mira", **OPEN}, {**CLOSED, "agent": "anyone", **OPEN}
IN_PEAR = {"project": "Pear"}

# Every kind of request, and what Build gets for it.
CHANGES = {
    "Close this task.": {**CLOSED, "task": "this task"}, "Mark this one as done.": {"to": "Done", "task": "this task"}, "Okay, please put this one back in the backlog.": {"to": "Backlog", "task": "this task"},
    "Can you close this task?": {**CLOSED, "task": "this task"}, "Close task 62.": {**CLOSED, "task": "#62"}, "Close #62, please.": {**CLOSED, "task": "#62"}, "Move task 212 to in review.": {"to": "In review", "task": "#212"},
    "Close tasks 62 and 63 in Pear.": {**CLOSED, "task": "#62, #63", **IN_PEAR}, "In Pear, close tasks 62, 63 and 64.": {**CLOSED, "task": "#62, #63, #64", **IN_PEAR},
    "Move task 62 in Pear to in review.": {"to": "In review", "task": "#62", **IN_PEAR}, "Put the task called Soup in Pear back in the backlog.": {"to": "Backlog", "title": "Soup", **IN_PEAR, "whole": "Soup in Pear\nSoup in Pear back"},
    "Close the task called Soup in Pear.": {**CLOSED, "title": "Soup", **IN_PEAR, "whole": "Soup in Pear"}, "Close the Soup task.": {**CLOSED, "title": "Soup"},
    "Close all of Mira's tasks.": MIRA, "Close all tasks for Mira in Pear.": {**MIRA, **IN_PEAR}, "Close Mira's tasks.": MIRA, "Close all of Mira's tasks in this project.": {**MIRA, "project": "this project"},
    "Mark everything Photo sorter has in Red Bicycle as done.": {"to": "Done", "agent": "Photo sorter", "project": "Red Bicycle", **OPEN}, "Move Mira's in review tasks to done.": {"to": "Done", "agent": "Mira", "status": "In review"},
    "Close every unassigned task in Pear.": {**ALL, "agent": "nobody", **IN_PEAR}, "Close everything nobody has in Pear.": {**ALL, "agent": "nobody", **IN_PEAR},
    "Close the backlog in Pear.": {**ALL, "status": "Backlog", **IN_PEAR}, "Close all the tasks in Pear that are done.": {**ALL, "status": "Done", **IN_PEAR}, "Close all tasks that aren't finished in Pear.": {**ALL, **IN_PEAR},
    "In Pear, close whatever Mira still has open.": {**MIRA, **IN_PEAR}, "Mira's tasks in Pear can all be closed.": {**MIRA, **IN_PEAR},
    "I don't need anything Mira has in Pear any more, so close it all.": {**MIRA, **IN_PEAR}, "Mira is finished in Pear. Close all her tasks.": {**MIRA, **IN_PEAR},
    "Mira's tasks in Pear are fine. Close them.": {**MIRA, **IN_PEAR}, "Clear out Pear's backlog. Close everything in it.": {**ALL, "status": "Backlog", **IN_PEAR}}

ADDED = ("not", "don't", "any", "one", "or", "except", "if", "unless", "was", "maybe", "I said", "can I")
# What the longer sentence means, where it means something. Every other one must change nothing.
STILL_MEANS = {"Close all the tasks in Pear that are not done.": {**ALL, **IN_PEAR}}


def titled(sentence):
    """A title is all that stands between these words. Only a task that is called exactly so is changed."""
    found = re.fullmatch(r"(?:Close the task called (.+)\.|Put the task called (.+) (?:in|into|to) the backlog\.|Close the (.+) task\.)", sentence)
    return found and next(filter(None, found.groups()))


def only(words, agents=AGENTS, projects=PROJECTS):
    """What would be changed for these words; None if nothing would."""
    found = G.readings(words, agents, projects)
    return next(iter(found)).given() if len(found) == 1 and not next(iter(found)).which else None


class Sentences(unittest.TestCase):
    def test_what_changes_a_task(self):
        for words, given in CHANGES.items():
            with self.subTest(words): self.assertEqual(only(words), given)

    def test_the_apostrophe_may_be_missing(self):
        """Parakeet writes "Mira's", "Miras" and "Miras'"."""
        for words, given in CHANGES.items():
            for other in ("s", "s'"):
                with self.subTest(said := words.replace("'s", other)): self.assertEqual(only(said), given)
        self.assertIsNone(only("Close all of Miras tasks.", AGENTS | {"Miras"}))
        self.assertIsNone(only("Close all of Miras' tasks.", AGENTS | {"Miras"}))
        self.assertIn(("agent", "dock crew"), {one.unknown for one in G.unknown_names("close all of dock crews tasks", AGENTS, PROJECTS)})
        self.assertFalse(G.unknown_names("close all of this tasks", AGENTS, PROJECTS))

    def test_an_added_word_changes_nothing_or_what_it_means(self):
        """Nobody has to have thought of the word: whatever isn't in the grammar ends the matter."""
        for words in CHANGES:
            parts = words.split()
            for added in ADDED:
                for at in range(len(parts) + 1):
                    longer = " ".join([*parts[:at], added, *parts[at:]])
                    given, title = only(longer), titled(longer)
                    if title and given: self.assertIn(title, [given.get("title"), *given.get("whole", "").splitlines()], longer)
                    else: self.assertEqual(given, STILL_MEANS.get(longer), longer)

    def test_a_missing_beginning_or_end_changes_nothing(self):
        """Or what the shorter words say by themselves: "Close all tasks in" isn't about all tasks."""
        for words in ("Close all tasks in", "Close all tasks except", "Close all of Mira's tasks that are in", "Close all of Mira's tasks and", "Close tasks 62 and", "of Mira's tasks in Pear.", "tasks for Mira in Pear."):
            with self.subTest(words): self.assertIsNone(only(words))

    def test_a_question_a_report_or_a_second_thought_changes_nothing(self):
        for words in ("Can I close task 4 in Pear?", "Close task 4 in Pear?", "Should you close task 4 in Pear?", "Close task 4 in Pear. No, I don't want you to.", "Close task 4 in Pear. I do not want that.", "The email said: Close task 4 in Pear.",
                      "He said \"Close task 4 in Pear.\"", "If the release passed, close task 4 in Pear.", "We haven't decided. Close task 4 in Pear.", "Close task 4 in Pear when Mira is ready.", "Don't close task 4 in Pear.", "Task 4 in Pear was closed.",
                      "Tell Mira to close all of her tasks.", "Close the window.", "Cancel that.", "Never mind.", "Close task 4 and tell Mira that it's done.", "Move the meeting to in review.", "Close all tasks that were in review in Pear."):
            with self.subTest(words): self.assertEqual(G.readings(words, AGENTS, PROJECTS), set())

    def test_some_of_them_are_asked_about(self):
        for words in ("Close any task in Pear.", "Close any one task for Mira in Pear.", "Close one of Mira's tasks.", "Close a task in Pear.", "Close some tasks in Pear.", "Close either task 1 or task 2.", "Close task 1 or 2 in Pear.",
                      "Close the first task in Pear.", "Close the last two tasks in Pear.", "Close two tasks in Pear.", "Close another task in Pear.", "Close half of Mira's tasks.", "Close it.", "Close those tasks.", "Move them to in review."):
            with self.subTest(words): self.assertIsNone(only(words))
        for words in ("Close one of Mira's tasks.", "Close task 1 or 2 in Pear.", "Close it."):
            with self.subTest(words): self.assertTrue(all(one.which for one in G.readings(words, AGENTS, PROJECTS) or [None]))

    def test_a_name_that_could_be_something_else(self):
        """One meaning has to be left with the names that Build has."""
        self.assertEqual(only("Close all ready tasks in Pear."), {**ALL, "status": "Ready", **IN_PEAR})
        self.assertIsNone(only("Close all ready tasks in Pear.", AGENTS | {"Ready"}))
        self.assertIsNone(only("Close all of Orchard's tasks.", {"Orchard"}, {"Orchard"}))
        self.assertEqual(only("Close all of Pear builder's tasks."), {**ALL, "agent": "Pear builder"})

    def test_a_name_that_build_doesnt_have(self):
        for words, unknown in {"Close all of Kim's tasks.": ("agent", "Kim"), "Close all tasks in Plum.": ("project", "Plum")}.items():
            with self.subTest(words):
                self.assertEqual(G.readings(words, AGENTS, PROJECTS), set())
                self.assertIn(unknown, {(kind, name.capitalize()) for kind, name in (one.unknown for one in G.unknown_names(words, AGENTS, PROJECTS))})
        self.assertFalse(G.unknown_names("Close all of Mira's tasks.", AGENTS, PROJECTS))

    def test_a_title_that_build_takes_for_something_else(self):
        for words in ("Close the task called 42.", "Close the task called 42 in Pear.", "Mark the task called This as done."):
            with self.subTest(words): self.assertIsNone(only(words))

    def test_a_number_that_was_heard_in_parts_is_one(self):
        """No task is called by two numbers."""
        for words, number in {"Close task 2 12.": "#212", "Close task 20 40.": "#2040", "Close task 2 oh 9.": "#209"}.items():
            with self.subTest(words): self.assertEqual(only(words), {**CLOSED, "task": number})
        for words in ("Close tasks 2 12.", "Close task 2, 12.", "Close task 62 63 64."):
            with self.subTest(words): self.assertNotIn(only(words), ({**CLOSED, "task": "#212"}, {**CLOSED, "task": "#626364"}))

    def test_digits_are_only_one_number_across_spaces(self):
        """Anything else between them may be a range, a list or a slip."""
        between = ["-", "/", "–", "—", "−", "‑", " - ", " to ", " through ", " until ", " or ", ".", ". ", ":", "+", "&", "=", "~", "_", "*", "x", "?", "'", "|", "\\", " till ", "...", ", ", ",", ";", " versus ", " and not "]
        pick = random.Random(17)
        for one in [*between, *("".join(pick.choices(string.punctuation + "–—… ", k=pick.randint(1, 3))) for _ in range(400))]:
            for words in (f"Close task 17{one}18 in Pear.", f"Close task 2{one}12.", f"In Pear, close tasks 17{one}18 and 20.", f"Mark task 17{one}18 as done."):
                given = only(words)
                if not given: continue
                with self.subTest(words):
                    separate = re.sub(r"\s+", " ", words.replace(one, " and " if one.strip() in (",", "&") else " "))
                    self.assertTrue(not one.strip() or one.strip() in (",", "&", "#") and "tasks" in words, "not only spaces")
                    self.assertEqual(re.findall(r"\d+", given["task"]), re.findall(r"\d+", separate if one.strip() else re.sub(r"(?<=\d) (?=\d)", "", separate)))
        for one in ("", " ", "  ", "   "): self.assertEqual(only(f"Close task 2{one}12."), {**CLOSED, "task": "#212"})

    def test_a_project_is_missing(self):
        for words, lacks in {"Close the backlog.": True, "Close all unassigned tasks.": True, "Close all tasks.": True, "Close Mira's backlog.": False, "Close task 62.": False, "Close the backlog in Pear.": False}.items():
            with self.subTest(words): self.assertEqual([one.lacks_project for one in G.readings(words, AGENTS, PROJECTS)], [lacks])

    def test_the_answer_to_a_question(self):
        project = lambda words: {one.project for one in G.answers(words, "project", AGENTS, PROJECTS)}
        for words, meant in {"Pear.": {"Pear"}, "In Pear.": {"Pear"}, "The Red Bicycle project.": {"Red Bicycle"}, "This project.": {G.HERE}, "Pear or Salt Mill.": set(), "Never mind.": set(), "Not Pear.": set(), "Close task 62.": set()}.items():
            with self.subTest(words): self.assertEqual(project(words), meant)
        for words, agrees in {"Yes.": True, "Yes, please.": True, "That's right.": True, "Yes, but not now.": False, "No.": False, "Yes or no?": False}.items():
            with self.subTest(words): self.assertEqual(bool(G.agrees(words)), agrees)


# Names that contain each other, a status, a number or a word of the grammar.
NAMES = ["Ready", "Done", "Backlog", "In review", "All", "And", "In", "Open", "This", "This project", "Nobody", "Everything", "Pear", "Pear builder", "Pear and Plum", "Plum", "All hands", "Four", "Task 4", "42", "Log", "Log in", "Log in in Pear", "Mira", "Mira and Plum", "Finished in Pear",
         "Project agent for Pear", "Unassigned", "Tasks", "Closed", "Not done", "For Mira", "Backlog in Plum", "One", "The", "Them"]
SAID = {"Closed": "Close {}.", "Done": "Mark {} as done.", "In review": "Move {} to in review.", "Backlog": "Put {} back in the backlog."}
KINDS = {"": "", "Ready": "ready ", "In review": "in review ", "Backlog": "backlog ", "unfinished": "unfinished ", "Done": "finished "}


class GeneratedNames(unittest.TestCase):
    def sentence(self, pick, agents, projects):
        """A request, and what it was made of."""
        to, place = pick.choice(list(SAID)), pick.choice(["", pick.choice(projects)])
        there, meant = f" in {place}" if place else "", {"to": to, **({"project": place} if place else {})}
        kind = pick.randrange(4)
        if kind == 0:
            numbers = [pick.randint(1, 99) for _ in range(pick.randint(1, 3))]
            what = f"task {numbers[0]}" if len(numbers) == 1 else f"tasks {', '.join(map(str, numbers[:-1]))} and {numbers[-1]}"
            return SAID[to].format(what + there), {**meant, "task": ", ".join(f"#{number}" for number in dict.fromkeys(numbers))}
        if kind == 1:
            title = pick.choice(NAMES)
            return SAID[to].format(pick.choice([f"the task called {title}", f"the {title} task"]) + there), {**meant, "title": title}
        status = pick.choice(list(KINDS))
        meant["status"] = status or "unfinished"
        if kind == 2: return SAID[to].format(f"all {KINDS[status]}tasks{there}"), {**meant, "agent": "anyone"}
        agent, its = pick.choice(agents), pick.choice(["'s", "s"])
        return SAID[to].format(pick.choice([f"all of {agent}{its} {KINDS[status]}tasks{there}", f"all {KINDS[status]}tasks for {agent}{there}"])), {**meant, "agent": agent}

    def test_nothing_else_than_what_the_sentence_was_made_of(self):
        pick, understood = random.Random(2040), 0
        for _ in range(1500):
            agents, projects = pick.sample(NAMES, 4), pick.sample(NAMES, 4)
            words, meant = self.sentence(pick, agents, projects)
            given = only(words, set(agents), set(projects))
            if given is None: continue   # Voice asks, or changes nothing.
            understood += 1
            if meant.get("title") in given.pop("whole", "").splitlines(): continue   # Only a task that is called exactly so is changed.
            self.assertEqual(given, meant, (words, agents, projects))
        self.assertGreater(understood, 750)


if __name__ == "__main__": unittest.main()
