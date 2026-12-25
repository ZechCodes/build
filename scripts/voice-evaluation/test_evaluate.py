"""python -m unittest test_evaluate"""

from argparse import Namespace
import json
from pathlib import Path
import tempfile
import time
import unittest

from app import AppError
import evaluate
from evaluate import Evaluation, choose, earlier_results, keep_line, spoken_texts
import report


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


class ContinueTest(unittest.IsolatedAsyncioTestCase):
    ABOUT = {"version": "abc", "model": "real", "mistake": None, "asked": "spoken", "repeats": 1, "started": "earlier"}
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
        for difference in ({"version": "def"}, {"model": "stand-in"}, {"asked": "typed"}, {"mistake": "silent"}):
            with self.subTest(difference), self.assertRaises(SystemExit):
                earlier_results(self.output, {**self.ABOUT, **difference})

    async def test_only_runs_what_is_missing(self):
        evaluation = object.__new__(Evaluation)
        evaluation.options = Namespace(repeats=2)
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
        await self.evaluation.calm(wanted)
        return time.monotonic() - began

    async def test_starts_at_once_when_nobody_uses_the_model(self):
        self.assertLess(await self.waited(wanted=False), 0.3)

    async def test_waits_until_the_other_conversation_has_been_over_for_a_while(self):
        self.busy_until = time.monotonic() + 0.8
        self.assertGreaterEqual(await self.waited(wanted=False), 1.2)

    async def test_waits_after_somebody_was_turned_away(self):
        self.assertGreaterEqual(await self.waited(wanted=True), 0.6)


class AttemptTest(unittest.IsolatedAsyncioTestCase):
    async def attempted(self, seen):
        class App:
            async def do(self, command, **_details):
                return "Voice ended." if command == "stop" else None

        class World:
            async def undo(self, _effects):
                return []

        class Talk:
            effects = ()

            def __init__(self, *_parts, **_options):
                pass

            async def run(self, _case):
                if isinstance(seen, Exception):
                    raise seen
                return seen

        for name, value in {"Talk": Talk, "others": lambda _port: {}}.items():
            self.addCleanup(setattr, evaluate, name, getattr(evaluate, name))
            setattr(evaluate, name, value)
        evaluation = object.__new__(Evaluation)
        evaluation.app, evaluation.world, evaluation.line, evaluation.model_port = App(), World(), None, 1
        evaluation.options = Namespace(output=Path("/nowhere"))
        return await evaluation.attempt(case("devices"), None)

    async def test_keeps_what_was_seen_when_voice_ended_by_itself_afterwards(self):
        self.assertEqual(await self.attempted(["a turn"]), (["a turn"], None, "Voice ended."))

    async def test_a_case_that_could_not_run_says_why(self):
        self.assertEqual(await self.attempted(AppError("start: no")), ([], "start: no", "Voice ended."))


if __name__ == "__main__":
    unittest.main()
