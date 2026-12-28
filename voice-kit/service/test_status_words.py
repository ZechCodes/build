"""Requests for another status, in the user's own words: `python -m unittest test_status_words`."""
import unittest

import status_words as W

AGENTS = ["Mira", "Photo sorter", "South crew", "Pear builder"]
PROJECTS = ["Pear", "Red Bicycle", "Salt Mill"]


def said(change): return change and {key: value for key, value in change._asdict().items() if value}


class StatusWordsTest(unittest.TestCase):
    def reads(self, way, cases):
        for words, change in cases.items():
            with self.subTest(words): self.assertEqual(said(way(words, AGENTS, PROJECTS)), change)

    def test_single_tasks(self):
        self.reads(W.asked, {
            "Close this task.": {"to": "Closed", "tasks": ("this task",)}, "Mark this one as done.": {"to": "Done", "tasks": ("this task",)},
            "Close the task I'm looking at.": {"to": "Closed", "tasks": ("this task",)}, "Put this ticket back in the backlog.": {"to": "Backlog", "tasks": ("this task",)},
            "Move task 212 to in review.": {"to": "In review", "tasks": ("#212",)}, "Close #212.": {"to": "Closed", "tasks": ("#212",)}, "Okay, close 212.": {"to": "Closed", "tasks": ("#212",)},
            "Close tasks 62, 63 and 64.": {"to": "Closed", "tasks": ("#62", "#63", "#64")}, "Task 62 can be closed.": {"to": "Closed", "tasks": ("#62",)},
            "Close the task about soup in Pear.": {"to": "Closed", "tasks": ("soup",), "project": "Pear"}, "Mark Print recipe cards as done.": {"to": "Done", "tasks": ("Print recipe cards",)},
            "Move Mira's task about tunnel nine to in progress.": {"to": "In progress", "tasks": ("tunnel nine",), "agent": "Mira"},
            "Close Mira's task.": {"to": "Closed", "tasks": ("the only task",), "agent": "Mira"}})

    def test_all_that_fit(self):
        mira = {"to": "Closed", "agent": "Mira"}
        self.reads(W.asked, {
            "Close all of Mira's tasks in Pear.": {**mira, "project": "Pear"}, "Close all tasks for Mira on this project.": {**mira, "project": "this project"},
            "Can you close everything that Mira has in Pear?": {**mira, "project": "Pear"}, "In Pear, close all of Mira's tasks.": {**mira, "project": "Pear"}, "Close all of Mira's tasks.": mira,
            "Close all of Mira's tasks that are in review.": {**mira, "status": "In review"}, "Close Mira's backlog.": {**mira, "status": "Backlog"},
            "Close the backlog in Pear.": {"to": "Closed", "status": "Backlog", "project": "Pear"}, "Close all the unfinished tasks in Pear.": {"to": "Closed", "status": "unfinished", "project": "Pear"},
            "Close the tasks nobody has in Pear.": {"to": "Closed", "agent": "nobody", "project": "Pear"}, "Close all tasks in Pear that aren't assigned to anyone.": {"to": "Closed", "agent": "nobody", "project": "Pear"},
            "Move everything in progress in Salt Mill back to the backlog.": {"to": "Backlog", "status": "In progress", "project": "Salt Mill"},
            "Set all of South crew's done tasks in Salt Mill to closed.": {"to": "Closed", "agent": "South crew", "status": "Done", "project": "Salt Mill"},
            "Close all of Pear builder's tasks.": {"to": "Closed", "agent": "Pear builder"}, "Close all of the project agent's tasks in Pear.": {"to": "Closed", "agent": "Project agent for Pear", "project": "Pear"},
            "Close all of Pear's agent's tasks.": {"to": "Closed", "agent": "Project agent for Pear"}, "Close all of Photosorter's tasks.": {"to": "Closed", "agent": "Photo sorter"},
            "Close those.": {"to": "Closed", "spoken_of": True}, "Mark all of them as done.": {"to": "Done", "spoken_of": True}})

    def test_an_unknown_agent_goes_to_build(self):
        self.reads(W.asked, {"Close all tasks for the voice agent on this project.": {"to": "Closed", "agent": "voice agent", "project": "this project"},
                             "Close all of the voice builder's tasks in Pear.": {"to": "Closed", "agent": "voice builder", "project": "Pear"},
                             "Close everything Dock crew has in Pear.": {"to": "Closed", "agent": "Dock crew", "project": "Pear"},
                             "Close all tasks for the kite agent in Pear.": {"to": "Closed", "agent": "kite agent", "project": "Pear"},
                             "Close all tasks for the agent in Pear.": {"to": "Closed", "agent": "Project agent for Pear"}})

    def test_words_that_narrow_it_are_never_dropped(self):
        for words in ["Close all of Mira's tasks in Pear except the one about soup.", "Close all of Mira's tasks in Pear that are older than a week.", "Close the first three tasks in Pear.", "Close the 3 tasks in Pear.",
                      "Close all the tasks in Pear but not the ones in review.", "Close every task in Pear that isn't in review.", "Close all of Mira's and Photo sorter's tasks in Pear.",
                      "Close all of Mira's tasks in Pear and Red Bicycle.", "Close all of my tasks in Pear.", "Close all tasks about soup in Pear.", "Close all the soup tasks in Pear.",
                      "Close this task and all of Mira's tasks in Pear.", "Close some of Mira's tasks.", "Close half of the tasks in Pear.", "Close most of the tasks in Pear.", "Close all of Mira's old tasks.",
                      "Close Mira's tasks in Pear, no wait, in Salt Mill.", "Close all of Mira's tasks in Pear. Actually, don't.", "Close all tasks in the footer workspace.",
                      "Close Mira's tasks in Pear and mark the ones in review as done."]:
            with self.subTest(words):
                self.assertIsNone(W.asked(words, AGENTS, PROJECTS))
                self.assertTrue(W.understood(words, AGENTS, PROJECTS).rest)

    def test_other_things_are_no_change_of_status(self):
        for words in ["Tell Mira to close all of its tasks.", "Ask Mira to mark task 62 as done.", "Mira should close all of its tasks.", "Have Mira close all of its tasks.", "Mira said to close task 62.",
                      "Don't close Mira's tasks in Pear.", "Did you close all of Mira's tasks?", "Should I close all of Mira's tasks?", "If task 62 is done, close it.", "When Mira finishes, close its tasks in Pear.",
                      "Create a task in Pear to close all the old invoices.", "Move Mira to Red Bicycle.", "Move all of Mira's tasks to Photo sorter.", "Move task 62 to Red Bicycle.", "Mark all the tasks that are done.",
                      "Which tasks are in review in Pear?", "What does Mira have in Pear?", "Move the button to the left."]:
            with self.subTest(words):
                self.assertIsNone(W.asked(words, AGENTS, PROJECTS))
                self.assertIsNone(W.understood(words, AGENTS, PROJECTS))

    def test_closing_something_else_is_left_alone(self):
        for words in ["Close the window.", "Close the chat.", "Close the panel in Pear.", "Cancel that.", "Cancel the message to Mira.", "Put a note in review."]:
            with self.subTest(words): self.assertIsNone(W.asked(words, AGENTS, PROJECTS))

    def test_several_sentences(self):
        self.reads(W.understood, {
            "Mira is finished in Pear. Close all of the tasks.": {"to": "Closed", "agent": "Mira", "project": "Pear"},
            "In Pear, the tasks Mira put in review are good. Mark them as done.": {"to": "Done", "agent": "Mira", "status": "In review", "project": "Pear"},
            "We don't need Pear's backlog any more, so close everything in it.": {"to": "Closed", "status": "Backlog", "project": "Pear"},
            "Mira is done converting cups to grams. Close that task in Pear.": {"to": "Closed", "tasks": ("converting cups grams",), "agent": "Mira", "project": "Pear"},
            "Close this task and tell Mira about it.": {"to": "Closed", "tasks": ("this task",)},
            "Close this.": {"to": "Closed", "tasks": ("this task",)}})

    def test_the_one_task_of_the_sentence_before(self):
        self.reads(W.asked, {
            "Task 64 is all set. Put it down as done.": {"to": "Done", "tasks": ("#64",)}, "Uh, task number 64 is all set. Put it down as done, please.": {"to": "Done", "tasks": ("#64",)},
            "Task 62 just got started. Could you make that in progress?": {"to": "In progress", "tasks": ("#62",)},
            "This isn't ready after all. It should go back to in progress.": {"to": "In progress", "tasks": ("this task",)}})
        for words in ("Task 64 is all set. Put them down as done.", "Task 64 is all set except the login part. Close it.", "Tasks 62 and 64 are all set. Close it.",
                      "Task 64 is blocked by the login task. Close it.", "Task 64 is blocked by 62. Close it.", "I moved the login page out of task 64. Close it.", "Task 64 is all set. Close the login one.",
                      "Task 64 is all set. Mira's tasks were too. Close it.", "Task 64 is waiting on Mira. Close it.", "Task 64 isn't all set. Don't close it.", "Is task 64 all set? Close it.",
                      "Task 64 gets closed when Mira says so. Close it.", "Task 64 duplicates the login page. Close that.", "This has nothing to do with task 64. Close it.", "Task 64 is all set. This one isn't. Close it."):
            with self.subTest(words): self.assertIsNone(W.asked(words, AGENTS, PROJECTS))

    def test_other_words_for_it(self):
        self.reads(W.asked, {
            "Park this in the backlog for now, would you?": {"to": "Backlog", "tasks": ("this task",)}, "Ugh. Close task 62.": {"to": "Closed", "tasks": ("#62",)},
            "Everything with Mira's name on it in Pear should be closed.": {"to": "Closed", "agent": "Mira", "project": "Pear"}, "Park task 62.": None})

    def test_that_something_is_finished_is_no_status_to_look_for(self):
        """Its tasks are the ones that Build doesn't call done yet."""
        self.reads(W.understood, {
            "This task is finished. Close it.": {"to": "Closed", "tasks": ("this task",)},
            "Close this task, it's done.": {"to": "Closed", "tasks": ("this task",)},
            "Task 62 is done. Close it.": {"to": "Closed", "tasks": ("#62",)},
            "The soup recipe is done. Close that task.": {"to": "Closed", "tasks": ("soup recipe",), "spoken_of": True},
            "Mira is finished in Pear. Close her tasks.": {"to": "Closed", "agent": "Mira", "project": "Pear"},
            "Close all his tasks in Pear.": {"to": "Closed", "project": "Pear", "spoken_of": True},
            "That is done. Close task 62.": {"to": "Closed", "tasks": ("#62",)},
            "Weather watcher has finished everything in Pear. Close all those tasks.": {"to": "Closed", "agent": "Weather watcher", "status": "Done", "project": "Pear"}})
        for words in ("Weather watcher is finished. Close all their tasks in Pear.", "Task 62 is done. Close all those tasks."):
            with self.subTest(words): self.assertTrue(W.understood(words, AGENTS, PROJECTS).rest)

    def test_what_goes_to_build(self):
        for words, given in {
            "Close all of Mira's tasks in Pear.": {"to": "Closed", "agent": "Mira", "status": "unfinished", "project": "Pear"},
            "Close the backlog in Pear.": {"to": "Closed", "agent": "anyone", "status": "Backlog", "project": "Pear"},
            "Move task 6 to ready.": {"to": "Ready", "task": "#6"},
            "Close tasks 62 and 63 in Pear.": {"to": "Closed", "task": "#62, #63", "project": "Pear"}}.items():
            with self.subTest(words): self.assertEqual(W.asked(words, AGENTS, PROJECTS).given(), given)

    def test_a_request_that_breaks_off_is_not_carried_out(self):
        for words in ("Close all tasks in", "Close all tasks except", "Close all of Mira's tasks that are in", "Close all of Mira's tasks and"):
            with self.subTest(words): self.assertIsNone(W.asked(words, AGENTS, PROJECTS)); self.assertTrue(W.understood(words, AGENTS, PROJECTS).rest)

    def test_a_project_is_asked_for(self):
        for words, lacks in {"Close the backlog.": True, "Close all the tasks nobody has.": True, "Close everything.": True, "Close Mira's backlog.": False, "Close task 62.": False, "Close the backlog in Pear.": False}.items():
            with self.subTest(words): self.assertEqual(W.asked(words, AGENTS, PROJECTS).lacks_project, lacks)

    def test_the_project_in_a_short_answer(self):
        for words, project in {"Pear.": "Pear", "In Pear.": "Pear", "The Red Bicycle project.": "Red Bicycle", "This one.": W.HERE, "This project.": W.HERE, "Pear or Salt Mill.": None, "Never mind.": None, "Not Pear.": None, "Close task 62.": None}.items():
            with self.subTest(words): self.assertEqual(W.project_in(words, PROJECTS), project)

    def test_is_it_asked_for_at_all(self):
        for words in ("Close all of Mira's tasks.", "Move task 62 to in review and tell Mira."): self.assertTrue(W.asks(words), words)
        for words in ("Close the window.", "Cancel that.", "Tell Mira to close all of her tasks.", "Is task 62 closed?"): self.assertFalse(W.asks(words), words)

    def test_something_else_is_asked_for_too(self):
        for words in ("Close task 62 and tell Mira that it's done.", "Close task 62. Then open the backlog."): self.assertTrue(W.asks_more(words), words)
        for words in ("Close task 62.", "Close tasks 62 and 63.", "Mira is finished. Close all her tasks."): self.assertFalse(W.asks_more(words), words)
