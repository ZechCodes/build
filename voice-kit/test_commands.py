"""Install, update, go back, remove and doctor, from the command to the files. Only the programs that they call are stand-ins."""
import fcntl, json, os, shutil, socket, unittest
from unittest import mock

from installer_stand_ins import SETTINGS, OneComputer
from installer import packages, running

BUSY = "Somebody is talking"


class Install(OneComputer):
    def test_it_is_there_and_build_knows_it(self):
        self.works("install", "desk")
        self.assertEqual(json.loads(self.entry.read_text()),
                         {"version": 1, "name": "Desk voice", "adapter": "edgeinstant", "socket": f"{self.runtime}/build-voice-desk/service.sock"})
        self.assertEqual((self.entry.stat().st_mode & 0o777, self.entry.parent.stat().st_mode & 0o777), (0o600, 0o700))
        self.assertTrue((self.unit.parent / "default.target.wants" / self.unit.name).is_symlink())
        self.assertEqual(json.loads((self.folder / "current/settings.json").read_text())["chat"], {"socket": f"{self.runtime}/dory/server.sock"})
        self.assertEqual((self.folder / "current/nemotron.nemo").resolve(), self.base / "models/ears.nemo")
        self.assertFalse((self.folder / "cache").exists())

    def test_other_work_doesnt_take_the_processor_from_voice(self):
        self.works("install", "desk")
        self.assertIn("\nCPUWeight=2000\n", self.unit.read_text())

    def test_build_is_told_only_when_it_is_ready(self):
        self.kit("broken")
        self.patch(mock.patch("installer.registration.put", side_effect=AssertionError("too early")))
        self.fails("isn't ready after", "install", "desk")

    def test_nothing_is_left_when_it_doesnt_work(self):
        before = self.files()
        for what, makes, why in (("the packages", lambda: (self.base / "uv.fails").touch(), "couldn't be installed"),
                                 ("systemd", lambda: (self.base / "systemctl.fails").write_text("enable"), "not today"),
                                 ("the service", lambda: self.kit("broken"), "what hears and what speaks don't start")):
            with self.subTest(what):
                makes()
                self.fails(why, "install", "desk")
                self.assertEqual(self.files(), before)
                for one in ("uv.fails", "systemctl.fails"): (self.base / one).unlink(missing_ok=True)

    def test_nothing_is_left_when_it_is_stopped(self):
        before = self.files()
        (self.base / "uv.stops").touch()
        code, said = self.run_kit("install", "desk")
        self.assertEqual((code, self.files()), ("voice-kit: stopped.", before), said)

    def test_uv_leaves_nothing_with_the_users_temporary_files(self):
        """Its lock files can be written by anybody, and it doesn't take them away."""
        for how, ends in (("it works", 0), ("uv.fails", 1), ("uv.stops", "voice-kit: stopped.")):
            with self.subTest(how):
                if ends: (self.base / how).touch()
                self.assertEqual(self.run_kit("install", "desk")[0], ends)
                self.assertEqual(os.listdir(self.base / "tmp"), [])
                self.assertEqual([one for one in self.files() if one.endswith(".lock")], [])
                if ends: (self.base / how).unlink()
                else: self.works("remove", "desk")

    def test_what_a_cut_off_install_left_is_no_trouble(self):
        self.folder.mkdir(parents=True)
        (self.folder / "voice-kit.json").write_text(json.dumps({"config": str(self.settings), "bridge": str(self.bridge)}))
        (self.folder / "parts/half").mkdir(parents=True)
        self.works("install", "desk")
        self.assertFalse((self.folder / "parts/half").exists())

    def test_resuming_an_install_cannot_change_its_registered_adapter(self):
        self.works("install", "desk")
        entry = self.entry.read_bytes()
        (self.folder / "current").unlink()
        self.settings.write_text(self.settings.read_text() + '\n[service]\nadapter = "build"\n')
        self.fails("finish the interrupted install", "install", "desk")
        self.assertEqual(self.entry.read_bytes(), entry)

    def test_what_isnt_ours_stays(self):
        for what, path, why in (("a folder", self.folder / "mine", "didn't make it"), ("a unit", self.unit, "There is another build-voice-desk.service"), ("a service in Build", self.entry, "already has another")):
            with self.subTest(what):
                path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                path.write_text("mine")
                before = self.files()
                self.fails(why, "install", "desk")
                self.assertEqual(self.files(), before)
                path.unlink()
                if what == "a folder": path.parent.rmdir()

    def test_nothing_begins_before_everything_is_right(self):
        before = self.files()
        (self.base / "models/ears.nemo").unlink()
        (self.runtime / "dory").chmod(0o755)
        said = self.fails("Nothing was changed", "install", "desk")
        self.assertIn("Nemotron's file is missing", said)
        self.assertIn("chmod 700", said)   # Everything that is wrong is said at once.
        self.assertEqual(self.files(), before)

    def test_twice(self):
        self.works("install", "desk")
        before = self.files()
        self.fails("installed already", "install", "desk")
        self.assertEqual(self.files(), before)

    def test_the_bridge_has_to_be_there_and_private(self):
        self.fails("no Build bridge", "install", "desk", "--bridge-folder", str(self.base / "none"))
        (self.bridge / "voice.d").mkdir()
        (self.bridge / "voice.d").chmod(0o755)
        self.fails("chmod 700", "install", "desk")

    def test_there_is_room(self):
        with mock.patch.object(packages.shutil, "disk_usage", return_value=mock.Mock(free=1 << 30)): self.fails("too little room", "install", "desk")

    def test_the_users_own_settings_for_uv_dont_count(self):
        with mock.patch.dict(os.environ, UV_INDEX_URL="https://example.com", PIP_INDEX_URL="https://example.com", UV_EXTRA_INDEX_URL="https://example.com"): self.works("install", "desk")
        self.assertNotIn("example.com", (self.base / "uv.env").read_text() + (self.base / "uv.log").read_text())

    def test_names(self):
        for name in ("Desk", "legacy", "../desk", "1", "a" * 33):
            with self.subTest(name), mock.patch("sys.stderr"): self.assertEqual(self.run_kit("install", name)[0], 2)


