"""Build is led to each service once, by a file that it takes and that the user may have edited."""
import json, os, signal, unittest
from unittest import mock

from test_careful import WAITS, Careful, free_port, full
from installer import registration, running
from installer.place import Place

SAME = "has the same address"


class OneAddressEach(Careful):
    def setUp(self):
        super().setUp()
        self.port = free_port()

    def publish(self, path, **about):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_text(json.dumps({"adapter": "edgeinstant", **about}))
        path.chmod(0o600)

    def older(self, **about): self.publish(self.bridge / "voice.json", **{"enabled": True, "model": "Other", "port": self.port, **about})

    def stopped_lab(self):
        """Another service that has the port, but doesn't use it now."""
        self.lab()
        self.works("install", "lab")
        running.systemctl("stop", "build-voice-lab.service")

    def refused(self, command):
        before, was = self.files(), self.service.at
        self.fails(SAME, command, "desk")
        self.assertEqual((self.files(), self.service.at, self.service.asked.count("/rest")), (before, was, 0))

    def test_an_update_never_takes_the_port_of_a_service_that_is_stopped(self):
        self.works("install", "desk")
        self.use_port(self.port)
        self.stopped_lab()
        self.refused("update")

    def test_nor_does_going_back(self):
        self.use_port(self.port)
        self.works("install", "desk")
        self.set(self.plain)
        self.works("update", "desk")
        self.service.asked.clear()
        self.use_port(self.port)
        self.stopped_lab()
        self.refused("back")

    def test_what_an_older_bridge_reads_counts_too(self):
        self.older()
        self.use_port(self.port)
        self.assertIn("--  Build", self.fails(SAME, "doctor", "desk"))
        self.refused("install")
        self.set(self.plain)
        self.works("install", "desk")
        self.service.asked.clear()
        self.use_port(self.port)
        self.refused("update")

    def test_unless_it_is_turned_off_or_leads_to_this_service(self):
        self.older(enabled=False)
        self.use_port(self.port)
        self.works("install", "desk")
        self.set(self.plain)
        self.works("update", "desk")
        (self.bridge / "voice.json").unlink()
        self.publish(self.bridge / "voice.json", enabled=True, model="Desk voice", socket=str(self.runtime / "build-voice-desk/service.sock"))   # As in SETUP.md.
        for command in ("doctor", "update", "doctor", "remove", "install"): self.works(command, "desk")

    def test_the_services_of_the_other_bridge_count_too(self):
        self.publish(self.base / "dev/voice.d/desk.json", version=1, name="Other", port=self.port)
        self.use_port(self.port)
        self.refused("install")

    def test_one_that_comes_while_the_new_version_starts(self):
        def come(place):
            WAITS(place)
            self.publish(self.entry.with_name("other.json"), version=1, name="Other", port=self.port)
        self.use_port(self.port)
        with mock.patch.object(running, "wait_until_ready", come): self.fails(SAME, "install", "desk")
        self.assertFalse(self.folder.exists() or self.entry.exists())
        self.entry.with_name("other.json").unlink()
        self.set(self.plain)
        self.works("install", "desk")
        was = self.in_use()
        self.use_port(self.port)
        with mock.patch.object(running, "wait_until_ready", come): self.fails(SAME, "update", "desk")
        self.assertEqual(self.in_use(), was)

    def test_doctor_sees_two_services_at_one_address(self):
        self.use_port(self.port)
        self.works("install", "desk")
        self.publish(self.entry.with_name("other.json"), version=1, name="Other", port=self.port)
        self.assertIn("other.json", self.fails(SAME, "doctor", "desk"))


