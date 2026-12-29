"""What goes wrong half-way, and what isn't ours: no working version is lost, and nobody else's files or services are touched."""
import errno, json, os, shutil, socket, unittest
from unittest import mock

from installer_stand_ins import Installed, OneComputer
from installer import place, registration, running, versions

WAITS = running.wait_until_ready


def full(*_, **__): raise OSError(errno.ENOSPC, "No space left on device")


def free_port():
    with socket.socket() as one:
        one.bind(("127.0.0.1", 0))
        return one.getsockname()[1]


class Careful(OneComputer):
    def setUp(self):
        super().setUp()
        self.plain = self.settings.read_text()

    def use_port(self, port): self.set(f"{self.plain}[service]\nport = {port}\n")

    def lab(self):
        """A second service of the same user."""
        shutil.copy(self.settings, self.settings.with_name("lab.toml"))
        lab = Installed(self.runtime / "build-voice-lab/service.sock", self.unit.with_name("build-voice-lab.service"))
        self.addCleanup(lab.close)
        return lab

    def systemd_was_asked(self, *words): return " ".join(("--user --quiet", *words)) in (self.base / "systemctl.log").read_text().splitlines()

    def in_use(self):
        """What the folder says, what systemd runs, and where Build is led to."""
        return self.running_version(), versions.about(self.service.version())["kit"], {key: value for key, value in json.loads(self.entry.read_text()).items() if key in ("port", "socket")}

    # The power goes, so nothing is tidied up.
    def cut_off(self, command, at):
        """Leaves everything as it is when `at` is reached."""
        class Dark(BaseException): pass
        def dark(*_, **__): raise Dark
        with mock.patch(at, dark), mock.patch("installer.commands.after_failure"), mock.patch("installer.commands.running.rest"):
            with self.assertRaises(Dark), mock.patch("installer.commands.switch", dark if command == "install" else self.once()): self.run_kit(command, "desk")

    def once(self):
        """Nothing is brought back either."""
        from installer.commands import switch
        done = []
        def only(*about):
            if done: raise done[0]
            try: switch(*about)
            except BaseException as e:
                done.append(e)
                raise
        return only


class InstalledScreen(Careful):
    def test_install_copies_the_screen_history_helper(self):
        self.works("install", "desk")
        service = self.service.version() / "service"
        self.assertEqual((service / "what_changed.py").read_bytes(), (versions.SOURCE / "service/what_changed.py").read_bytes())

    def test_install_copies_the_dictation_helper(self):
        self.works("install", "desk")
        service = self.service.version() / "service"
        self.assertEqual((service / "as_written.py").read_bytes(), (versions.SOURCE / "service/as_written.py").read_bytes())


class AFullDisk(Careful):
    """A failure at any step of an update, which goes on while the old version is brought back."""

    def setUp(self):
        super().setUp()
        self.works("install", "desk")
        self.before, self.was = self.files(), self.in_use()
        self.kit("2.0")

    def test_when_build_cant_be_told(self):
        self.use_port(free_port())
        with mock.patch.object(registration, "write", full): self.fails("No space left", "update", "desk")
        self.assertEqual((self.in_use(), self.service.at), (self.was, versions.where(self.folder / "current")))

    def test_when_the_unit_cant_be_written(self):
        with mock.patch.object(running, "write", full): self.fails("No space left", "update", "desk")
        self.assertEqual((self.in_use(), self.files()), (self.was, self.before))

    def test_when_neither_link_can_be_changed_nothing_is_deleted(self):
        point = place.Place.point
        def broken(self, which, version): full() if which == "previous" else point(self, which, version)
        with mock.patch.object(place.Place, "point", broken): said = self.fails("couldn't be brought back", "update", "desk")
        self.assertIn("Nothing was deleted", said)
        self.assertEqual(self.in_use(), self.was)
        self.assertTrue((self.folder / "versions/2/unit").exists())
        self.works("update", "desk")
        self.assertEqual((self.in_use()[:2], len(os.listdir(self.folder / "versions"))), (("2.0", "2.0"), 2))

    def test_when_the_old_one_doesnt_start_again_either_both_stay(self):
        with mock.patch.object(running, "wait_until_ready", full): self.fails("couldn't be brought back", "update", "desk")
        self.assertEqual(len(os.listdir(self.folder / "versions")), 2)
        self.works("update", "desk")
        self.assertEqual(self.in_use()[:2], ("2.0", "2.0"))

    def test_going_back_is_as_careful(self):
        self.works("update", "desk")
        before, was = self.files(), self.in_use()
        with mock.patch.object(running, "write", full): self.fails("No space left", "back", "desk")
        self.assertEqual((self.in_use(), self.files()), (was, before))

    def test_no_half_file_stays(self):
        sync = os.fsync
        def broken(file): full() if "voice-kit-" in os.readlink(f"/proc/self/fd/{file}") else sync(file)
        with mock.patch.object(os, "fsync", broken): self.fails("No space left", "update", "desk")
        self.assertEqual(self.files(), self.before)