class Later(OneComputer):
    """With a service that is installed already."""

    def setUp(self):
        super().setUp()
        self.before = self.files()
        self.works("install", "desk")

    def numbers(self): return sorted(one.name for one in (self.folder / "versions").iterdir())

    # Update and back
    def test_adapter_changes_only_with_explicit_migration_and_rolls_back(self):
        original = self.entry.read_bytes()
        installed = self.folder / "current/settings.json"
        old_settings = json.loads(installed.read_text())
        old_settings.pop("adapter", None)
        installed.write_text(json.dumps(old_settings))
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        self.settings.write_text(self.settings.read_text() + f'\n[service]\nadapter = "build"\nport = {port}\n')
        self.fails("--migrate-adapter", "update", "desk")
        self.assertEqual(self.entry.read_bytes(), original)
        self.works("update", "desk", "--migrate-adapter")
        new = json.loads(self.entry.read_text())
        self.assertEqual((new["adapter"], new["port"], self.service.at), ("build", port, {"port": port}))
        self.works("doctor", "desk")
        self.service.fails["/readyz"] = 404
        self.fails("did not report Build voice service v1", "doctor", "desk")
        self.service.fails.clear()
        self.works("back", "desk")
        self.assertEqual(self.entry.read_bytes(), original)
        self.assertEqual(self.service.at, {"socket": json.loads(original)["socket"]})

    def test_adapter_migration_leaves_legacy_listener_intact(self):
        original = self.entry.read_bytes()
        legacy = self.bridge / "voice.json"
        legacy.write_text(json.dumps({"enabled": True, "socket": json.loads(original)["socket"]}))
        before = legacy.read_bytes()
        self.works("update", "desk")
        self.assertEqual(self.entry.read_bytes(), original)
        self.assertEqual(legacy.read_bytes(), before)
        self.settings.write_text(self.settings.read_text() + '\n[service]\nadapter = "build"\n')
        with mock.patch.object(running, "rest", side_effect=AssertionError("legacy listener was put to rest")):
            self.fails("voice.json", "update", "desk", "--migrate-adapter")
        self.assertEqual(self.entry.read_bytes(), original)
        self.assertEqual(legacy.read_bytes(), before)

    def test_ordinary_update_preserves_the_registered_adapter_after_a_cut_off_migration(self):
        settings = self.settings.read_text()
        self.settings.write_text(settings + '\n[service]\nadapter = "build"\n')
        self.works("update", "desk", "--migrate-adapter")
        entry = self.entry.read_bytes()
        earlier = (self.folder / "previous").resolve()
        current = self.folder / "current"
        current.unlink()
        current.symlink_to(earlier)
        self.settings.write_text(settings)
        self.fails("--migrate-adapter", "update", "desk")
        self.assertEqual(self.entry.read_bytes(), entry)

    def test_ordinary_update_inherits_build_on_an_installed_v1_service(self):
        settings = self.settings.read_text()
        self.settings.write_text(settings + '\n[service]\nadapter = "build"\n')
        self.works("update", "desk", "--migrate-adapter")
        original = self.entry.read_bytes()
        self.settings.write_text(settings)
        self.works("update", "desk")
        self.assertEqual(self.entry.read_bytes(), original)
        self.works("doctor", "desk")

    def test_update_back_and_back_again(self):
        self.kit("1.1")
        self.works("update", "desk")
        self.assertEqual(self.running_version(), "1.1")
        self.assertIn("versions/2/", self.unit.read_text())
        self.works("back", "desk")
        self.assertEqual(self.running_version(), "1.0")
        self.assertIn("versions/1/", self.unit.read_text())
        self.works("back", "desk")
        self.assertEqual(self.running_version(), "1.1")

    def test_only_the_one_to_go_back_to_is_kept(self):
        for version in ("1.1", "1.2", "1.3"):
            self.kit(version)
            self.works("update", "desk")
        self.assertEqual(self.numbers(), ["3", "4"])

    def test_packages_that_no_version_needs_go(self):
        first = self.parts()
        with mock.patch.object(packages, "PYTHON", "3.12.99"):   # As if every list had changed.
            self.works("update", "desk")
            self.assertEqual(len(self.parts()), 2 * len(first))
            self.works("update", "desk")
            self.assertEqual(len(self.parts()), len(first))
            self.assertFalse(self.parts() & first)
            self.assertEqual(os.listdir(self.folder / "python"), ["3.12.99"])

    def parts(self): return set(os.listdir(self.folder / "parts"))

    def test_the_old_one_goes_on_when_the_new_one_doesnt_work(self):
        before = self.files()
        self.kit("broken")
        self.fails("isn't ready after", "update", "desk")
        self.assertEqual(self.files(), before)
        with mock.patch.object(packages, "PYTHON", "3.12.99"): self.fails("isn't ready after", "update", "desk")
        self.assertEqual(self.files(), before)
        with mock.patch.object(packages, "PYTHON", "3.12.99"):
            (self.base / "uv.fails").touch()
            self.fails("couldn't be installed", "update", "desk")
        self.assertEqual(self.files(), before)

    def test_after_a_failed_update_the_one_to_go_back_to_is_still_there(self):
        self.kit("1.1")
        self.works("update", "desk")
        self.kit("broken")
        self.fails("isn't ready after", "update", "desk")
        self.works("back", "desk")
        self.assertEqual(self.running_version(), "1.0")

    def test_changed_settings_count_after_an_update_and_build_hears_of_them(self):
        self.set(self.settings.read_text() + '[service]\nname = "My voice"\n')
        self.works("update", "desk")
        self.assertEqual(json.loads(self.entry.read_text())["name"], "My voice")

    def test_a_service_that_the_user_took_out_of_build_and_replaced_stays_out(self):
        self.entry.write_text('{"mine": true}')
        self.works("update", "desk")
        self.assertEqual(self.entry.read_text(), '{"mine": true}')

    def test_nothing_to_go_back_to(self): self.fails("no earlier version", "back", "desk")

    # Remove
    def test_nothing_is_left_after_removal(self):
        self.kit("1.1")
        self.works("update", "desk")
        said = self.works("remove", "desk")
        self.assertIn(str(self.settings), said)
        self.assertEqual(self.files(), self.before)
        self.fails("There is no service", "remove", "desk")

    def test_the_users_files_stay(self):
        before = self.files(self.base / "models", self.settings.parent)
        self.works("remove", "desk")
        self.assertEqual(self.files(self.base / "models", self.settings.parent), before)

    def test_removal_leaves_what_isnt_ours(self):
        self.entry.write_text('{"mine": true}')
        self.assertIn("still there too", self.works("remove", "desk"))
        self.assertEqual(self.entry.read_text(), '{"mine": true}')

    def test_another_service_stays(self):
        other = self.entry.with_name("other.json")
        other.write_text("{}")
        self.works("remove", "desk")
        self.assertEqual(os.listdir(other.parent), ["other.json"])

    # While somebody is talking, or another one is at work
    def test_a_conversation_is_never_interrupted(self):
        self.kit("1.1")
        self.works("update", "desk")
        before, self.service.talking, asked = self.files(), True, len(self.chat.asked)
        for command in ("update", "back", "remove"): self.fails(BUSY, command, "desk")
        self.assertEqual(self.files(), before)
        self.run_kit("doctor", "desk")
        self.assertEqual(len(self.chat.asked), asked)   # Nor made slow.

    def test_one_change_at_a_time(self):
        lock = os.open(self.unit.parent, os.O_RDONLY)
        self.addCleanup(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_EX)
        before = self.files()
        for command in ("update", "back", "remove", "install"): self.fails("Another voice-kit", command, "desk")
        self.assertEqual(self.files(), before)

    # Doctor
    def test_doctor_says_that_all_is_right(self):
        before = self.files()
        self.assertIn("Everything is right.", self.works("doctor", "desk"))
        self.assertEqual(self.files(), before)

    def test_doctor_finds_what_went_wrong_later(self):
        self.entry.unlink()
        self.assertIn("Build doesn't know this service", self.fails("Something has to be put right", "doctor", "desk"))
        self.unit.unlink()
        self.fails("build-voice-desk.service is missing", "doctor", "desk")
        running.systemctl("stop", self.unit.name)
        self.fails("The service doesn't run", "doctor", "desk")

    def test_doctor_tells_whether_it_kept_up_with_the_user(self):
        def heard(behind, losses): (self.folder / "state/log.jsonl").write_text("".join(json.dumps(one) + "\n" for one in (
            {"event": "listened", "behind": 9.9, "losses": 9}, {"event": "listened", "behind": behind, "losses": losses}, {"event": "ended"})))
        self.assertIn("ok  Hearing (no conversation yet)", self.works("doctor", "desk"))
        heard(.6, 0)
        self.assertIn("ok  Hearing\n", self.works("doctor", "desk"))
        heard(3.24, 0)
        self.assertIn("ok  Hearing (up to 3.2 seconds behind in the last conversation, so voice answered late)", self.works("doctor", "desk"))
        heard(5.1, 2)
        said = self.fails("up to 5.1 seconds behind in the last conversation, and some of what was said was lost", "doctor", "desk")
        self.assertIn('See "When something is wrong"', said)

    def test_a_full_log_or_a_line_that_was_cut_off_is_no_trouble(self):
        (self.folder / "state/log.jsonl.1").write_text('{"event": "listened", "behind": 3.0, "losses": 0}\n')
        (self.folder / "state/log.jsonl").write_text('{"event": "began"}\n{"event": "listened", "beh')
        self.assertIn("up to 3.0 seconds behind", self.works("doctor", "desk"))


