"""The commands in SETUP.md, run as they stand there for a made-up user. Nothing is downloaded or built."""
import json, os, re, signal, subprocess, sys, tempfile, time, tomllib, unittest
from pathlib import Path

NOTES = (Path(__file__).parent / "SETUP.md").read_text()
BLOCKS = re.findall(r"^```sh\n(.*?)^```$", NOTES, re.M | re.S)
MODELS, SETTINGS = "models/build-voice", ".config/build-voice"
SPEECH = ("nemotron-speech-streaming-en-0.6b.nemo", "english/model.safetensors", "english/tokenizer.json", "english/alba.safetensors")
SERVER = """#!/usr/bin/bash
if [[ " $* " == *" --host 127.0.0.1 "* ]]; then
    printf '%s\n' "$@" > "$HOME/qwen-arguments.log"
    exit 0
fi
printf '%s\n' "$@" > "$HOME/dory-arguments.log"
while (( $# )); do [[ $1 == --host ]] && socket=$2; shift; done
: > "$socket"; echo "up" >> "$HOME/server.log"
exec sleep "${SERVES:-0}\""""
PROGRAMS = {
    "curl": """[[ -e $HOME/no-network ]] && exit 6; echo "$*" >> "$HOME/curl.log"; printf downloaded > "${@: -1}" """,
    "git": """case $1 in
clone) mkdir llama.cpp;;
rev-parse) echo c7a2009584dce855eb7dece379010e89f1ceb521;;
-C)
    [[ $2 == "$BUILD_CHECKOUT" && $3 == archive && $4 == d2eee10cdfb535ff6411d955a38fc6d10fe8a42e && $5 == voice-service ]] || exit 1
    tar -cf - -C "$2" "$5"
    ;;
esac""",
    "cmake": f"""[[ $1 == --build ]] || exit 0
mkdir -p build/bin; cat > build/bin/llama-server <<'END'
{SERVER}
END
printf '#!/usr/bin/bash\\nprintf small > "$2"\\n' > build/bin/llama-quantize; chmod +x build/bin/*""",
    # The files are made up, so only what it is asked for counts.
    "sha256sum": """while read -r _ name; do [[ -s $name ]] || exit 1; done"""}


def block(words):
    """The one that holds these words."""
    found, = (one for one in BLOCKS if words in one)
    return found


FETCH, BUILD, MODEL, START = block("english/alba.safetensors\nsha256sum"), block("git clone"), block("llama-quantize BF16"), block("mkdir \"$here\"")
CONFIG, PROMPT, CLEAN, OLDER = block('cat > "$settings/desk.toml"'), block("cat service/profiles/plain.json"), block("rm -rf llama.cpp"), block("<<JSON")
LOGS = block("./voice-kit logs show desk")
CHECKER = block('VOICE_CHECK_PACKAGE="$scratch/voice-service"')
ALL = (FETCH, BUILD, MODEL, START, CONFIG, PROMPT, OLDER, CLEAN, LOGS, CHECKER)


