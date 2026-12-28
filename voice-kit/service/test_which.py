"""Asking which of several things is meant, and understanding the answer: `python -m unittest test_which`."""
import unittest

from which import about, called, picked, question, undecided


def one(name, project="Pear", device="Laptop", kind="agent", **more): return {"id": f"{kind}-{name}{project}{device}".lower(), "name": name, "project": project, "device": device, **more}


class WhichTest(unittest.TestCase):
    def test_the_question_says_what_differs(self):
        for choices, asked in (
                ([one("Finder", device="The Tower"), one("Finder")], "Do you mean Finder on The Tower or on Laptop?"),
                ([one("Finder", "Pear"), one("Finder", "Plum")], "Do you mean Finder in Pear or in Plum?"),
                ([one("Finder"), one("Finder", "Plum"), one("Finder", "Fig")], "Do you mean Finder in Pear, in Plum or in Fig?"),
                ([one("Tool finder"), one("Path finder", "Plum")], "Do you mean Tool finder or Path finder?"),
                ([one("Project agent for Pear", device="The Tower"), one("Project agent for Pear")], "Do you mean the project agent for Pear on The Tower or on Laptop?"),
                ([one("Finder"), one("Finder", kind="task")], "Do you mean the agent Finder or the task Finder?"),
                ([one(f"Project agent for {name}", name) for name in ("Fig", "Plum", "Pear", "Lime", "Kiwi")], "Which project do you mean?")):
            with self.subTest(asked): self.assertEqual(question(choices), asked)

    def test_there_is_no_question_when_nothing_tells_them_apart(self):
        self.assertIsNone(question([one("Finder"), one("Finder")]))
        self.assertIsNone(question([one(name) for name in "abcde"]))
        self.assertIsNone(question([]))

    def test_the_answer_leaves_those_it_fits(self):
        tower, laptop, plum = one("Finder", device="The Tower"), one("Finder"), one("Finder", "Plum")
        for words, left in {"Laptop.": [laptop, plum], "The one on the tower.": [tower], "On Tower, please.": [tower], "The one in Plum": [plum], "Pear on Laptop": [laptop],
                            "The Laptop device": [laptop, plum], "No, the Plum project.": [plum], "Both.": [], "Never mind.": [], "Laptop, and tell it to stop.": [], "Yes.": [],
                            "The first one.": [], "Finder.": []}.items():
            with self.subTest(words): self.assertEqual(picked([tower, laptop, plum], words), left)

    RULED_OUT = ("No, not Laptop.", "Not the one on Laptop", "I'm not on Laptop", "It isn't Laptop.", "It isn’t on Laptop", "Don't use Laptop", "Except Laptop", "Anything but Laptop.", "Never Laptop",
                 "The one that's not on Laptop")
    ASKED = ("Is it on Laptop?", "Laptop?", "Is it on Laptop", "Isn't it on Laptop?")

    def test_a_choice_that_is_ruled_out_or_asked_about_is_not_picked(self):
        choices = [one("Finder", device="The Tower"), one("Finder")]
        for words in self.RULED_OUT + self.ASKED:
            with self.subTest(words): self.assertEqual((picked(choices, words), undecided(words)), ([], True))
        for words in ("No, on Laptop", "No, Laptop.", "Yes, the one on Laptop", "It's on Laptop."):
            with self.subTest(words): self.assertEqual((picked(choices, words), undecided(words)), (choices[1:], False))

    def test_a_name_is_about_the_choices_if_it_says_nothing_else(self):
        choices = [one("Project agent for Pear", device="The Tower"), one("Project agent for Pear")]
        for name in ("Pear", "Pear's agent on The Tower", "Project agent for Pear on Laptop", "the agent on Laptop"):
            with self.subTest(name): self.assertTrue(about(choices, name))
        for name in ("Ann", "Ann on Laptop", "Plum's agent"):
            with self.subTest(name): self.assertFalse(about(choices, name))

    def test_a_name_may_have_an_owner_in_it(self):
        choices = [one("Ann's finder"), one("Bob's finder")]
        for words in ("Ann's.", "Ann's finder", "Ann"): self.assertEqual(picked(choices, words), choices[:1], words)

    def test_a_kind_may_be_the_answer(self):
        agent, task = one("Finder"), one("Finder", kind="task", number=31)
        for words, left in {"The task.": [task], "The agent": [agent], "Number 31": [task]}.items():
            with self.subTest(words): self.assertEqual(picked([agent, task], words), left)

    def test_a_choice_is_called_by_its_name_and_place(self):
        tower, laptop = one("Finder", device="The Tower"), one("Finder")
        self.assertEqual(called(laptop, [tower, laptop]), "Finder on Laptop")
        self.assertEqual(called(laptop, [one("Tool finder"), laptop]), "Finder")


if __name__ == "__main__":
    unittest.main()