class WhatElseIsThere(Careful):
    """Other programs put files there too, and not all of them are whole."""
    def setUp(self):
        super().setUp()
        self.port = free_port()
        self.use_port(self.port)
        self.entry.parent.mkdir(mode=0o700)
        self.addCleanup(signal.signal, signal.SIGALRM, signal.signal(signal.SIGALRM, self.waits))
        signal.alarm(20)
        self.addCleanup(signal.alarm, 0)

    def waits(self, *_): raise AssertionError("it waits for a file that never ends")

    def put(self, name, text=None):
        self.entry.with_name(name).write_text(json.dumps({"version": 1, "name": "Other", "port": self.port}) if text is None else text)
        self.entry.with_name(name).chmod(0o600)

    def test_only_what_build_reads_is_a_service(self):
        for name in (".backup", "other.json.old", "other.json~", ".other.json.voice-kit-0123456789abcdef", "other"): self.put(name)
        for command in ("install", "doctor", "update", "back", "remove"): self.works(command, "desk")

    def broken(self):
        """Before and after the others, in whatever order they are read. Build takes none of them, so an address in them doesn't count either."""
        pipe, same = self.base / "pipe", json.dumps({"port": self.port})
        (self.base / "same.json").write_text(same)
        os.mkfifo(pipe, 0o600)
        for n in "az":
            for name, text in (("nul", '{"socket": "a\\u0000b"}'), ("half", '{"socket": "\\ud800"}'), ("deep", "[" * 30000), ("long", '{"port": ' + "9" * 5000 + "}"), ("empty", ""), ("cut", "{"),
                               ("list", "[]"), ("huge", same + " " * 70000), ("odd", '{"socket": ["a"], "port": {}}')): self.put(f"{n}-{name}.json", text)
            self.entry.with_name(f"{n}-bytes.json").write_bytes(b"\xff\xfe{")
            os.mkfifo(self.entry.with_name(f"{n}-pipe.json"), 0o600)
            self.entry.with_name(f"{n}-link.json").symlink_to(pipe)
            self.entry.with_name(f"{n}-same.json").symlink_to(self.base / "same.json")
            self.entry.with_name(f"{n}-folder.json").mkdir()

    def test_a_broken_one_doesnt_matter(self):
        self.broken()
        for command in ("install", "doctor", "update", "back"): self.works(command, "desk")
        self.put("m.json")
        self.assertIn("m.json", self.fails(SAME, "doctor", "desk"))
        self.fails(SAME, "update", "desk")
        self.entry.with_name("m.json").unlink()
        self.set(self.plain)
        self.works("update", "desk")
        self.put("m.json", json.dumps({"socket": str(self.runtime / "build-voice-desk/service.sock")}))
        self.fails(SAME, "doctor", "desk")

    def test_a_link_or_pipe_in_the_place_of_ours(self):
        self.works("install", "desk")
        pipe = self.base / "pipe"
        os.mkfifo(pipe, 0o600)
        for make in (lambda: self.entry.symlink_to(pipe), lambda: os.mkfifo(self.entry, 0o600)):
            self.entry.unlink()
            make()
            self.fails("doesn't know this service", "doctor", "desk")
            self.assertIn("stays as it is", self.works("update", "desk"))
        self.assertIn("is still there too", self.works("remove", "desk"))
        self.assertTrue(self.entry.is_fifo())