class DoctorBeforeInstall(OneComputer):
    def test_all_is_right(self):
        before = self.files()
        self.assertIn("ok  Build\n", self.works("doctor", "desk"))
        self.assertEqual(self.files(), before)

    def test_without_a_settings_file(self):
        self.settings.unlink()
        said = self.fails("there is no file", "doctor", "desk")
        self.assertIn("ok  Computer", said)
        self.assertIn('See "The settings file"', said)

    def test_each_thing_that_is_missing(self):
        english = self.base / "models/english"
        for what, breaks, why in (("bwrap", lambda: (self.base / "bwrap.fails").touch(), "can't make a sandbox"),
                                  ("the voice", (english / "alba.safetensors").unlink, 'The voice "alba" is missing'),
                                  ("the tokenizer", (english / "tokenizer.json").unlink, "Pocket's tokenizer is missing"),
                                  ("a file that was cut off", lambda: (self.base / "models/ears.nemo").write_bytes(b"half"), "isn't a whole .nemo file"),
                                  ("systemd", lambda: (self.base / "systemctl.fails").write_text("show-environment"), "doesn't run services for this user")):
            with self.subTest(what):
                breaks()
                self.fails(why, "doctor", "desk")

    def test_the_users_own_prompt(self):
        folder = self.base / "prompt"
        folder.mkdir(mode=0o700)
        self.set(SETTINGS.format(models=self.base / "models", runtime=self.runtime) + f'[prompts]\nfile = "{folder}/mine.json"\n')
        self.fails("The profile is missing", "doctor", "desk")
        (folder / "mine.json").write_text('{"secret words": 1}')
        said = self.fails("--  Prompt", "doctor", "desk")
        self.assertNotIn("secret words", said)

    def test_root_is_refused(self):
        with mock.patch("installer.checks.os.getuid", return_value=0): self.fails("as root", "doctor", "desk")



