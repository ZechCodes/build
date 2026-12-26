"""Asking which of several things is meant, and understanding the answer: `python -m unittest test_which`."""
import unittest

from which import called, picked, question


def one(name, project="Pear", device="Goblin", kind="agent", **more): return {"id": f"{kind}-{name}{project}{device}".lower(), "name": name, "project": project, "device": device, **more}


class WhichTest(unittest.TestCase):
    def test_the_question_says_what_differs(self):
        for choices, asked in (
                ([one("Finder", device="The Beast"), one("Finder")], "Do you mean Finder on The Beast or on Goblin?"),
                ([one("Finder", "Pear"), one("Finder", "Plum")], "Do you mean Finder in Pear or in Plum?"),
                ([one("Finder"), one("Finder", "Plum"), one("Finder", "Fig")], "Do you mean Finder in Pear, in Plum or in Fig?"),
                ([one("Tool finder"), one("Path finder", "Plum")], "Do you mean Tool finder or Path finder?"),
                ([one("Project agent for Pear", device="The Beast"), one("Project agent for Pear")], "Do you mean the project agent for Pear on The Beast or on Goblin?"),
                ([one("Finder"), one("Finder", kind="task")], "Do you mean the agent Finder or the task Finder?"),
                ([one(f"Project agent for {name}", name) for name in ("Fig", "Plum", "Pear", "Lime", "Kiwi")], "Which project do you mean?")):
            with self.subTest(asked): self.assertEqual(question(choices), asked)

    def test_there_is_no_question_when_nothing_tells_them_apart(self):
        self.assertIsNone(question([one("Finder"), one("Finder")]))
        self.assertIsNone(question([one(name) for name in "abcde"]))
        self.assertIsNone(question([]))

    def test_the_answer_leaves_those_it_fits(self):
        beast, goblin, plum = one("Finder", device="The Beast"), one("Finder"), one("Finder", "Plum")
        for words, left in {"Goblin.": [goblin, plum], "The one on the beast.": [beast], "On Beast, please.": [beast], "The one in Plum": [plum], "Pear on Goblin": [goblin],
                            "The Goblin device": [goblin, plum], "No, the Plum project.": [plum], "Both.": [], "Never mind.": [], "Goblin, and tell it to stop.": [], "Yes.": [],
                            "The first one.": [], "Finder.": []}.items():
            with self.subTest(words): self.assertEqual(picked([beast, goblin, plum], words), left)

    def test_a_kind_may_be_the_answer(self):
        agent, task = one("Finder"), one("Finder", kind="task", number=31)
        for words, left in {"The task.": [task], "The agent": [agent], "Number 31": [task]}.items():
            with self.subTest(words): self.assertEqual(picked([agent, task], words), left)

    def test_a_choice_is_called_by_its_name_and_place(self):
        beast, goblin = one("Finder", device="The Beast"), one("Finder")
        self.assertEqual(called(goblin, [beast, goblin]), "Finder on Goblin")
        self.assertEqual(called(goblin, [one("Tool finder"), goblin]), "Finder")


if __name__ == "__main__":
    unittest.main()