class CutOff(Careful):
    """The power goes, so nothing is tidied up."""

    def test_an_install_starts_over(self):
        for at in ("running.use", "running.wait_until_ready", "registration.put", "Place.point"):
            with self.subTest(at):
                self.cut_off("install", f"installer.commands.{at}")
                self.assertIn("The last install was cut off", self.works("doctor", "desk"))
                self.assertIn("starts over", self.works("install", "desk"))
                self.assertEqual(self.in_use()[:2], ("1.0", "1.0"))
                self.works("doctor", "desk")
                self.works("remove", "desk")
                self.assertFalse(self.folder.exists())

    def test_an_install_that_cant_start_over_yet_changes_nothing(self):
        """What is wrong is found before the service is stopped, which takes its folder away."""
        def mine(name):
            folder.mkdir(mode=0o700, exist_ok=True)
            shutil.copy(self.settings, folder / name)
        def talk(): self.service.talking = True
        def lose(file): file.rename(file.with_name("lost"))
        wrong = {"desk.toml isn't voice-kit's": lambda: mine("desk.toml"), "notes.txt isn't voice-kit's": lambda: mine("notes.txt"), "list.txt isn't voice-kit's": lambda: shutil.copy(self.settings, self.folder / "list.txt"),
                 "there is no file": lambda: lose(self.settings),
                 "is missing": lambda: lose(self.base / "models/ears.nemo"), "Pocket's model is missing": lambda: lose(self.base / "models/english/model.safetensors"),
                 "has no model": lambda: self.chat.answers.update({"/v1/models": (200, {"data": []})}), "Another program uses": self.take_a_port,
                 "Somebody is talking": talk, "has to be yours alone": lambda: self.entry.parent.chmod(0o755), "isn't as voice-kit made it": lambda: self.unit.write_text("# mine")}
        for why, goes_wrong in wrong.items():
            with self.subTest(why):
                self.doCleanups()
                self.setUp()
                folder = self.runtime / "build-voice-desk"
                self.cut_off("install", "installer.commands.Place.point")
                goes_wrong()
                before, was = self.files(self.config, self.bridge, self.base / "data", folder), self.service.at
                self.service.asked.clear()
                self.fails(why, "install", "desk", *(("--config", str(folder / "desk.toml")) if why.startswith("desk.toml") else ()))
                self.assertEqual((self.files(self.config, self.bridge, self.base / "data", folder), self.service.at, self.service.asked.count("/rest")), (before, was, 0))
                self.assertIsNotNone(was)

    def take_a_port(self):
        other = socket.socket()
        self.addCleanup(other.close)
        other.bind(("127.0.0.1", 0))
        other.listen()
        self.use_port(other.getsockname()[1])

    def test_an_install_starts_over_for_another_bridge(self):
        other = self.base / "dev"
        other.mkdir(mode=0o700)
        self.cut_off("install", "installer.commands.Place.point")
        self.assertTrue(self.entry.exists())
        self.works("install", "desk", "--channel", "dev")
        self.assertEqual((self.entry.exists(), (other / "voice.d/desk.json").exists()), (False, True))
        self.works("doctor", "desk")

    def test_an_update_is_done_again(self):
        self.works("install", "desk")
        for number, at in enumerate(("running.wait_until_ready", "registration.put", "Place.remember", "Place.point"), 2):
            with self.subTest(at):
                self.kit(f"{number}.0")
                self.cut_off("update", f"installer.commands.{at}")
                self.assertIn("The last update was cut off", self.fails("Something has to be put right", "doctor", "desk"))
                self.works("update", "desk")
                self.works("doctor", "desk")
                self.assertEqual(self.in_use()[:2], (f"{number}.0", f"{number}.0"))

    def test_it_can_be_removed_too(self):
        before = self.files()
        self.works("install", "desk")
        self.kit("2.0")
        self.cut_off("update", "installer.commands.running.wait_until_ready")
        self.works("remove", "desk")
        self.assertEqual(self.files(), before)