class InAnotherFolder(OneComputer):
    """Installed with --folder, which the other commands needn't be told again."""

    def setUp(self):
        super().setUp()
        self.other = self.base / "other place"
        self.works("install", "desk", "--folder", str(self.other))
        self.folder = self.other / "desk"

    def test_every_command_finds_it(self):
        self.kit("1.1")
        self.works("update", "desk")
        self.assertEqual(self.running_version(), "1.1")
        self.works("back", "desk")
        self.assertEqual(self.running_version(), "1.0")
        self.assertNotIn("cut off", self.works("doctor", "desk"))
        self.fails("installed already", "install", "desk")
        self.works("remove", "desk")
        self.assertEqual(list(self.other.iterdir()), [])   # The user named it, so it stays.
        self.assertFalse((self.base / "data").exists())

    def test_what_isnt_there_is_said_with_the_option_that_may_be_missing(self):
        for command in ("update", "back", "remove"):
            with self.subTest(command): self.fails("name that folder with --folder", command, "den")

    def test_the_folder_that_is_given_counts(self):
        self.fails(f'There is no service "desk" in {self.base / "none"}', "remove", "desk", "--folder", str(self.base / "none"))
        self.assertTrue(self.folder.exists())

    def test_a_unit_that_somebody_changed_leads_nowhere(self):
        """It may name the folder of another service: nothing is stopped or deleted for it."""
        mine = self.base / "mine/desk"
        shutil.copytree(self.folder, mine, symlinks=True)
        self.unit.write_text(self.unit.read_text().replace(f"for {self.folder}.", f"for {mine}."))
        before = self.files(self.base / "mine", self.other, self.config, self.bridge)
        for command in ("update", "back", "remove"):
            with self.subTest(command): self.fails("isn't as voice-kit made it", command, "desk")
        self.assertEqual(self.files(self.base / "mine", self.other, self.config, self.bridge), before)


