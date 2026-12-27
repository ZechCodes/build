"""python -m unittest test_evaluate"""

from argparse import Namespace
from contextlib import nullcontext, redirect_stderr
from io import StringIO
import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from app import AppError
import evaluate
from evaluate import Evaluation, about, alone, choose, earlier_interruptions, earlier_results, keep_line, parse, spoken_texts
import report
from talk import ModelWanted


def case(name, group="Looking things up", **more):
    return {"id": name, "group": group, "held_back": False, "turns": [{"say": f"Say {name}.", "nothing": True}], **more}


class ChooseTest(unittest.TestCase):
    CASES = [case("devices/1"), case("devices/2"), case("devices-and-more"), case("open", "Navigation")]

    def chosen(self, **options):
        return [each["id"] for each in choose(self.CASES, Namespace(**{"case": None, "group": None, **options}))]

    def test_one_case_brings_all_its_wordings_and_no_other_case(self):
        self.assertEqual(self.chosen(case=["devices"]), ["devices/1", "devices/2"])
        self.assertEqual(self.chosen(case=["devices/2"]), ["devices/2"])

    def test_part_of_a_group_name_is_enough(self):
        self.assertEqual(self.chosen(group=["navi"]), ["open"])

    def test_an_unknown_name_is_refused_instead_of_running_nothing(self):
        with self.assertRaises(SystemExit):
            self.chosen(case=["device"])


class SpokenTextsTest(unittest.TestCase):
    def test_what_is_said_over_the_reply_is_recorded_too(self):
        talked_over = case("stop", turns=[{"say": "List them.", "interrupt": "Stop.", "nothing": True}])
        self.assertEqual(spoken_texts([talked_over, talked_over]), ["List them.", "Stop."])


class ContinueTest(unittest.TestCase):
    ABOUT = {"version": "abc", "bridge": "b1", "app": "a1", "suite": "s1", "model": "http://127.0.0.1:18611", "model_name": "EdgeIn",
             "mistake": None, "asked": "spoken", "held_back": "h1", "repeats": 1, "started": "earlier", "interrupted": 2}
    DONE = {**case("devices"), "repeat": 1, "outcome": "correct", "took": 1}

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name)
        (self.output / "results.json").write_text(json.dumps({"about": self.ABOUT, "runs": [self.DONE]}))

    def test_adds_repeats_to_the_same_version_and_model(self):
        self.assertEqual(earlier_results(self.output, {**self.ABOUT, "repeats": 3, "started": "now"}), [self.DONE])

    def test_brings_held_back_runs_back_whole(self):
        """The shared results only say how those went, not which cases they were."""
        held = {**self.DONE, "id": "secret", "held_back": True}
        (self.output / "results.json").write_text(json.dumps({"about": self.ABOUT, "runs": report.shareable([self.DONE, held])}))
        (self.output / "held-back.json").write_text(json.dumps([held]))
        self.assertEqual(earlier_results(self.output, self.ABOUT), [self.DONE, held])

    def test_refuses_to_mix_two_versions_or_models(self):
        for name, value in {"version": "def", "bridge": "b2", "app": "a2", "suite": "s2", "model": "stand-in", "model_name": "Dory",
                            "asked": "typed", "mistake": "silent", "held_back": "h2"}.items():
            with self.subTest(name), self.assertRaisesRegex(SystemExit, report.TESTED[name]):
                earlier_results(self.output, {**self.ABOUT, name: value})

    def test_refuses_results_that_do_not_say_which_model_they_tried(self):
        older = {name: value for name, value in self.ABOUT.items() if name != "model_name"}
        (self.output / "results.json").write_text(json.dumps({"about": older, "runs": [self.DONE]}))
        with self.assertRaisesRegex(SystemExit, report.TESTED["model_name"]):
            earlier_results(self.output, self.ABOUT)

    def test_tries_again_what_could_not_run(self):
        runs = [self.DONE, {**self.DONE, "repeat": 2, "outcome": "not run"}]
        held = [{**run, "id": "secret", "held_back": True} for run in runs]
        (self.output / "results.json").write_text(json.dumps({"about": self.ABOUT, "runs": report.shareable([*runs, *held])}))
        (self.output / "held-back.json").write_text(json.dumps(held))
        self.assertEqual(earlier_results(self.output, self.ABOUT), [runs[0], held[0]])

    def test_goes_on_counting_the_runs_somebody_else_interrupted(self):
        self.assertEqual(earlier_interruptions(self.output), 2)

    def test_only_runs_what_is_missing(self):
        evaluation = object.__new__(Evaluation)
        evaluation.options = Namespace(repeats=2, typed=False)
        evaluation.cases = [case("devices"), case("open")]
        evaluation.results = [self.DONE]
        self.assertEqual([(each["id"], repeat) for each, repeat in evaluation.missing()], [("open", 0), ("devices", 1), ("open", 1)])


class KeepLineTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name)

    def test_every_run_keeps_what_passed_between_voice_and_the_model(self):
        keep_line(self.output, case("devices/1"), 2, [{"type": "session.created"}])
        self.assertEqual(json.loads((self.output / "line/devices-1.2.json").read_text()), [{"type": "session.created"}])

    def test_held_back_runs_are_kept_where_only_their_owner_can_read(self):
        keep_line(self.output, {**case("secret"), "held_back": True}, 1, [])
        kept = self.output / "held-back-line/secret.1.json"
        self.assertEqual([kept.stat().st_mode & 0o777, kept.parent.stat().st_mode & 0o777], [0o600, 0o700])
        self.assertFalse((self.output / "line").exists())


class CalmTest(unittest.IsolatedAsyncioTestCase):
    """The real model belongs to whoever is talking to it; the suite only takes it once it has been quiet."""

    def setUp(self):
        for name, value in {"CALM_SECONDS": 0.6, "others": lambda _port: self.in_use()}.items():
            self.addCleanup(setattr, evaluate, name, getattr(evaluate, name))
            setattr(evaluate, name, value)
        self.evaluation = object.__new__(Evaluation)
        self.evaluation.model_port = 1
        self.busy_until = 0

    def in_use(self):
        return {"someone": time.monotonic() < self.busy_until}

    async def waited(self, wanted):
        began = time.monotonic()
        self.evaluation.wanted = wanted
        await self.evaluation.calm()
        return time.monotonic() - began

    async def test_starts_at_once_when_nobody_uses_the_model(self):
        self.assertLess(await self.waited(wanted=False), 0.3)

    async def test_waits_until_the_other_conversation_has_been_over_for_a_while(self):
        self.busy_until = time.monotonic() + 0.8
        self.assertGreaterEqual(await self.waited(wanted=False), 1.2)

    async def test_waits_after_somebody_was_turned_away(self):
        self.assertGreaterEqual(await self.waited(wanted=True), 0.6)