class TheCommands(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="notes-")
        self.addCleanup(folder.cleanup)
        self.home, self.runtime, bin = (Path(folder.name) / name for name in ("home", "run", "bin"))
        for one in (self.home / ".build", self.runtime, bin): one.mkdir(parents=True)
        for name, does in PROGRAMS.items():
            (bin / name).write_text(f"#!/usr/bin/bash\n{does}\n")
            (bin / name).chmod(0o755)
        self.has = {"HOME": str(self.home), "XDG_RUNTIME_DIR": str(self.runtime), "PATH": f"{bin}:/usr/bin:/bin"}

    def run_in(self, shell, block, **more): return subprocess.run([shell, "-c", block], cwd=Path(__file__).parent, env=self.has | more, stdin=subprocess.DEVNULL, capture_output=True, text=True)

    def works(self, block, shell="bash"):
        done = self.run_in(shell, block)
        self.assertEqual(done.returncode, 0, done.stderr)

    def files(self): return {str(one.relative_to(self.home)): one.read_text() for one in self.home.rglob("*") if one.is_file() and one.suffix != ".log"}

    def mine(self, *names):
        for name in names:
            (self.home / name).parent.mkdir(parents=True, exist_ok=True)
            (self.home / name).write_text("mine")

    def test_every_block_is_tried_here(self):
        qwen = block("--alias qwen3-4b"), block("7485fe6f11af29433")
        self.assertEqual(sorted(BLOCKS), sorted((*ALL, *qwen)))

    def test_qwen_checks_the_supplied_gguf_before_cpu_launch(self):
        verify = block("7485fe6f11af29433")
        launch = block("--alias qwen3-4b")
        self.works(FETCH)
        self.works(BUILD)
        self.assertNotEqual(self.run_in("bash", verify).returncode, 0)
        weights = f"{MODELS}/Qwen3-4B-Q4_K_M.gguf"
        self.mine(weights)
        self.works(verify)
        self.assertEqual(len((self.home / "curl.log").read_text().splitlines()), len(SPEECH))
        self.works(launch)
        args = (self.home / "qwen-arguments.log").read_text().splitlines()
        expected = {"--model": str(self.home / weights), "--alias": "qwen3-4b",
                    "--host": "127.0.0.1", "--port": "18742", "--ctx-size": "8192",
                    "--parallel": "1", "--gpu-layers": "0",
                    "--chat-template-kwargs": '{"enable_thinking":false}'}
        for flag, value in expected.items():
            self.assertEqual(args[args.index(flag) + 1], value)
        self.assertIn("--offline", args)
        self.assertIn("--log-disable", args)

    def test_first_settings_use_the_qwen_alias_and_private_service_socket(self):
        config = self.home / SETTINGS / "desk.toml"
        self.works(CONFIG)
        wanted = tomllib.loads(config.read_text())
        self.assertEqual(wanted["chat"], {"base_url": "http://127.0.0.1:18742/v1", "model": "qwen3-4b"})
        self.assertEqual(wanted["service"], {"name": "Desk voice"})
        self.assertEqual(wanted["tts"]["voice"], "alba")
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)

    def test_settings_and_server_agree_on_a_custom_chat_port(self):
        self.works(FETCH)
        self.works(BUILD)
        custom = self.home / "custom settings"
        override = {"XDG_CONFIG_HOME": str(custom), "CHAT_PORT": "21742"}
        result = self.run_in("bash", CONFIG, **override)
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_in("bash", block("--alias qwen3-4b"), **override)
        self.assertEqual(result.returncode, 0, result.stderr)
        args = (self.home / "qwen-arguments.log").read_text().splitlines()
        port = args[args.index("--port") + 1]
        settings = tomllib.loads((custom / "build-voice/desk.toml").read_text())
        self.assertEqual(port, "21742")
        self.assertEqual(settings["chat"]["base_url"], f"http://127.0.0.1:{port}/v1")

    def test_checker_exports_the_kit_pin_into_disposable_directories(self):
        checkout = self.home / "checkout"
        package = checkout / "voice-service"
        package.mkdir(parents=True)
        (package / "manifest.json").write_text("fixture")
        python = Path(self.has["PATH"].split(os.pathsep)[0]) / "python3"
        python.write_text("""#!/usr/bin/bash
set -eu
[[ "$*" == "-B -m unittest -v test_v1_checker" ]]
[[ -f test_v1_checker.py && -d "$HOME" && -d "$TMPDIR" ]]
[[ "$HOME" == "${VOICE_CHECK_PACKAGE%/voice-service}/home" ]]
[[ "$TMPDIR" == "${VOICE_CHECK_PACKAGE%/voice-service}/tmp" ]]
[[ "$(< "$VOICE_CHECK_PACKAGE/manifest.json")" == fixture ]]
printf '%s' "${VOICE_CHECK_PACKAGE%/voice-service}"
""")
        python.chmod(0o755)
        result = self.run_in("bash", CHECKER, BUILD_CHECKOUT=str(checkout))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.startswith("/tmp/voice-kit-check."))
        self.assertFalse(Path(result.stdout).exists())

    def test_read_export_and_erase_private_voice_logs(self):
        (Path(self.has["PATH"].split(os.pathsep)[0]) / "python3").symlink_to(sys.executable)
        bridge = self.home / ".build"
        desk = self.home / ".local/share/build-voice/desk"
        bridge_logs, kit_logs = bridge / "voice-logs", desk / "state/logs"
        destination = self.home / "private-voice"
        for directory in (bridge_logs, kit_logs, destination):
            directory.mkdir(mode=0o700, parents=True)
        marker = desk / "voice-kit.json"
        marker.write_text(json.dumps({"bridge": str(bridge)}))
        marker.chmod(0o600)
        expected = ""
        for directory, event in ((bridge_logs, "session_start"), (kit_logs, "heard")):
            row = json.dumps({"event": event, "session_id": "synthetic_debug_session"}) + "\n"
            file = directory / "voice.jsonl"
            file.write_text(row)
            file.chmod(0o600)
            expected += row
        result = self.run_in("bash", "set -e\n" + LOGS)
        self.assertEqual((result.returncode, result.stdout), (0, expected), result.stderr)
        self.assertEqual((destination / "voice.jsonl").read_text(), expected)
        self.assertEqual(list(bridge_logs.iterdir()), [])
        self.assertEqual(list(kit_logs.iterdir()), [])

    def test_a_new_user_gets_everything_and_can_take_it_away(self):
        for one in (FETCH, BUILD, MODEL, START, CONFIG, PROMPT, OLDER): self.works(one)
        self.assertLessEqual({f"{MODELS}/{name}" for name in (*SPEECH, "dory.gguf")} | {f"{SETTINGS}/desk.toml", f"{SETTINGS}/prompt/mine.json"}, set(self.files()))
        for name in ("desk.toml", "prompt/mine.json"): self.assertEqual((self.home / SETTINGS / name).stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.home / SETTINGS).stat().st_mode & 0o777, 0o700)
        self.assertIn(str(self.runtime / "build-voice-desk/service.sock"), (self.home / ".build/voice.json").read_text())
        self.assertEqual(list(self.runtime.iterdir()), [])   # The server ended by itself.
        self.works(CLEAN)
        self.assertEqual(list(self.files()), [".build/voice.json"])
        self.assertFalse((self.home / MODELS).exists() or (self.home / SETTINGS).exists())

    def test_nothing_that_is_there_is_changed(self):
        self.mine(*(f"{MODELS}/{name}" for name in (*SPEECH, "BF16.gguf", "dory.gguf", "llama.cpp/build/bin/llama-server", "llama.cpp/mine.c")),
                  f"{SETTINGS}/desk.toml", f"{SETTINGS}/prompt/mine.json", ".build/voice.json")
        before = self.files()
        for shell in ("bash", "zsh", "sh"):
            if not Path(f"/usr/bin/{shell}").exists(): continue
            for one in (FETCH, BUILD, MODEL, CONFIG, PROMPT, OLDER):
                self.run_in(shell, one)
                self.assertEqual(self.files(), before, (shell, one))

    def test_a_download_that_stops_can_be_done_again(self):
        (self.home / "no-network").touch()
        self.assertNotEqual(self.run_in("bash", FETCH).returncode, 0)
        (self.home / "no-network").unlink()
        self.works(FETCH)
        self.works(FETCH)
        self.assertEqual(len((self.home / "curl.log").read_text().splitlines()), len(SPEECH))

    def test_unfinished_files_of_others_stay_and_ours_go(self):
        theirs = [f"{MODELS}/{name}" for name in (*(f"{one}.part" for one in (*SPEECH, "BF16.gguf")), "dory.part.gguf", "dory.gguf.part")]
        self.mine(*theirs)
        (self.home / "no-network").touch()
        self.assertNotEqual(self.run_in("bash", FETCH).returncode, 0)
        self.assertEqual(self.files().keys() - {"no-network"}, set(theirs))
        (self.home / "no-network").unlink()
        for one in (FETCH, BUILD): self.works(one)
        quantize = self.home / MODELS / "llama.cpp/build/bin/llama-quantize"
        does = quantize.read_text()
        quantize.write_text(does + "exit 1\n")
        self.assertNotEqual(self.run_in("bash", MODEL).returncode, 0)
        quantize.write_text(does)
        self.works(MODEL)
        found = self.files()
        self.assertEqual({name: found.pop(name) for name in theirs}, dict.fromkeys(theirs, "mine"))
        self.assertEqual({name for name in found if "llama.cpp/" not in name}, {f"{MODELS}/{name}" for name in (*SPEECH, "BF16.gguf", "dory.gguf")})
        self.assertEqual([one.name for one in (self.home / MODELS).iterdir() if one.is_dir() and one.name not in ("english", "llama.cpp")], [])

    def test_the_commands_that_take_away_leave_what_another_service_has(self):
        self.works(FETCH)
        others = (f"{MODELS}/english/mine.safetensors", f"{SETTINGS}/lab.toml", f"{SETTINGS}/prompt/lab.json", ".local/share/build-voice/lab/state/log.txt")
        self.mine(*others)
        self.works(CONFIG)
        self.run_in("bash", CLEAN)
        self.assertEqual(self.files(), dict.fromkeys(others, "mine"))

    def test_the_older_file_is_moved_aside_and_put_back(self):
        aside, back = re.findall(r"^    (mv -n .+)$", NOTES, re.M)
        self.mine(".build/voice.json")
        self.works(aside)
        self.works(OLDER)
        (self.home / ".build/voice.json").unlink()   # As the notes say.
        self.works(back)
        self.assertEqual(self.files(), {".build/voice.json": "mine"})

    def test_a_server_that_is_stopped_leaves_no_folder_and_a_second_one_doesnt_begin(self):
        for one in (FETCH, BUILD, MODEL): self.works(one)
        # A test that runs in the background ignores Ctrl-C, and so would its children.
        first = subprocess.Popen(["env", "--default-signal=INT", "bash", "-c", START], env=self.has | {"SERVES": "30"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            until = time.monotonic() + 10
            while not (self.runtime / "dory-for-build/server.sock").exists() and time.monotonic() < until: time.sleep(.01)
            args = (self.home / "dory-arguments.log").read_text().splitlines()
            self.assertEqual(args[args.index("--override-kv") + 1],
                             "dory2.num_loops=int:3,dory2.recurrent_kv_cache_mode=str:last_loop")
            self.assertNotEqual(self.run_in("bash", START).returncode, 0)
            self.assertTrue((self.runtime / "dory-for-build/server.sock").exists())
        finally:
            os.killpg(first.pid, signal.SIGINT)   # As Ctrl-C does.
            first.wait(10)
        self.assertEqual(list(self.runtime.iterdir()), [])


if __name__ == "__main__": unittest.main()