class ChangingChat(OneComputer):
    def native_server(self, path, body):
        if path == "/v1/models":
            return 200, {"data": [{"id": model} for model in ("first", "second", "fixture")]}
        if path != "/v1/chat/completions" or not body["stream"]:
            return 400, {"error": "unexpected request"}
        self.chat.asked.append(body)
        if "tools" in body:
            call = {"id": "lookup", "type": "function", "function": {"name": "test_lookup", "arguments": "{}"}}
            message, reason = {"content": None, "tool_calls": [call]}, "tool_calls"
        else:
            if "tool_call_id" in body["messages"][-1]:
                self.assertEqual(body["messages"][-1], {"role": "tool", "tool_call_id": "lookup", "content": '{"color":"blue"}'})
            message, reason = {"content": "Blue."}, "stop"
        return 200, {"choices": [{"index": 0, "message": message, "finish_reason": reason}]}

    def read_installed(self):
        return json.loads((self.folder / "current/settings.json").read_text())

    def test_new_install_selects_v1_and_explicit_model_swap_can_roll_back(self):
        initial = self.settings.read_text().replace('adapter = "dory"\n', '').replace('model = "dory"', 'model = "first"')
        self.settings.write_text(initial)
        self.chat.answer = self.native_server
        self.works("install", "desk")
        self.assertEqual(json.loads(self.entry.read_text())["adapter"], "build")
        self.assertEqual(self.read_installed()["model"], "first")
        self.settings.write_text(initial.replace('model = "first"', 'model = "second"'))
        self.fails("--migrate-chat", "update", "desk")
        self.assertEqual(self.read_installed()["model"], "first")
        self.works("update", "desk", "--migrate-chat")
        self.assertEqual(self.read_installed()["model"], "second")
        self.works("back", "desk")
        self.assertEqual(self.read_installed()["model"], "first")
        self.assertEqual(json.loads(self.entry.read_text())["adapter"], "build")
        self.assertEqual([request["model"] for request in self.chat.asked], ["first", "first", "second", "second"])

    def test_voice_update_and_rollback_restore_the_installed_snapshot(self):
        initial = self.settings.read_text().replace('adapter = "dory"\n', '').replace('model = "dory"', 'model = "first"')
        self.set(initial)
        self.chat.answer = self.native_server
        self.works("doctor", "desk")
        self.works("install", "desk")
        registration = self.entry.read_bytes()

        voice = self.base / "models/english/alternate.safetensors"
        voice.write_text("synthetic embedding")
        self.set(initial.replace('voice = "alba"', 'voice = "alternate"'))
        self.works("doctor", "desk")
        self.kit("1.1")
        self.works("update", "desk")
        self.assertEqual((self.running_version(), self.read_installed()["voice"]), ("1.1", "alternate"))
        self.assertEqual(self.entry.read_bytes(), registration)

        self.works("back", "desk")
        self.assertEqual((self.running_version(), self.read_installed()["voice"]), ("1.0", "alba"))
        self.assertEqual(self.entry.read_bytes(), registration)
        self.assertIn('voice = "alternate"', self.settings.read_text())
        self.set(initial)
        self.works("doctor", "desk")
        self.works("remove", "desk")
        self.assertFalse(self.entry.exists())
        self.assertTrue(self.settings.is_file() and voice.is_file())

    def test_rollback_to_old_dory_endpoint_does_not_invent_a_model(self):
        self.works("install", "desk")
        installed = self.folder / "current/settings.json"
        previous = self.read_installed()
        for key in ("model", "chat_adapter", "chat_tools"):
            del previous[key]
        installed.write_text(json.dumps(previous))
        initial = self.settings.read_text()
        native = initial.replace('adapter = "dory"\n', '').replace('model = "dory"', 'model = "fixture"')
        self.settings.write_text(native)
        self.chat.answer = self.native_server
        self.fails("--migrate-adapter", "update", "desk")
        self.settings.write_text(native + '\n[service]\nadapter = "build"\n')
        self.works("update", "desk", "--migrate-adapter")
        self.assertEqual(self.read_installed()["model"], "fixture")
        self.works("back", "desk")
        self.assertEqual(self.read_installed(), previous)
        self.assertEqual(json.loads(self.entry.read_text())["adapter"], "edgeinstant")


if __name__ == "__main__": unittest.main()