class OtherServices(Careful):
    def test_a_port_that_something_uses(self):
        with socket.socket() as other:
            other.bind(("127.0.0.1", 0))
            other.listen()
            self.use_port(other.getsockname()[1])
            before = self.files()
            self.assertIn("--  Address", self.fails("Another program uses port", "doctor", "desk"))
            self.fails("Another program uses port", "install", "desk")
            self.assertEqual(self.files(), before)

    def test_two_services_never_share_a_port(self):
        self.use_port(free_port())
        lab = self.lab()
        self.works("install", "desk")
        before = self.files()
        self.fails("has the same address", "install", "lab")
        self.entry.unlink()   # Now nothing but the port itself tells.
        self.fails("Another program uses port", "install", "lab")
        self.assertEqual((self.files() | {str(self.entry): before[str(self.entry)]}, lab.at, self.service.asked.count("/rest")), (before, None, 0))

    def test_an_update_to_a_port_that_something_uses(self):
        self.works("install", "desk")
        self.use_port(port := free_port())
        before = self.files()
        with socket.socket() as other:
            other.bind(("127.0.0.1", port))
            other.listen()
            self.fails("Another program uses port", "update", "desk")
        self.assertEqual(self.files(), before)
        self.assertIsNotNone(self.service.at)

    def test_an_address_that_build_already_has(self):
        self.use_port(port := free_port())
        self.entry.parent.mkdir(mode=0o700)
        self.entry.with_name("other.json").write_text(json.dumps({"version": 1, "name": "Other", "adapter": "edgeinstant", "port": port}))
        self.fails("has the same address", "install", "desk")

    def test_a_socket_that_something_uses(self):
        (self.runtime / "build-voice-desk").mkdir()
        (self.runtime / "build-voice-desk/service.sock").write_text("mine")
        self.fails("is used by something else", "install", "desk")
        self.assertEqual((self.runtime / "build-voice-desk/service.sock").read_text(), "mine")

    def test_a_unit_that_systemd_knows_without_a_file(self):
        (self.base / "known").mkdir()
        (self.base / "known/build-voice-desk.service").touch()
        self.assertIn("--  Name", self.fails("There is another build-voice-desk.service", "doctor", "desk"))
        self.fails("There is another build-voice-desk.service", "install", "desk")

    def test_what_answers_in_its_place_is_never_asked_to_rest(self):
        self.works("install", "desk")
        self.service.name, before = "other", self.files()
        for command in ("update", "back", "remove"): self.fails("doesn't answer", command, "desk")
        self.assertEqual((self.files(), self.service.asked.count("/rest")), (before, 0))
        self.fails("doesn't run", "doctor", "desk")

    def test_another_service_goes_on(self):
        lab = self.lab()
        self.works("install", "desk")
        self.works("install", "lab")
        (self.bridge / "voice.json").write_text("older")
        self.works("remove", "desk")
        self.works("doctor", "lab")
        self.assertEqual((lab.at is not None, (self.bridge / "voice.json").read_text()), (True, "older"))


class NobodyKnowsWhetherItIsBusy(Careful):
    def setUp(self):
        super().setUp()
        self.works("install", "desk")
        self.before = self.files()

    def stays(self, command="remove"):
        said = self.fails("somebody may be talking", command, "desk")
        self.assertEqual(self.files(), self.before)
        self.assertFalse(self.systemd_was_asked("stop build-voice-desk.service"))
        return said

    def test_when_it_doesnt_answer(self):
        for problem in (TimeoutError(), ConnectionRefusedError(), running.Refused(503)):
            with self.subTest(problem), mock.patch.object(running, "ask", side_effect=problem):
                for command in ("update", "remove"): self.assertIn("--even-if-talking", self.stays(command))

    def test_when_it_doesnt_say_that_it_rests(self):
        self.service.fails["/rest"] = 503
        self.stays()

    def test_when_it_is_removed_anyway(self):
        self.service.talking = True
        self.fails("Somebody is talking", "remove", "desk")
        self.works("remove", "desk", "--even-if-talking")
        self.assertEqual((self.service.at, self.folder.exists(), self.unit.exists(), self.entry.exists()), (None, False, False, False))

    def test_one_that_is_stopped_isnt_asked(self):
        running.systemctl("stop", "build-voice-desk.service")
        self.works("remove", "desk")
        self.assertFalse(self.folder.exists())


