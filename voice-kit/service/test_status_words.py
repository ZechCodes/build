"""Loose rules about words for tasks and their status: `python -m unittest test_status_words`."""
import unittest

import status_words as W

AGENTS, PROJECTS = ["Mira", "Photo sorter"], ["Pear", "Red Bicycle"]


class StatusWordsTest(unittest.TestCase):
    def test_whose_list_it_is(self):
        for words, agent in {"Which tasks does Mira have?": "Mira", "What are Photo sorter's open tasks in Pear?": "Photo sorter", "What is Mira working on?": "Mira",
                             "Which tasks are in Pear?": "", "Which tasks do Mira and Photo sorter have?": "", "Which tasks doesn't Mira have?": "", "What did Mira say?": ""}.items():
            with self.subTest(words): self.assertEqual(W.whose_list(words, AGENTS, PROJECTS), agent)

    def test_a_list_of_what_isnt_finished(self):
        for words, unfinished in {"Which tasks in Pear are still open?": True, "Which tasks aren't done?": True, "Which tasks are in review?": False, "Which tasks are there in Pear?": False, "Open the backlog.": False}.items():
            with self.subTest(words): self.assertEqual(W.asks_for_open(words), unfinished)

    def test_is_it_asked_for_at_all(self):
        for words in ("Close all of Mira's tasks.", "Move task 62 to in review and tell Mira."): self.assertTrue(W.asks(words), words)
        for words in ("Close the window.", "Cancel that.", "Tell Mira to close all of her tasks.", "Is task 62 closed?"): self.assertFalse(W.asks(words), words)

    MAY_CHANGE = [
        "Close task 62 in Pear.", "Do not close task 62 in Pear.", "Don't close task 62.", "If task 61 is done, close task 62.", "Tell Mira to close task 62 in Pear.", "Can you close task 62?", "Can I close task 62?",
        "Could task 62 be marked as done?", "Should I close task 62?", "Would you mind closing task 62?", "How about closing 62?", "Why don't you close 62?", "Is it okay to close task 62?", "Is task 62 done? Then close it.",
        "Is task 62 done and close it?", "Find task 62 and close it.", "Show me task 62, then mark it as done.", "Task 62 is done.", "Task 62 should be closed.", "I want task 62 done.", "I finished task 5.", "Get 62 to done.",
        "Check off task 62.", "See that task 62 gets closed.", "Make sure 62 is closed.", "Tell me once task 62 is closed.", "Reopen task 4.", "Reopening 62 would be nice.", "Is task 62 closed if task 61 is?", "Close task 62?",
        "Move it to in review.", "Complete task 5.", "Tick task 5 off.", "What if you closed task 62?", "Okay, and now close them.", "Never mind closing task 62.", "Unless task 61 is open, close 62.",
        "Mira is going to close task 62.", "Ask Mira whether she can close task 62.", "Please set task 62's status to done.", "Are you able to close task 62?"]
    ONLY_ASKS = [
        "Which tasks are closed?", "Is task 62 done?", "Is task 62 closed?", "Did you close task 62?", "Did Mira close task 62?", "Show me the closed tasks.", "Can you show me which tasks are in review?",
        "List everything in review.", "What is in the backlog?", "Tell me which tasks are done.", "Do you know if task 62 is closed?", "Check whether task 62 is closed.", "Check if task 62 is done.", "How many tasks are closed?",
        "Who closed task 62?", "When was task 62 closed?", "Which tasks need to be closed?", "What did Mira finish today?", "What did you close?", "Why was task 62 closed?", "What's the status of task 62?",
        "Has task 62 been closed?", "I'd like to know whether task 62 is done.", "You closed task 62?", "What are Mira's tasks?", "Open task 62.", "Tell Mira the review is ready.", "Ask Mira to run the tests.",
        "Create a task to paint the door.", "Thanks.", "Open Pear.", "Find the tasks that are done.", "Do I have any closed tasks?", "How does one close a task?", "What about the closed ones?"]

    def test_a_pure_question_and_everything_else(self):
        """Dory may answer the one. After the other, code says what came of it. In doubt it is no question."""
        for words in self.MAY_CHANGE: self.assertTrue(W.may_change(words), words)
        for words in self.ONLY_ASKS: self.assertFalse(W.may_change(words), words)


if __name__ == "__main__": unittest.main()
