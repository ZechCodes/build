"""Which accounts and cases there are, and how a smaller set builds on the everyday account."""

from pathlib import Path
import tempfile
import unittest

from cases import load_account, load_cases, measurement_files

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
        self.assertEqual(MEASUREMENTS, ["command-names", "long-lists"])
        for name in MEASUREMENTS:
            account, cases = measurement_files(name)
            self.assertTrue(load_cases([cases], load_account(account)))

    def test_the_everyday_cases_fit_the_everyday_account(self):
        groups = {case["group"] for case in load_cases(sorted((HERE / "cases").glob("*.yaml")), load_account(HERE / "account.yaml"))}
        self.assertEqual(len(groups), 7)


if __name__ == "__main__":
    unittest.main()
