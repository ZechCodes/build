"""The questions that agents ask the user. All names are made up."""
import unittest

from questions import SOMEONE, Question, short


class Questions(unittest.TestCase):
    def test_who_asks_and_what_it_is_about(self):
        question = Question({"id": "request-1", "asked_by": "Paper Mill", "about": "#42 Retry uploads", "request": "How often?", "options": ["Three times", 5]})
        self.assertEqual((question.id, question.by, question.about, question.text, question.options), ("request-1", "Paper Mill", "#42 Retry uploads", "How often?", ["Three times", "5"]))

    def test_the_older_app_gives_a_tasks_question_the_tasks_name(self):
        question = Question({"id": "request-3", "name": "Retry uploads", "number": 42, "request": "Now?"})
        self.assertEqual((question.by, question.about, question.options), (SOMEONE, "#42 Retry uploads", []))

    def test_short(self): self.assertEqual((short("one two", 7), short("one two three", 8)), ("one two", "one two…"))


if __name__ == "__main__": unittest.main()
