"""voice-kit deletes what it made, and nothing that only a link leads to."""
import os, re, shutil, unittest
from unittest import mock

from installer_stand_ins import KIT
from test_careful import WAITS, Careful
from installer import running
from installer.packages import Packages
from installer.place import Place
from installer.trouble import Trouble

COMMANDS = (("update",), ("back",), ("remove",), ("remove", "--even-if-talking"), ("doctor",))


class BehindALink(Careful):
    def setUp(self):
        super().setUp()
        self.lab()
        for id in ("lab", "desk"): self.works("install", id)
        self.kit("2.0")
        self.works("update", "desk")
        self.elsewhere, self.other = self.base / "elsewhere", self.folder.with_name("lab")
        (self.elsewhere / "work").mkdir(parents=True)
        (self.elsewhere / "work/notes.txt").write_text("mine")

    def all(self): return self.files(self.config, self.bridge, self.base / "data", self.elsewhere)

    def refused(self, folder, to):
        """No command goes near what the link leads to, or changes anything else."""
        aside = self.base / "aside"
        if made := folder.exists(): folder.rename(aside)
        folder.symlink_to(to)
        before = self.all()
        for command in COMMANDS:
            with self.subTest(command, folder=folder, to=to):
                self.fails("is a link", command[0], "desk", *command[1:])
                self.assertEqual(self.all(), before)
        folder.unlink()
        if made: aside.rename(folder)

    def test_in_the_place_of_a_folder_of_the_service(self):
        for name in ("versions", "parts", "python", "cache", "state"):
            for to in (self.elsewhere, self.other / name): self.refused(self.folder / name, to)

    def test_in_the_place_of_one_version_or_package(self):
        for name in ("versions", "parts", "python"):
            for one in list((self.folder / name).iterdir()): self.refused(one, self.elsewhere)
            self.refused(self.folder / name / "7", self.elsewhere)

    def test_one_that_comes_while_the_new_version_starts(self):
        """The command has looked for links by then, so whatever deletes has to look again."""
        for name in ("python", "parts", "versions"):
            def come(place, name=name):
                WAITS(place)
                (self.folder / name).rename(self.base / "aside")
                (self.folder / name).symlink_to(self.other / name)
            with self.subTest(name):
                (self.other / name / "9").mkdir()   # What nothing here uses would go.
                before = self.files(self.other)
                with mock.patch.object(running, "wait_until_ready", come): self.fails("", "update", "desk")
                self.assertEqual(self.files(self.other), before)
                self.assertTrue((self.other / name / "9").exists())
                (self.folder / name).unlink()
                (self.base / "aside").rename(self.folder / name)
                self.works("update", "desk")
        self.works("doctor", "lab")

    def test_what_deletes_looks_at_every_folder_on_the_way(self):
        place = Place("desk")
        (self.folder / "cache").mkdir()
        (self.folder / "cache/link").symlink_to(self.elsewhere)
        with self.assertRaisesRegex(Trouble, "is a link"): place.delete(self.folder / "cache/link/work")
        for one in (self.elsewhere, self.other, self.folder, self.folder / "../lab", self.folder / "cache/../../lab"):
            with self.assertRaisesRegex(Trouble, "isn't voice-kit's"): place.delete(one)
        place.delete(self.folder / "cache")   # With a link in it.
        self.assertEqual(((self.elsewhere / "work/notes.txt").read_text(), self.other.exists(), (self.folder / "cache").exists()), ("mine", True, False))

    def test_nothing_else_deletes_folders(self):
        for file in (KIT / "installer").glob("*.py"):
            found = re.findall(r"rmtree|rmdir|removedirs|--clear", file.read_text())
            self.assertEqual(found, ["rmtree", "rmdir"] if file.name == "deleting.py" else [], file.name)