class TheUsersFiles(Careful):
    def replaced(self, path, text, *commands, why="isn't as voice-kit made it"):
        path.write_text(text)
        for command in commands: self.fails(why, *command)
        self.assertEqual(path.read_text(), text)

    def test_a_unit_that_was_replaced(self):
        self.works("install", "desk")
        foreign = f'# mine\nExecStart=true "VOICE_MODELS={self.folder}/versions/1"\n'
        self.replaced(self.unit, foreign, ("update", "desk"), ("back", "desk"), ("remove", "desk"), ("doctor", "desk"))
        self.assertTrue((self.folder / "versions/1").exists())
        self.unit.unlink()
        self.works("remove", "desk")

    def test_a_unit_that_was_changed(self):
        self.works("install", "desk")
        self.replaced(self.unit, self.unit.read_text() + "# My note\n", ("update", "desk"), ("remove", "desk"))

    def test_a_unit_that_is_replaced_during_an_update(self):
        self.works("install", "desk")
        def replace(_): self.unit.write_text("# mine")
        with mock.patch.object(running, "wait_until_ready", replace), mock.patch.object(registration, "write", full):
            self.use_port(free_port())
            self.fails("isn't as voice-kit made it", "update", "desk")
        self.assertEqual(self.unit.read_text(), "# mine")

    def test_a_service_in_build_that_is_replaced_during_an_update_or_install(self):
        def replace(place):
            WAITS(place)
            self.entry.parent.mkdir(mode=0o700, exist_ok=True)
            self.entry.write_text('{"mine": true}')
        with mock.patch.object(running, "wait_until_ready", replace): self.fails("isn't as voice-kit made it", "install", "desk")
        self.assertEqual((self.entry.read_text(), self.folder.exists()), ('{"mine": true}', False))
        self.entry.unlink()
        self.works("install", "desk")
        self.kit("2.0")
        with mock.patch.object(running, "wait_until_ready", replace): self.fails("isn't as voice-kit made it", "update", "desk")
        self.assertEqual((self.entry.read_text(), self.running_version()), ('{"mine": true}', "1.0"))

    def test_files_with_names_that_an_older_voice_kit_wrote_to(self):
        self.entry.parent.mkdir(mode=0o700)
        theirs = [self.entry.with_name(".desk.json.new"), self.unit.with_name(".build-voice-desk.service.new")]
        for one in theirs: one.write_text("mine")
        self.works("install", "desk")
        self.works("remove", "desk")
        self.assertEqual([one.read_text() for one in theirs], ["mine", "mine"])

    def test_files_in_the_installation(self):
        self.works("install", "desk")
        mine = self.folder / "own.toml"
        shutil.copy(self.settings, mine)
        mine.chmod(0o600)
        self.fails("is for voice-kit alone", "update", "desk", "--config", str(mine))
        self.assertIn(f"{self.folder} is still there too", self.works("remove", "desk"))
        self.assertEqual(os.listdir(self.folder), ["own.toml"])
        self.fails("didn't make it", "install", "desk")

    def test_nothing_of_the_users_is_named_from_where_voice_kit_cleans_up(self):
        inside = self.folder / "models"
        for what, text in (("speech", self.plain.replace(f"{self.base}/models/ears.nemo", f"{inside}/ears.nemo")),
                           ("the voice", self.plain.replace(f"{self.base}/models/english", str(inside))),
                           ("the prompt", f'{self.plain}[prompts]\nfile = "{inside}/mine.json"\n')):
            with self.subTest(what):
                self.set(text)
                self.fails("is for voice-kit alone", "install", "desk")
        self.set(self.plain.replace("/dory/server.sock", "/build-voice-desk/server.sock"))
        self.fails("is for this service alone", "install", "desk")


    def test_a_link_in_the_place_of_a_service(self):
        """Whatever it leads to is another service, or not a service."""
        self.works("install", "desk")
        lab = self.folder.with_name("lab")
        lab.symlink_to(self.folder)
        shutil.copy(self.settings, self.settings.with_name("lab.toml"))
        before = self.files()
        for command in (("install",), ("update",), ("back",), ("remove",), ("remove", "--even-if-talking"), ("doctor",)):
            with self.subTest(command):
                self.fails("is a link", command[0], "lab", *command[1:])
                self.assertEqual(self.files(), before)
        self.works("doctor", "desk")

    def test_files_with_names_that_begin_like_unfinished_ones(self):
        self.works("install", "desk")
        theirs = [path.with_name(f".{path.name}.voice-kit-{end}") for path in (self.entry, self.unit, self.folder / "voice-kit.json", self.folder / "current") for end in ("backup", "0123456789abcdef.old", "0123")]
        for one in theirs: one.write_text("mine")
        ours = self.entry.with_name(".desk.json.voice-kit-0123456789abcdef")
        ours.touch()
        self.assertIn("is still there too", self.works("remove", "desk"))
        self.assertEqual(([one.read_text() for one in theirs], ours.exists()), (["mine"] * len(theirs), False))

    def test_nothing_of_the_users_is_where_systemd_cleans_up(self):
        """It takes the folder with the socket away whenever the service stops, also if the service has a port."""
        own = self.runtime / "build-voice-desk"
        own.mkdir()
        shutil.copy(self.settings, own / "desk.toml")
        self.fails("is for this service alone", "install", "desk", "--config", str(own / "desk.toml"))
        (self.base / "link").symlink_to(own)
        self.fails("is for this service alone", "install", "desk", "--config", str(self.base / "link/desk.toml"))
        models = self.base / "models"
        for text in (self.plain.replace(f"{models}/ears.nemo", f"{own}/ears.nemo"), self.plain.replace(f"{models}/english", f"{own}/english"), f'{self.plain}[prompts]\nfile = "{own}/mine.json"\n'):
            self.set(text)
            self.fails("is for this service alone", "install", "desk")
        self.use_port(free_port())
        self.assertIn("--  Address", self.fails("is used by something else", "doctor", "desk"))
        self.fails("is used by something else", "install", "desk")
        self.assertEqual(os.listdir(own), ["desk.toml"])

    def test_a_file_that_the_user_put_there_later(self):
        mine = self.runtime / "build-voice-desk/mine.txt"
        for port in (None, free_port()):
            self.set(self.plain)
            if port: self.use_port(port)
            self.works("install", "desk")
            mine.write_text("mine")
            for command in ("update", "back", "remove"):
                if command == "back": self.assertNotEqual(self.run_kit("back", "desk")[0], 0)   # There may be nothing to go back to.
                else: self.fails("mine.txt", command, "desk")
                self.assertEqual(mine.read_text(), "mine")
            mine.unlink()
            self.works("remove", "desk")


