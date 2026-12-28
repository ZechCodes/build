"""How people ask for another status, and what only sounds like it: `python -m unittest test_status_asks`."""
import unittest

import status_words as W

AGENTS = ["Mira", "Photo sorter", "South crew", "Pear builder"]
PROJECTS = ["Pear", "Red Bicycle", "Salt Mill"]


def understood(words): return W.understood(words, AGENTS, PROJECTS)


class StatusAsksTest(unittest.TestCase):
    def reads(self, cases):
        for words, change in cases.items():
            with self.subTest(words):
                found = understood(words)
                self.assertEqual(found and {key: value for key, value in found._asdict().items() if value}, change)

    def not_done(self, *lines):
        for words in lines:
            with self.subTest(words): self.assertTrue((found := understood(words)) is None or found.rest, found)

    def test_ways_to_ask(self):
        mira = {"to": "Done", "agent": "Mira"}
        self.reads({
            "I want all of Mira's tasks closed.": {**mira, "to": "Closed"}, "I'd like Mira's tasks marked as done.": mira, "Take Mira's tasks and mark them as done.": mira,
            "Would you mind closing Mira's tasks?": {**mira, "to": "Closed"}, "It's time we closed Mira's tasks.": {**mira, "to": "Closed"}, "Make sure Mira's tasks are marked as done.": mira,
            "Could all of Mira's tasks be moved to review?": {**mira, "to": "In review"}, "Everything unassigned in this project goes to the backlog.": {"to": "Backlog", "agent": "nobody", "project": "this project"},
            "All of Mira's tasks back to ready.": {**mira, "to": "Ready"}, "Everything in Pear should be in progress.": {"to": "In progress", "project": "Pear"},
            "Move everything Mira closed back to backlog.": {"to": "Backlog", "agent": "Mira", "status": "Closed"}, "Change Mira's tasks from done to closed.": {"to": "Closed", "agent": "Mira", "status": "Done"},
            "This one's done. Go ahead and mark it.": {"to": "Done", "tasks": ("this task",)}, "Complete task 62.": {"to": "Done", "tasks": ("#62",)}})

    def test_asking_for_the_work_marks_nothing(self):
        self.not_done("Let's get Mira's tasks done.", "Get this done.", "I need everything in Pear done.", "I want Mira's tasks finished.", "Complete Mira's tasks.", "Complete all tasks in Pear.", "Finish Mira's tasks.",
                      "Mira's tasks need to be completed.", "Everything in Pear needs to be done.", "Make sure the tasks in Pear get done.")

    def test_questions_and_news_change_nothing(self):
        self.not_done("Can Mira's tasks be closed?", "Which of the unassigned tasks can be closed?", "Should Mira's tasks be closed?", "Could everything in Pear be closed by Friday?", "Could Mira close all of her tasks?",
                      "Mira's tasks are closed.", "Mira closed all of her tasks.", "I want Mira to close all of her tasks.", "Once Mira is done, close all of her tasks.", "Close Mira's tasks tomorrow.", "Close Mira's tasks. No, wait.")

    def test_the_tasks_that_are_done_stay_the_done_ones(self):
        self.reads({
            "Everything that's done in Pear, close it.": {"to": "Closed", "status": "Done", "project": "Pear"}, "Whatever Mira has that's done, close it.": {"to": "Closed", "agent": "Mira", "status": "Done"},
            "Get Mira's done tasks off the board, close them.": {"to": "Closed", "agent": "Mira", "status": "Done"}, "Everything Mira has in review is approved. Close it.": {"to": "Closed", "agent": "Mira", "status": "In review"}})

    def test_the_project_said_before_counts(self):
        self.reads({"Everything here is done. Close all tasks.": {"to": "Closed", "project": "this project"}, "Mira has left Pear. Close her tasks there.": {"to": "Closed", "agent": "Mira", "project": "Pear"},
                    "Mira's done here. Close her tasks.": {"to": "Closed", "agent": "Mira", "project": "this project"}})

    def test_a_part_of_them_is_never_taken_for_all(self):
        self.not_done("Close one of the unassigned tasks in Pear.", "Close one of Mira's tasks.", "Any one of Mira's tasks can be closed.", "Close the tasks on the left in Pear.", "No tasks in Pear can be closed.", "Close all but one of Mira's tasks.",
                      "Mira finished some tasks in Pear. Close them.", "Close Mira's biggest task.", "Whatever is approved in Pear can be closed.", "Close Mira's tasks and Menu writer's.", "Close Mira's tasks in Pear, no, in Salt Mill.")

    def test_two_different_changes_are_not_mixed_up(self):
        self.not_done("Close task 62 and move task 63 to in review.", "Close Mira's tasks and move Photo sorter's to ready.")

    def test_words_that_were_heard_wrongly(self):
        self.reads({"Close all tests for Mira in Pear.": {"to": "Closed", "agent": "Mira", "project": "Pear"},
                    "Move this task to an review.": {"to": "In review", "tasks": ("this task",)},
                    "Close all tasks in Pear that are an review.": {"to": "Closed", "status": "In review", "project": "Pear"}})


if __name__ == "__main__": unittest.main()
