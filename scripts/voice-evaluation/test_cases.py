"""Which accounts and cases there are, and how a smaller set builds on the everyday account."""

from pathlib import Path
import tempfile
import traceback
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


class MistakeTest(unittest.TestCase):
    """What is wrong with a case is said, unless it is held back: the terminal may be shared."""

    GOOD = "group: One\ncases:\n  - {id: quiet-one, turns: [{say: Hello., nothing: true}]}\n"

    def mistake(self, text, held_back):
        with tempfile.TemporaryDirectory() as folder:
            shared, other = Path(folder, "shared.yaml"), Path(folder, "other.yaml")
            shared.write_text(self.GOOD)
            other.write_text(text)
            paths, private = ([shared], [other]) if held_back else ([shared, other], [])
            with self.assertRaises(Exception) as raised:
                load_cases(paths, load_account(HERE / "account.yaml"), private)
            return "".join(traceback.format_exception(raised.exception))

    def test_a_held_back_case_is_never_named(self):
        fine = self.GOOD.replace("quiet-one", "fine")
        for mistake in ("  - {id: secret, turns: [{say: secret, open: {project: secret}}]}", "  - {id: secret, turns: [{say: secret}]}",
                        "  - {id: secret, secret: 1, turns: []}", "  - {id: secret, turns: [secret}", "  - {id: secret}"):
            with self.subTest(mistake):
                shown = self.mistake(fine + mistake, held_back=True)
                self.assertNotIn("secret", shown)
                self.assertIn("held-back", shown)

    def test_a_shared_case_is_named(self):
        fine = self.GOOD.replace("quiet-one", "fine")
        self.assertIn("wrong-one", self.mistake(fine + "  - {id: wrong-one, turns: [{say: Hello.}]}", held_back=False))

    def test_it_says_how_many_held_back_cases_were_fine(self):
        self.assertIn("after 1 good case", self.mistake(self.GOOD.replace("quiet-one", "fine") + "  - {id: secret, turns: [{say: secret}]}", held_back=True))

    def test_a_held_back_name_used_twice_is_not_shown(self):
        self.assertIn("quiet-one", self.mistake(self.GOOD, held_back=False))
        shown = self.mistake(self.GOOD, held_back=True)
        self.assertNotIn("quiet-one", shown)
        self.assertIn("used twice", shown)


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