class SomebodyCameMeanwhile(Careful):
    """The new version was ready, so somebody could begin to talk with it. Then the last steps fail."""

    def setUp(self):
        super().setUp()
        self.put = registration.put

    def cut_off(self): return [one for one in (self.base / "systemctl.log").read_text().splitlines() if one.split()[2] in ("restart", "stop")][self.commands:]

    def comes(self, then):
        """From the moment that the service is ready. What systemd was asked until then is as usual."""
        def put(*_):
            self.commands = 0
            self.commands = len(self.cut_off())
            then()
            full()
        return mock.patch.object(registration, "put", put)

    def goes_on(self, then, why):
        with self.comes(then): said = self.fails("No space left", "update", "desk")
        self.assertIn(why, said)
        self.assertIn("voice-kit update desk", said)
        self.assertEqual((self.cut_off(), self.service.kit, len(os.listdir(self.folder / "versions"))), ([], "2.0", 2))

    def test_it_goes_on_and_can_be_put_right_later(self):
        self.works("install", "desk")
        self.kit("2.0")
        def talk(): self.service.talking = True
        self.goes_on(talk, "Somebody is talking")
        self.fails("Somebody is talking", "update", "desk")
        self.service.talking = False
        self.works("update", "desk")
        self.works("doctor", "desk")
        self.assertEqual(self.in_use()[:2], ("2.0", "2.0"))

    def test_when_nobody_knows(self):
        self.works("install", "desk")
        self.kit("2.0")
        self.patch(mock.patch.object(running, "UNSURE", .2))
        def silent(): self.service.name = "?"
        self.goes_on(silent, "somebody may be talking")
        self.service.name = "desk"
        self.works("update", "desk")

    def test_one_that_answers_a_moment_later_isnt_unsure(self):
        """As a version that ends and starts over and over."""
        self.works("install", "desk")
        self.kit("2.0")
        ask, asked = running.ask, []
        def slow(*about, **more):
            if self.service.kit == "2.0": asked.append(about)
            if 0 < len(asked) < 4: raise ConnectionRefusedError
            return ask(*about, **more)
        with mock.patch.object(running, "ask", slow), self.comes(asked.clear), mock.patch.object(running, "PAUSE", .01): self.fails("No space left", "update", "desk")
        self.assertEqual((self.service.kit, len(os.listdir(self.folder / "versions"))), ("1.0", 1))

    def test_an_install(self):
        with mock.patch.object(place.Place, "point", full), mock.patch.object(running, "wait_until_ready", lambda _: setattr(self.service, "talking", True)):
            said = self.fails("No space left", "install", "desk")
        self.assertIn("voice-kit remove desk", said)
        self.assertEqual(self.service.kit, "1.0")
        self.service.talking = False
        self.works("remove", "desk")
        self.assertFalse(self.folder.exists() or self.unit.exists() or self.entry.exists())