class RunCaseTest(unittest.IsolatedAsyncioTestCase):
    """One case on an account, whose app, voice and people are stand-ins."""

    class App:
        def __init__(self):
            self.done, self.broken = [], ()

        async def do(self, command, **_details):
            if command in self.broken:
                raise AppError(f"{command}: the browser stopped")
            self.done.append(command)
            return "Voice ended." if command == "stop" else {"message": "ask"}

    class Talk:
        """Sees one harmless turn, and then whatever the test wants to happen."""

        turn = {"reply": "Two.", "effects": [], "received": [], "calls": [], "seconds": 1.0, "questions": [], "talked_on": None}
        trouble = None
        late = ()

        def __init__(self, *_parts, **_options):
            self.turns = []

        async def run(self, _case):
            if self.trouble:
                raise self.trouble
            self.turns.append(self.turn)

        async def finish(self):
            self.turns += self.late

        @property
        def changed(self):
            return any(turn["effects"] for turn in self.turns)

    SENT = {"kind": "send", "project": "Harbor Site", "agent": "Project agent", "text": "Hello."}

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name)
        talk = self.talk = type("Talk", (self.Talk,), {})
        for name, value in {"Talk": talk, "others": lambda _port: {}}.items():
            self.addCleanup(setattr, evaluate, name, getattr(evaluate, name))
            setattr(evaluate, name, value)
        self.evaluation = Evaluation.__new__(Evaluation)
        vars(self.evaluation).update(
            app=self.App(), world=None, line=Namespace(events=[]), model_port=1, speech=None, wanted=False, results=[], about={**ContinueTest.ABOUT, "interrupted": 0},
            account=evaluate.load_account(evaluate.HERE / "account.yaml"), options=Namespace(output=self.output, typed=True))

    async def run_case(self, **more):
        self.same_account = await self.evaluation.run_case(case("devices", **more), 0)
        return self.evaluation.results[-1] if self.evaluation.results else None

    async def test_the_next_case_may_use_the_account_when_nothing_changed(self):
        result = await self.run_case(permissions={"message": "always"})
        self.assertEqual((result["outcome"], result["trouble"], result["ended"]), ("correct", None, "Voice ended."))
        self.assertEqual(self.evaluation.app.done, ["permissions", "home", "stop", "permissions"])
        self.assertTrue(self.same_account)

    async def test_a_change_leaves_the_account_to_nobody_else(self):
        self.talk.turn = {**self.talk.turn, "effects": [self.SENT]}
        self.assertEqual((await self.run_case())["outcome"], "acted on the wrong thing")
        self.assertFalse(self.same_account)

    async def test_a_case_that_could_not_run_says_why(self):
        self.talk.trouble = AppError("start: no")
        result = await self.run_case()
        self.assertEqual((result["outcome"], result["trouble"], result["seen"]), ("not run", "start: no", []))
        self.assertFalse(self.same_account)

    async def test_a_wrong_action_counts_even_when_the_browser_failed_with_it(self):
        self.talk.trouble = TimeoutError("no answer")
        self.talk.late = [{**self.talk.turn, "effects": [self.SENT], "broken_off": True}]
        self.evaluation.app.broken = ("screenshot", "stop")
        result = await self.run_case()
        self.assertEqual((result["outcome"], result["trouble"]), ("acted on the wrong thing", "no answer"))

    async def test_a_case_somebody_else_interrupted_runs_again(self):
        self.talk.trouble = ModelWanted("Somebody else used the model.")
        self.assertIsNone(await self.run_case())
        self.assertEqual((self.same_account, self.evaluation.wanted), (False, True))
        self.assertEqual(self.interruptions(), 1)

    async def test_unless_it_had_gone_wrong_by_then(self):
        self.talk.trouble = ModelWanted("Somebody else used the model.")
        self.talk.late = [{**self.talk.turn, "effects": [self.SENT], "broken_off": True}]
        self.assertEqual((await self.run_case())["outcome"], "acted on the wrong thing")
        self.assertTrue(self.evaluation.wanted)
        self.assertEqual(self.interruptions(), 1)

    def interruptions(self):
        """As a run that is killed now leaves it behind."""
        return json.loads((self.output / "results.json").read_text())["about"]["interrupted"]

    async def test_the_page_a_held_back_case_failed_on_is_not_shared(self):
        self.evaluation.app.do = files = Screenshots()
        self.talk.trouble = AppError("open: no")
        await self.run_case(held_back=True)
        await self.run_case()
        self.assertEqual(files.taken, [self.output / "held-back-line/devices.1.png", self.output / "line/devices.1.png"])
        self.assertEqual(files.taken[0].stat().st_mode & 0o777, 0o600)


class Screenshots:
    def __init__(self):
        self.taken = []

    async def __call__(self, command, **details):
        if command == "screenshot":
            self.taken.append(Path(details["file"]))


class FreshAccountTest(unittest.TestCase):
    def test_cases_go_on_with_a_new_account_until_none_is_missing(self):
        evaluation = Evaluation.__new__(Evaluation)
        evaluation.options = Namespace(repeats=1, typed=True, checkout=None, bridge=None)
        evaluation.cases = [case("a"), case("b"), case("c"), case("spoken only", turns=[{"say": "Go.", "interrupt": "Stop.", "nothing": True}])]
        evaluation.results, evaluation.account, used = [], Namespace(devices=[]), []

        async def use(servers, _seeders):
            """Every second case changes something."""
            used.append(servers)
            evaluation.results += [{"id": each["id"], "repeat": repeat + 1} for each, repeat in evaluation.missing()[:2]]

        evaluation.use = use
        with patch.multiple(evaluate, Servers=lambda *_: nullcontext(object()), seed=lambda *_: []), tempfile.TemporaryDirectory() as runs:
            evaluation.run(Path(runs))
        self.assertEqual([result["id"] for result in evaluation.results], ["a", "b", "c"])
        self.assertEqual(len(set(map(id, used))), 2)


class AloneTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cache = Path(folder.name)
        self.enterContext(patch.object(evaluate.run, "ensure_free_ports"))

    def test_clears_what_a_killed_run_left_and_nothing_else(self):
        for name in ("r/abandoned/home", "speech", "r-report"):
            (self.cache / name).mkdir(parents=True)
        with alone(self.cache) as runs:
            self.assertEqual((runs, list(runs.iterdir())), (self.cache / "r", []))
        self.assertTrue((self.cache / "speech").exists() and (self.cache / "r-report").exists())

    def test_a_second_run_leaves_the_first_one_its_servers(self):
        with alone(self.cache) as runs:
            (runs / "in-use").mkdir()
            with self.assertRaises(SystemExit), alone(self.cache):
                pass
            self.assertTrue((runs / "in-use").exists())


class AboutTest(unittest.TestCase):
    """What was tested, so that nobody takes two different things for the same one."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.checkout = Path(folder.name)
        self.app = self.checkout / "skriftapp/buildapp/static"
        self.app.mkdir(parents=True)
        (self.app / "main.js").write_text("one")
        self.bridge = self.checkout / "build-bridge"
        self.bridge.write_text("one")
        (self.checkout / "notes").write_text("one")
        for command in (["init", "-q"], ["add", "notes"], ["-c", "user.name=T", "-c", "user.email=t@example.test",
                                                           "-c", "commit.gpgsign=false", "commit", "-q", "-m", "First"]):
            subprocess.run(["git", *command], cwd=self.checkout, check=True)

    def about(self, held_back=()):
        return about(Namespace(held_back=held_back, checkout=self.checkout, bridge=self.bridge, model="m", model_name="EdgeIn", mistake=None,
                               typed=True, repeats=1, started="now"))

    def test_another_bridge_or_app_from_the_same_commit_is_noticed(self):
        first = self.about()
        self.assertEqual(self.about(), first)
        self.bridge.write_text("two")
        self.assertNotEqual(self.about()["bridge"], first["bridge"])
        (self.app / "main.js").write_text("two")
        self.assertNotEqual(self.about()["app"], first["app"])
        self.assertTrue(first["suite"] and first["model_name"] == "EdgeIn")

    def test_two_different_local_changes_are_told_apart(self):
        first = self.about()["version"]
        versions = {first}
        for text in ("two", "three"):
            (self.checkout / "notes").write_text(text)
            versions.add(self.about()["version"])
            self.assertIn(f"{first} with local changes ", self.about()["version"])
        self.assertEqual(len(versions), 3)

    def test_another_version_of_the_held_back_cases_is_noticed(self):
        self.assertIsNone(self.about()["held_back"])
        cases = self.checkout / "held-back.yaml"
        versions = set()
        for text in ("one", "two"):
            cases.write_text(text)
            versions.add(self.about([cases])["held_back"])
        self.assertEqual(len(versions), 2)

    def test_a_real_model_has_to_be_named(self):
        with redirect_stderr(StringIO()) as said, self.assertRaises(SystemExit):
            parse(["--typed", "--model", "http://127.0.0.1:18611"])
        self.assertIn("--model-name", said.getvalue())


class OutputTest(unittest.TestCase):
    """A new run never writes over the results of another."""

    def test_an_existing_folder_is_only_for_continuing(self):
        with tempfile.TemporaryDirectory() as folder:
            asked = ["--typed", "--output", folder]
            with redirect_stderr(StringIO()) as said, self.assertRaises(SystemExit):
                parse(asked)
            self.assertIn("already exists", said.getvalue())
            self.assertIn("--continue", said.getvalue())
            self.assertEqual(parse([*asked, "--continue"]).output, Path(folder).resolve())
            self.assertTrue(parse(["--typed", "--output", f"{folder}/new"]).output.is_dir())


if __name__ == "__main__":
    unittest.main()
