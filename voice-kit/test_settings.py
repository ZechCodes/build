"""The user's settings file: what it can say, and what is refused with a sentence that helps."""
import os, re, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parent / "service")]
from installer import settings  # noqa: E402
from installer.trouble import Trouble  # noqa: E402
from test_setup_notes import CONFIG, NOTES  # noqa: E402

GOOD = """version = 1
[stt]
adapter = "nemotron"
file = "/models/ears.nemo"
[chat]
adapter = "dory"
socket = "/run/user/7/dory/server.sock"
model = "dory"
[tts]
adapter = "pocket"
folder = "/models/english"
voice = "alba"
"""


class TheSettingsFile(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = Path(folder.name) / "desk.toml"
        patch = mock.patch.dict(os.environ, XDG_RUNTIME_DIR="/run/user/7")
        patch.start()
        self.addCleanup(patch.stop)

    def read(self, text, mode=0o600):
        self.file.write_text(text)
        self.file.chmod(mode)
        return settings.read(self.file, "desk")

    def refused(self, text, why, mode=0o600):
        with self.assertRaises(Trouble) as refused: self.read(text, mode)
        self.assertIn(why, str(refused.exception))

    def test_the_example_in_the_setup_notes_is_right(self):
        home, runtime = self.file.parent / "home", self.file.parent / "run"
        subprocess.run(["bash", "-c", CONFIG], check=True, cwd=home.parent,
                       env={"HOME": str(home), "CHAT_PORT": "21742", "PATH": "/usr/bin:/bin"})
        config = home / ".config/build-voice/desk.toml"
        qwen = settings.read(config, "desk")
        self.assertEqual((qwen.model, qwen.chat, qwen.default_service_adapter),
                         ("qwen3-4b", {"port": 21742}, "build"))
        self.assertEqual(qwen.speech, home / "models/build-voice/nemotron-speech-streaming-en-0.6b.nemo")
        self.assertEqual((qwen.name, qwen.port), ("Desk voice", None))

        example = config.read_text()
        chat_socket = runtime / "local-chat/server.sock"
        with_socket = re.sub(r"(?m)^base_url = .+$", f'socket = "{chat_socket}"', example)
        with_port = with_socket.replace("[service]\n", "[service]\nport = 18741\n")
        dory_chat, = re.findall(r'^```toml\n(\[chat\]\nadapter = "dory"\n.*?)^```$', NOTES, re.M | re.S)
        dory_chat = dory_chat.replace("/run/user/1000", str(runtime))
        with_dory = re.sub(r"(?ms)^\[chat\]\n.*?(?=^\[)", lambda _: dory_chat, example)

        with mock.patch.dict(os.environ, XDG_RUNTIME_DIR=str(runtime)):
            native = self.read(with_port)
            self.assertEqual((native.chat, native.port), ({"socket": str(chat_socket)}, 18741))
            dory = self.read(with_dory)
            self.assertEqual((dory.model, dory.chat, dory.default_service_adapter),
                             ("dory", {"socket": str(runtime / "dory-for-build/server.sock")}, "edgeinstant"))

    def test_what_is_left_out_has_a_plain_value(self):
        found = self.read(GOOD)
        self.assertEqual((found.name, found.port, found.profile, found.voice), ("Desk voice", None, None, "alba"))

    def test_the_chat_server_can_have_a_port(self):
        for url in ("http://127.0.0.1:8080", "http://localhost:8080/", "http://127.0.0.1:8080/v1"):
            self.assertEqual(self.read(GOOD.replace('socket = "/run/user/7/dory/server.sock"', f'url = "{url}"')).chat, {"port": 8080})

    def test_the_chat_server_is_on_this_computer(self):
        for url in ("http://example.com:8080", "https://127.0.0.1:8080", "http://127.0.0.1.example.com:80", "http://127.0.0.1:80", "http://127.0.0.1:99999", "http://127.0.0.1"):
            with self.subTest(url): self.refused(GOOD.replace('socket = "/run/user/7/dory/server.sock"', f'url = "{url}"'), "[chat]")

    def test_a_socket_is_in_a_private_folder_of_its_own(self):
        for socket in ("/tmp/dory/server.sock", "/run/user/7/server.sock", "/run/user/7/dory/../../8/dory/server.sock"):
            with self.subTest(socket): self.refused(GOOD.replace("/run/user/7/dory/server.sock", socket), "a folder of its own")

    def test_either_a_socket_or_a_url(self):
        self.refused(GOOD.replace('model = "dory"', 'model = "dory"\nurl = "http://127.0.0.1:8080"'), "either")
        self.refused(GOOD.replace('socket = "/run/user/7/dory/server.sock"\n', ""), "either")

    def test_mistakes_are_named(self):
        for old, new, why in (("version = 1", "version = 2", "first line"), ("version = 1\n", "", "first line"), ("[stt]", "[ears]", "[ears]"), ("voice =", "voices =", '"voices"'),
                              ('voice = "alba"\n', "", '"voice" is missing'), ('voice = "alba"', "voice = 3", "a text"), ('voice = "alba"', 'voice = "../alba"', "name of a file"),
                              ('"nemotron"', '"whisper"', "only one yet"), ('"/models/ears.nemo"', '"~/ears.nemo"', "whole path"), ('"/models/ears.nemo"', '"/models/%h"', "whole path"),
                              ('"/models/ears.nemo"', '"/models/a\\nb"', "whole path"), ("[tts]", "[tts", "valid TOML")):
            with self.subTest(new): self.refused(GOOD.replace(old, new, 1), why)

    def test_the_service_and_its_name(self):
        self.assertEqual(self.read(GOOD + "[service]\nport = 18741\nname = \"My voice\"\n").port, 18741)
        for text, why in (("port = 80", "1024"), ("port = true", "a number"), ('name = "a/b"', "name"), (f'name = "{"a" * 65}"', "name")):
            with self.subTest(text): self.refused(f"{GOOD}[service]\n{text}\n", why)

    def test_a_prompt_of_the_users_own(self):
        self.assertEqual(self.read(GOOD + '[prompts]\nfile = "/prompt/mine.json"\n').profile, Path("/prompt/mine.json"))
        self.assertIsNone(self.read(GOOD + '[prompts]\nprofile = "standard"\n').profile)
        self.refused(GOOD + '[prompts]\nprofile = "mine"\n', 'use "file"')
        self.refused(GOOD + '[prompts]\nprofile = "standard"\nfile = "/prompt/mine.json"\n', "either")

    def test_nobody_else_can_read_or_change_it(self):
        for mode in (0o640, 0o604, 0o620): self.refused(GOOD, "chmod 600", mode)

    def test_a_file_that_isnt_there_is_too_long_or_isnt_text(self):
        self.refused(GOOD + "#" * settings.LARGEST, "too long")
        self.file.write_bytes(b"\xff\xfe")
        with self.assertRaisesRegex(Trouble, "can't be read"): settings.read(self.file, "desk")
        self.file.unlink()
        with self.assertRaisesRegex(Trouble, "there is no file"): settings.read(self.file, "desk")

    def test_default_native_chat_and_explicit_dory(self):
        native = GOOD.replace('adapter = "dory"\n', '')
        found = self.read(native)
        self.assertEqual(found.chat_adapter, "openai")
        self.assertEqual(found.default_service_adapter, "build")
        self.assertEqual(self.read(GOOD).default_service_adapter, "edgeinstant")

    def test_native_endpoint_and_text_only(self):
        native = GOOD.replace('adapter = "dory"', 'adapter = "openai"\ntools = false')
        native = native.replace('socket = "/run/user/7/dory/server.sock"', 'base_url = "http://127.0.0.1:18742/v1"')
        self.assertEqual(self.read(native).chat, {"port": 18742})
        self.assertFalse(self.read(native).chat_tools)
        for target in ("http://localhost:18742/v1", "http://127.0.0.1:18742", "http://127.0.0.1:18742/v1?x=1",
                       "http://127.0.0.1:18742/v1/elsewhere", "http://user@127.0.0.1:18742/v1"):
            with self.subTest(target):
                self.refused(native.replace("http://127.0.0.1:18742/v1", target), "base_url")


if __name__ == "__main__": unittest.main()