class AFolderReachedThroughALink(Careful):
    """The user's disk for large things, for one. It is the same folder by either name."""
    def goes_well(self, *folder):
        self.works("install", "desk", *folder)
        for command in ("update", "doctor", "update", "back", "doctor"):
            self.works(command, "desk", *folder)
            self.assertTrue((self.disk / "desk/current/front/bin/python").exists())
        self.works("remove", "desk", *folder)
        self.assertEqual((list(self.disk.iterdir()), self.link.is_symlink()), ([], True))

    def setUp(self):
        super().setUp()
        self.disk, self.link = self.base / "disk", self.folder.parent
        self.disk.mkdir()
        self.link.parent.mkdir(exist_ok=True)
        self.link.symlink_to(self.disk)

    def test_the_usual_folder(self): self.goes_well()
    def test_another_folder(self): self.goes_well("--folder", str(self.link))

    def test_a_package_that_was_cut_off_is_made_again(self):
        self.works("install", "desk")
        part = (self.disk / "desk/current/front").resolve()
        (part / "voice-kit-done").unlink()
        (part / "half").touch()
        self.works("update", "desk")
        self.assertEqual(((part / "half").exists(), (part / "voice-kit-done").exists()), (False, True))

    def test_the_packages_are_compared_by_their_real_paths(self):
        """However their folder is named, those in use stay."""
        self.works("install", "desk")
        place, before = Place("desk"), self.files(self.disk)
        place.folder = self.link / "desk"
        Packages(place).drop_unused([place.version("current")])
        self.assertEqual(self.files(self.disk), before)

    def test_the_users_own_link_stays_when_it_has_to_be_kept(self):
        self.works("install", "desk")
        shutil.copy(self.settings, self.disk / "mine")
        self.works("remove", "desk")
        self.assertEqual([one.name for one in self.disk.iterdir()], ["mine"])

    def test_the_link_and_what_it_leads_to_stay_when_it_isnt_named_again(self):
        disk, link = self.base / "another disk", self.base / "another"
        disk.mkdir()
        link.symlink_to(disk)
        self.works("install", "desk", "--folder", os.path.relpath(link))
        self.works("remove", "desk")
        self.assertEqual((link.is_symlink(), disk.is_dir(), list(disk.iterdir())), (True, True, []))


class TheFolderAroundTheService(Careful):
    def test_the_usual_one_goes_when_it_is_empty(self):
        self.works("install", "desk")
        self.works("remove", "desk")
        self.assertFalse(self.folder.parent.exists())

    def test_one_that_the_user_named_stays_even_if_the_link_to_it_leads_elsewhere_by_then(self):
        first, second, link = (self.base / name for name in ("first", "second", "link"))
        for one in (first, second / "services"): one.mkdir(parents=True)
        link.symlink_to(first)
        self.works("install", "desk", "--folder", str(link / "services"))
        link.unlink()
        link.symlink_to(second)
        self.works("remove", "desk")
        self.assertEqual((list((first / "services").iterdir()), (second / "services").is_dir()), ([], True))


class TheTemporaryFolderOfThePackages(Careful):
    def setUp(self):
        super().setUp()
        self.works("install", "desk")
        next((self.folder / "parts").glob("front-*/voice-kit-done")).unlink()   # So there is something to install.
        self.elsewhere = self.base / "elsewhere"
        self.elsewhere.mkdir()
        (self.elsewhere / "notes.txt").write_text("mine")

    def test_is_new_each_time(self):
        """One that was left behind may be a link."""
        (self.folder / "cache").mkdir()
        (self.folder / "cache/temporary").symlink_to(self.elsewhere)
        self.works("update", "desk")
        self.assertEqual([one.name for one in self.elsewhere.iterdir()], ["notes.txt"])

    def test_isnt_made_behind_a_link(self):
        (self.folder / "cache").symlink_to(self.elsewhere)
        with self.assertRaisesRegex(Trouble, "is a link"): Packages(Place("desk")).make()
        self.assertEqual([one.name for one in self.elsewhere.iterdir()], ["notes.txt"])


if __name__ == "__main__": unittest.main()
