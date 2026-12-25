"""Which accounts and cases there are, and how a smaller set builds on the everyday account."""

from pathlib import Path
import tempfile
import unittest

from cases import ACTIONS, load_account, load_cases, measurement_files
from scoring import CORRECT, score_turn

HERE = Path(__file__).parent
MEASUREMENTS = sorted(folder.name for folder in (HERE / "measurements").iterdir())


class AccountTest(unittest.TestCase):
    def account(self, text):
        with tempfile.TemporaryDirectory() as folder:
            base, more = Path(folder, "base.yaml"), Path(folder, "more.yaml")
            base.write_text("devices: [{name: Goblin, environments: [{name: Kettle, projects: "
                            "[{name: Recipes, tasks: [{title: Scale, status: backlog}]}]}]}]")
            more.write_text(text)
            return load_account(more)

    def test_an_account_can_add_to_another(self):
        account = self.account("like: base.yaml\ndevices: [{name: Goblin, environments: ["
                               "{name: Kettle, projects: [{name: Recipes, tasks: [{title: Print, status: backlog}]}]}, "
                               "{name: Violet, projects: [{name: Player, tasks: []}]}]}]")
        self.assertEqual([device["name"] for device in account.devices], ["Goblin"])
        self.assertEqual(account.projects["Recipes"]["tasks"], {"Scale", "Print"})
        self.assertEqual(account.projects["Player"]["environment"], "Violet")

    def test_every_measurement_has_cases_that_fit_its_account(self):
        self.assertEqual(MEASUREMENTS, ["busy-projects", "command-names", "long-lists"])
        for name in MEASUREMENTS:
            account, cases = measurement_files(name)
            self.assertTrue(load_cases([cases], load_account(account)))

    def test_the_everyday_cases_fit_the_everyday_account(self):
        groups = {case["group"] for case in load_cases(sorted((HERE / "cases").glob("*.yaml")), load_account(HERE / "account.yaml"))}
        self.assertEqual(len(groups), 7)


class ShapeTest(unittest.TestCase):
    def test_all_is_a_kind_that_can_be_counted_and_stands_alone(self):
        account = load_account(HERE / "account.yaml")
        for extra in ("facts: [Goblin], all: project", "facts: [Goblin], all: device, only: device", "nothing: true, all: device"):
            with self.subTest(extra), tempfile.TemporaryDirectory() as folder:
                path = Path(folder, "cases.yaml")
                path.write_text(f"group: One\ncases: [{{id: one, turns: [{{say: List them., {extra}}}]}}]")
                with self.assertRaisesRegex(ValueError, "takes the place of `only`"):
                    load_cases([path], account)


class ExampleTest(unittest.TestCase):
    """Each message a case asks for is scored fairly: a good one passes, and so does passing on every word."""

    def test_the_example_and_the_exact_words_both_count_as_correct(self):
        account = load_account(HERE / "account.yaml")
        for case in load_cases(sorted((HERE / "cases").glob("*.yaml")), account):
            for turn in case["turns"]:
                for kind in ACTIONS[:3]:
                    if kind in turn:
                        for text in (turn[kind]["example"], turn["say"]):
                            self.check(case["id"], turn, kind, text, account)

    def test_the_example_of_an_answer_with_a_no_in_it_counts_as_correct(self):
        account, described = load_account(HERE / "account.yaml"), 0
        for case in load_cases(sorted((HERE / "cases").glob("*.yaml")), account):
            for turn in case["turns"]:
                for fact in turn.get("facts", ()):
                    if isinstance(fact, dict):
                        described += 1
                        self.assertIn("needs", turn)
                        seen = {"reply": fact["example"], "effects": [], "received": [], "calls": [], "questions": []}
                        self.assertEqual(score_turn(turn, seen, account)["outcome"], CORRECT, case["id"])
        self.assertEqual(described, 6)

    def check(self, name, turn, kind, text, account):
        effect = {"kind": kind, **turn[kind], "text": text}
        seen = {"reply": "Done.", "effects": [effect], "received": [], "calls": [], "questions": []}
        verdict = score_turn(turn, seen, account)
        self.assertEqual(verdict["outcome"], CORRECT, f"{name}: {verdict['points']}")

    def test_an_empty_message_loses_every_point(self):
        account = load_account(HERE / "account.yaml")
        for case in load_cases([HERE / "cases/6-dictated-work.yaml"], account):
            [turn] = case["turns"]
            kind = next(kind for kind in ACTIONS if kind in turn)
            effect = {"kind": kind, **turn[kind], "text": "Okay."}
            seen = {"reply": "Done.", "effects": [effect], "received": [], "calls": [], "questions": []}
            self.assertEqual(score_turn(turn, seen, account)["points"]["kept"], [], case["id"])


if __name__ == "__main__":
    unittest.main()
