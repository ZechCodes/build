"""What the documents promise: the headings that the messages name, every file with where it came from, and nothing personal."""
import json, re, unittest

from installer_stand_ins import KIT
from installer import packages, trouble, versions

HEADINGS = {value for name, value in vars(trouble).items() if name.isupper()}
PERSONAL = re.compile(r"/home/(?!you/)\w|192\.168\.|\b10\.\d+\.\d+\.\d+")


def files(): return sorted(file for file in KIT.rglob("*") if file.is_file() and "__pycache__" not in file.parts)


class TheDocuments(unittest.TestCase):
    def test_each_message_leads_to_a_part_of_the_setup_notes(self):
        there = set(re.findall(r"^## (.+)$", (KIT / "SETUP.md").read_text(), re.M))
        self.assertLessEqual(HEADINGS, there)

    def test_every_file_has_its_origin(self):
        listed = re.findall(r"^\| `([^`]+)` \| .+ \|$", (KIT / "FILES.md").read_text(), re.M)
        self.assertEqual(sorted(listed), sorted(str(file.relative_to(KIT)) for file in files()))

    def test_no_paths_or_addresses_of_anybodys_computer(self):
        for file in files():
            with self.subTest(file.name): self.assertIsNone(PERSONAL.search(file.read_text()))

    def test_the_checksums_in_the_notes_are_those_that_doctor_knows(self):
        from installer.checks import TRIED
        notes = (KIT / "SETUP.md").read_text()
        for name, checksum in TRIED.items(): self.assertRegex(notes, rf"{checksum}  \S*{re.escape(name)}")


class ThePackages(unittest.TestCase):
    def test_each_has_one_version_and_its_checksum(self):
        for name in (*packages.FROM, "build"):
            lines = [line for line in (KIT / f"locks/{name}.txt").read_text().splitlines() if line and not line.startswith("#")]
            self.assertTrue(lines)
            for line in lines: self.assertRegex(line, r"^[\w.-]+==[\w.+]+ --hash=sha256:[0-9a-f]{64}$")

    def test_none_is_for_a_graphics_card(self):
        for name in packages.FROM: self.assertNotRegex((KIT / f"locks/{name}.txt").read_text(), r"(?m)^(nvidia|cuda|cupy)")

    def test_the_sizes_are_known(self):
        self.assertEqual(json.loads((KIT / "locks/sizes.json").read_text()).keys(), {"python", *packages.PARTS})

    def test_tests_arent_installed(self):
        names = [str(file) for file in versions.program()]
        self.assertIn("serve.py", names)
        self.assertIn("profiles/standard.json", names)
        self.assertFalse([name for name in names if "test_" in name or "stand_in" in name])


if __name__ == "__main__": unittest.main()