class TheFolderOfAllServices(Careful):
    def setUp(self):
        super().setUp()
        self.voices = self.entry.parent
        self.voices.mkdir(mode=0o700)

    def fill(self, count, suffix=""):
        for number in range(count): (self.voices / f"other{number}{suffix}").write_text("{}")

    def test_there_is_room_for_it_and_for_a_moment_for_one_file_more(self):
        self.fill(127)
        self.assertIn("--  Build", self.fails("128 files at most", "doctor", "desk"))
        self.fails("128 files at most", "install", "desk")
        (self.voices / "other0").unlink()
        most = []
        def counted(path, text, *mode):
            with place.in_place_of(path) as new:
                new.write_text(text)
                new.chmod(0o600)
                most.append(len(list(self.voices.iterdir())))
        with mock.patch.object(registration, "write", counted):
            self.works("install", "desk")
            self.use_port(free_port())
            self.works("update", "desk")
        self.assertEqual(most, [127, 128])

    def test_no_more_services_than_build_takes(self):
        self.fill(32, ".json")
        self.fails("32 voice services at most", "install", "desk")
        (self.voices / "other0.json").unlink()
        self.works("install", "desk")

    def test_doctor_sees_when_there_are_too_many_later(self):
        self.works("install", "desk")
        self.fill(127)
        self.works("doctor", "desk")
        (self.voices / "one-more").touch()
        self.fails("128 files at most", "doctor", "desk")

    def test_a_folder_that_others_can_use(self):
        self.works("install", "desk")
        self.voices.chmod(0o777)
        before = self.files()
        for command in ("update", "back", "remove", "doctor"): self.fails("has to be yours alone", command, "desk")
        self.assertEqual(self.files(), before)

    def test_a_link_in_its_place(self):
        self.works("install", "desk")
        others = self.base / "others"
        shutil.copytree(self.voices, others)
        self.voices.rename(self.bridge / "saved")
        self.voices.symlink_to(others)
        for command in ("update", "back", "remove", "doctor"): self.fails("not a link or a file", command, "desk")
        self.assertEqual((os.listdir(others), os.listdir(self.bridge / "saved")), (["desk.json"], ["desk.json"]))

    def test_doctor_sees_a_file_that_build_wouldnt_take(self):
        self.works("install", "desk")
        self.entry.chmod(0o644)
        self.fails("chmod 600", "doctor", "desk")
        self.entry.chmod(0o600)
        os.link(self.entry, self.base / "second name")
        self.fails("without a second name", "doctor", "desk")


class DoctorAndTheBridge(Careful):
    def test_it_looks_for_the_bridge_that_install_would_use(self):
        dev = self.base / "dev"
        with mock.patch.dict(place.BRIDGES, dev=dev):
            self.assertIn(str(dev), self.fails("There is no Build bridge", "doctor", "desk", "--channel", "dev"))
            dev.mkdir()
            self.works("doctor", "desk", "--channel", "dev")
            self.works("install", "desk", "--channel", "dev")
            self.works("doctor", "desk")
            self.assertTrue((dev / "voice.d/desk.json").exists())

    def test_after_an_update_and_back_to_the_same_address(self):
        self.works("install", "desk")
        for command in ("update", "update", "back"):
            self.works(command, "desk")
            self.assertIn("Everything is right.", self.works("doctor", "desk"))

    def test_a_name_that_is_taken(self):
        self.entry.parent.mkdir(mode=0o700)
        self.entry.write_text("{}")
        self.fails("already has another service", "doctor", "desk")


if __name__ == "__main__": unittest.main()
