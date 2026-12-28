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


if __name__ == "__main__": unittest.main()