class TheFile(Careful):
    def setUp(self):
        super().setUp()
        self.works("install", "desk")
        self.made = self.entry.read_text()

    def name(self): return json.loads(self.entry.read_text())["name"]
    def rename(self, name): self.entry.write_text(json.dumps({**json.loads(self.made), "name": name}))
    def mode(self): return self.entry.stat().st_mode & 0o777

    def put_right(self, why):
        """Doctor sees it, and an update puts it right."""
        self.fails(why, "doctor", "desk")
        self.works("update", "desk")
        self.works("doctor", "desk")
        self.assertEqual(self.entry.read_text(), self.made)

    def test_a_name_that_build_doesnt_take(self):
        for name in ("", " ", " Desk", "x" * 65, "Dësk", None, 1):
            with self.subTest(name):
                self.rename(name)
                self.put_right("the name in it")

    def test_more_than_build_reads(self):
        self.entry.write_text(self.made + " " * 4097)
        self.put_right("4096 bytes")

    def test_a_file_that_others_can_read(self):
        self.entry.chmod(0o644)
        self.put_right("chmod 600")
        self.assertEqual(self.mode(), 0o600)

    def test_a_file_with_a_second_name(self):
        os.link(self.entry, self.base / "second")
        (self.base / "second").chmod(0o644)
        self.put_right("second name")
        self.assertEqual((self.mode(), (self.base / "second").stat().st_mode & 0o777), (0o600, 0o644))

    def test_a_file_that_only_looks_like_ours(self):
        for text in (self.made.replace('"version": 1', '"version": true'), self.made.replace("{", '{"version": 1, ', 1), self.made.replace("}", ', "more": 1}')):
            with self.subTest(text):
                self.entry.write_text(text)
                self.fails("doesn't know this service", "doctor", "desk")
                self.assertIn("stays as it is", self.works("update", "desk"))
                self.assertEqual(self.entry.read_text(), text)

    def test_a_name_that_the_user_chose_stays(self):
        self.rename("Renamed")
        self.kit("2.0")
        self.set(f'{self.plain}[service]\nport = {free_port()}\nname = "Updated"\n')
        for command in ("update", "back", "back", "doctor"):
            self.works(command, "desk")
            self.assertEqual(self.name(), "Renamed")

    def test_a_new_name_in_the_settings_counts(self):
        self.set(f'{self.plain}[service]\nname = "Updated"\n')
        for command, name in (("update", "Updated"), ("back", "Desk voice")):
            self.works(command, "desk")
            self.assertEqual(self.name(), name)

    def named(self, name): self.set(f'{self.plain}[service]\nname = "{name}"\n')

    def test_the_users_name_may_be_one_that_an_older_version_had(self):
        self.named("Desk 2")
        self.works("update", "desk")
        self.rename("Desk voice")
        for command in ("update", "back", "update", "doctor"):
            self.works(command, "desk")
            self.assertEqual(self.name(), "Desk voice")
        self.named("Desk 3")
        self.works("update", "desk")
        self.assertEqual(self.name(), "Desk voice")

    def test_a_name_comes_back_with_its_version(self):
        for name in ("Desk voice", "Renamed", "Desk 2"):   # The last is also the name in the settings that don't work.
            with self.subTest(name):
                self.rename(name)
                self.named("Desk 2")
                works, fails = Place.remember, [full]
                def once(*about, **more): return (fails.pop() if fails else works)(*about, **more)
                with mock.patch.object(Place, "remember", once): self.fails("No space left", "update", "desk")
                self.assertEqual(self.name(), name)

    def while_it_starts(self, *names):
        """The user names it each time that a version starts."""
        names = list(names)
        def start(place):
            WAITS(place)
            if names: self.rename(names.pop(0))
        return mock.patch.object(running, "wait_until_ready", start)

    def test_a_name_that_the_user_gives_it_during_an_update_stays(self):
        self.named("Desk 2")
        self.works("update", "desk")
        for command, name in (("update", "Renamed"), ("back", "Again"), ("update", "Desk 2"), ("update", "Desk voice")):   # The last two came with a version.
            with self.subTest(name):
                with self.while_it_starts(name): self.works(command, "desk")
                self.assertEqual(self.name(), name)
                self.works("doctor", "desk")

    def test_also_during_one_that_fails(self):
        self.named("Desk 2")
        for names in (("Renamed",), ("Again", "Desk voice")):
            with self.subTest(names):
                works, fails = Place.remember, [full]
                def once(*about, **more): return (fails.pop() if fails else works)(*about, **more)
                with self.while_it_starts(*names), mock.patch.object(Place, "remember", once): self.fails("No space left", "update", "desk")
                self.assertEqual(self.name(), names[-1])

    def test_the_name_of_a_version_that_fails_isnt_the_users(self):
        self.named("Desk 2")
        write, fails = registration.write, [full]
        def once(*about):
            write(*about)
            if fails: fails.pop()()
        with mock.patch.object(registration, "write", once): self.fails("No space left", "update", "desk")
        self.assertEqual(self.name(), "Desk voice")

    def test_but_none_that_build_doesnt_take(self):
        self.rename("Renamed")
        with self.while_it_starts("No / name"): self.works("update", "desk")
        self.assertEqual(self.name(), "Renamed")

    def test_a_name_from_an_update_that_was_cut_off_isnt_the_users(self):
        for command in ("update", "back"):
            with self.subTest(command):
                self.named("Desk 2")
                self.works("update", "desk")
                if command == "update": self.named("Desk 3")
                self.cut_off(command, "installer.commands.Place.remember")
                self.assertIn(self.name(), ("Desk 3", "Desk voice"))
                self.named("Desk 4")
                self.works("update", "desk")
                self.assertEqual(self.name(), "Desk 4")
                self.works("remove", "desk")
                self.set(self.plain)
                self.works("install", "desk")

    def test_a_full_disk_doesnt_keep_the_old_version_from_coming_back(self):
        self.entry.chmod(0o644)
        self.use_port(free_port())
        with mock.patch.object(registration, "write", full): said = self.fails("No space left", "update", "desk")
        self.assertNotIn("couldn't be brought back", said)
        self.assertEqual((self.entry.read_text(), self.running_version()), (self.made, "1.0"))


if __name__ == "__main__": unittest.main()
