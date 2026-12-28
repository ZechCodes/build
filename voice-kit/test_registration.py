"""Build is led to each service once, by a file that it takes and that the user may have edited."""
import json, os, unittest
from unittest import mock

from test_careful import WAITS, Careful, free_port, full
from installer import registration, running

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

    def test_a_full_disk_doesnt_keep_the_old_version_from_coming_back(self):
        self.entry.chmod(0o644)
        self.use_port(free_port())
        with mock.patch.object(registration, "write", full): said = self.fails("No space left", "update", "desk")
        self.assertNotIn("couldn't be brought back", said)
        self.assertEqual((self.entry.read_text(), self.running_version()), (self.made, "1.0"))


if __name__ == "__main__": unittest.main()
