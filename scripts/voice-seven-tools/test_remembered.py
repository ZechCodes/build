"""What Dory reads before the first conversation: `python -m unittest test_remembered`."""
import os, stat, tempfile, unittest
from pathlib import Path

import remembered
from dory_words import described
from remembered import Remembered
from stand_ins import MAP, Conversation


class RememberedTest(unittest.TestCase):
    def setUp(self):
        made = tempfile.TemporaryDirectory()
        self.addCleanup(made.cleanup)
        self.state, self.notes = Path(made.name), []
        self.file = self.state / "devices.txt"

    def it(self, state=...): return Remembered(self.state if state is ... else state, lambda event, **facts: self.notes.append((event, facts)))

    def test_it_is_there_after_a_restart_and_only_for_the_owner(self):
        self.it().keep("The user has 1 device: Büro.")
        self.assertEqual(self.it().text, "The user has 1 device: Büro.")
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)
        self.assertEqual(os.listdir(self.state), ["devices.txt"])

    def test_it_is_written_only_when_it_changed(self):
        it = self.it()
        it.keep("one")
        self.file.unlink()
        it.keep("one")
        self.assertFalse(self.file.exists())
        it.keep("two")
        self.assertEqual(self.it().text, "two")

    def test_without_a_file_or_a_folder_there_is_nothing(self):
        self.assertEqual((self.it().text, self.it(None).text), ("", ""))
        it = self.it(None)
        it.keep("one")
        self.assertEqual((it.text, self.notes), ("one", []))

    def test_a_file_that_is_no_use_is_left_alone(self):
        for spoil in (lambda: self.file.write_bytes(b"\xff\xfe"), lambda: self.file.write_text("a" * (remembered.LONGEST + 1)), lambda: self.file.mkdir(),
                      lambda: self.file.symlink_to("/etc/hostname"), lambda: os.mkfifo(self.file)):
            spoil()
            self.assertEqual(self.it().text, "")
            self.file.rmdir() if self.file.is_dir() and not self.file.is_symlink() else self.file.unlink()

    def test_a_disk_that_fails_is_only_noted(self):
        self.file.mkdir()
        self.it().keep("The user has 1 device: Attic.")
        self.assertEqual([event for event, _ in self.notes], ["devices_not_kept"])
        self.assertNotIn("Attic", str(self.notes))

    def test_so_long_a_text_is_not_kept(self):
        self.it().keep("a" * (remembered.LONGEST + 1))
        self.assertFalse(self.file.exists())


class InAConversation(Conversation):
    async def test_the_devices_of_this_conversation_are_for_the_next_start(self):
        await self.until(lambda: self.helpers.kept)
        self.assertEqual(self.helpers.kept, [described(MAP["devices"])])


if __name__ == "__main__": unittest.main()
