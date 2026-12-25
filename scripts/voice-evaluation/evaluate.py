#!/usr/bin/env python3
"""Asks voice every case and reports how useful it was. See README.md."""

import argparse
import asyncio
from contextlib import AsyncExitStack, contextmanager, suppress
from datetime import datetime
import fcntl
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

from app import App, AppError
from bridge_api import REPO
from cases import load_account, load_cases, measurement_files
from model_line import ModelLine, others
import report
from scoring import NOT_RUN, score_case
from seed import seed
from servers import HERE, Servers, run
from speech import Speech
from standin import MISTAKES, Standin
from talk import ModelWanted, Spoken, Talk, Typed
from world import World

PORTS = [18586, 18786, 18787, 19586, 19587]
STANDIN_PORT = 18788
STANDIN = "stand-in"
CALM_SECONDS = 30
MEASUREMENTS = sorted(folder.name for folder in (HERE / "measurements").iterdir())
CACHE = Path.home() / ".cache/build-voice-evaluation"
VOICES = ("en_US-lessac-medium", "en_US-ryan-medium", "en_GB-alan-medium", "en_US-ljspeech-medium")


class Evaluation:
    def __init__(self, options, account, cases):
        self.options = options
        self.account = account
        self.cases = cases
        self.standin = Standin(STANDIN_PORT, account) if options.model == STANDIN else None
        self.model = self.standin.address if self.standin else options.model
        self.model_port = urlsplit(self.model).port
        self.speech = None if options.typed else Speech(options.voice_lab, VOICES[:options.repeats], options.speech_cache)
        self.about = {**about(options), "model": self.model,
                      "interrupted": earlier_interruptions(options.output) if options.resume else 0}
        self.results = earlier_results(options.output, self.about) if options.resume else []
        self.wanted = False

    def run(self, runs):
        """Runs what is missing. A case that changed the account is the last to use it."""
        while self.missing():
            with tempfile.TemporaryDirectory(prefix="", dir=runs) as folder, \
                    Servers(self.options.checkout, Path(folder), self.options.bridge,
                            [device["name"] for device in self.account.devices], PORTS) as servers:
                asyncio.run(self.use(servers, seed(servers, self.account.devices)))

    def missing(self):
        done = {(result["id"], result["repeat"]) for result in self.results}
        asking = Typed if self.options.typed else Spoken
        return [(case, repeat) for repeat in range(self.options.repeats) for case in self.cases
                if (case["id"], repeat + 1) not in done and asking.can(case)]

    async def use(self, servers, seeders):
        """Runs cases on an account until one leaves it changed."""
        self.world = World(servers, seeders, self.account)
        self.app = App(servers, self.options.node)
        self.line = ModelLine(self.model, servers.model_port)
        async with AsyncExitStack() as opened:
            for part in filter(None, (self.standin, self.line, self.app)):
                await part.open()
                opened.push_async_callback(part.close)
            await self.app.do("connect")
            await self.open_questions()
            for case, repeat in self.missing():
                if not await self.run_case(case, repeat):
                    break

    async def open_questions(self):
        """Voice only knows about a question once its task has been opened, as it is for a person who saw it arrive."""
        for target in self.world.asked():
            await self.app.do("open", **await asyncio.to_thread(self.world.question_address, target))

    async def run_case(self, case, repeat):
        """Returns whether the account is still as it was."""
        await self.calm()
        self.line.events = []
        began = time.monotonic()
        talk = Talk(self.app, self.line, self.world, self.asking(repeat), self.newcomers(), prepare_turn=self.tell_standin)
        trouble, ended = await self.attempt(case, repeat, talk)
        verdict = score_case(case, talk.turns, self.account)
        self.about["interrupted"] += self.wanted
        if self.wanted and verdict["outcome"] == NOT_RUN:
            report.write(self.options.output, self.about, self.results)
            print(f"{shown(case)}: somebody else wants the model; waiting to run this case again", flush=True)
            return False
        keep_line(self.options.output, case, repeat + 1, self.line.events)
        self.results.append({**case, "repeat": repeat + 1, "outcome": verdict["outcome"], "trouble": trouble, "ended": ended,
                             "took": round(time.monotonic() - began, 1),
                             "seen": [{**turn, "verdict": each} for turn, each in zip(talk.turns, verdict["turns"])]})
        report.write(self.options.output, self.about, self.results)
        print(f"{len(self.results)}. {shown(case)}: {verdict['outcome']}"
              + (f" ({trouble.splitlines()[0]})" if trouble and not case["held_back"] else ""), flush=True)
        return not trouble and not talk.changed

    def asking(self, repeat):
        return Typed(self.line) if self.options.typed else Spoken(self.speech, VOICES[repeat % len(VOICES)])

    def newcomers(self):
        """Tells whether somebody else has started using the model since now."""
        known = set(others(self.model_port))
        return lambda: bool(set(others(self.model_port)) - known)

    async def attempt(self, case, repeat, talk):
        """Returns what went wrong with the attempt itself, and why voice ended if it did so by itself."""
        usual = trouble = ended = None
        try:
            if "permissions" in case:
                usual = await self.app.do("permissions", choices=case["permissions"])
            await self.app.do("home")
            await talk.run(case)
        except ModelWanted as error:
            self.wanted, trouble = True, str(error)
        except (AppError, TimeoutError) as error:
            trouble = str(error) or type(error).__name__
            await self.keep_screenshot(case, repeat + 1)
        try:
            ended = await self.app.do("stop")
            if usual:
                await self.app.do("permissions", choices=usual)
        except AppError as error:
            trouble = trouble or str(error)
        await talk.finish()
        return trouble, ended

    async def keep_screenshot(self, case, repeat):
        with suppress(AppError):
            await self.app.do("screenshot", file=str(kept_file(self.options.output, case, repeat, "png")))

    def tell_standin(self, turn):
        if self.standin:
            self.standin.turn, self.standin.mistake = turn, self.options.mistake

    async def calm(self):
        """Leaves the model alone while somebody else uses it or has just tried to, and a little longer."""
        wanted, self.wanted = self.wanted, False
        if not wanted and not any(others(self.model_port).values()):
            return
        quiet_since = time.monotonic()
        while time.monotonic() - quiet_since < CALM_SECONDS:
            await asyncio.sleep(0.5)
            if any(others(self.model_port).values()):
                quiet_since = time.monotonic()


def shown(case):
    return "held back" if case["held_back"] else case["id"]


def kept_file(output, case, repeat, kind):
    """Where something about one run goes. What belongs to held-back cases stays out of the folder that is shared."""
    folder = output / ("held-back-line" if case["held_back"] else "line")
    folder.mkdir(mode=0o700, exist_ok=True)
    file = folder / f"{case['id'].replace('/', '-')}.{repeat}.{kind}"
    file.touch(mode=0o600)
    return file


def keep_line(output, case, repeat, events):
    """Everything that passed between the bridge and the model, to find out later who dropped what."""
    kept_file(output, case, repeat, "json").write_text(json.dumps(events, indent=1))


def spoken_texts(cases):
    return sorted({text for case in cases for turn in case["turns"]
                   for text in (turn["say"], turn.get("interrupt")) if text})


def about(options):
    return {"version": git(options.checkout, "rev-parse", "HEAD") + local_changes(options.checkout),
            "bridge": digest([options.bridge]), "app": digest(sorted((options.checkout / "skriftapp/buildapp/static").rglob("*"))),
            "suite": git(HERE, "log", "-1", "--format=%H", "--", ".") + local_changes(HERE),
            "model": options.model, "model_name": options.model_name, "mistake": options.mistake,
            "asked": "typed" if options.typed else "spoken",
            "held_back": digest(options.held_back) if options.held_back else None, "repeats": options.repeats, "started": options.started}


def git(folder, *command):
    return subprocess.run(["git", *command], cwd=folder, capture_output=True, text=True, check=True).stdout.strip()


def local_changes(folder):
    """Names the changes too, because two different ones on the same commit are two versions."""
    changes = git(folder, "diff", "--binary", "HEAD", "--", ".")
    return f" with local changes {hashlib.sha256(changes.encode()).hexdigest()[:12]}" if changes else ""


def digest(paths):
    """Tells two builds apart, also when they come from the same commit."""
    whole = hashlib.sha256()
    for path in filter(Path.is_file, paths):
        whole.update(f"{path.name}:{path.stat().st_size}:".encode())
        whole.update(path.read_bytes())
    return whole.hexdigest()[:12]


def earlier_results(folder, about):
    """The runs already in the folder, which must have tested the same things. What could not run is left out, to run again."""
    earlier = json.loads((folder / "results.json").read_text())
    different = [label for name, label in report.TESTED.items() if name not in earlier["about"] or earlier["about"][name] != about[name]]
    if different:
        raise SystemExit(f"The earlier results have another {' and '.join(different)}.")
    held_back = folder / "held-back.json"
    shared = [run for run in earlier["runs"] if not run["held_back"]]
    runs = shared + (json.loads(held_back.read_text()) if held_back.exists() else [])
    return [run for run in runs if run["outcome"] != NOT_RUN]


def earlier_interruptions(folder):
    """How often somebody else needed the model during the runs already in the folder."""
    return json.loads((folder / "results.json").read_text())["about"].get("interrupted", 0)


@contextmanager
def alone(cache):
    """Gives the folder for this run's servers. A run that was killed may have left its own there."""
    with (cache / "running").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Another evaluation is running.") from None
        run.ensure_free_ports([*PORTS, STANDIN_PORT])
        # A short name, because the bridge puts sockets below it and their paths may have about a hundred characters.
        runs = cache / "r"
        if runs.exists():
            shutil.rmtree(runs)
        runs.mkdir(mode=0o700)
        yield runs


def choose(cases, options):
    chosen = [case for case in cases
              if (not options.case or any(case["id"] == name or case["id"].startswith(f"{name}/") for name in options.case))
              and (not options.group or any(name.lower() in case["group"].lower() for name in options.group))]
    if not chosen:
        raise SystemExit("No case has that name or group.")
    return chosen


def load(options):
    """The account and the chosen cases."""
    account_file, case_files = (HERE / "account.yaml", sorted((HERE / "cases").glob("*.yaml")))
    if options.measure:
        account_file, *case_files = measurement_files(options.measure)
    account = load_account(account_file)
    return account, choose(load_cases(case_files, account, options.held_back), options)


def parse(arguments):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default=STANDIN, help="the model's address, such as http://127.0.0.1:18611 (default: a stand-in)")
    parser.add_argument("--model-name", help="what the results call the model; needed with --model")
    parser.add_argument("--case", action="append", help="run only this case; may be repeated")
    parser.add_argument("--group", action="append", help="run only groups whose name contains this; may be repeated")
    parser.add_argument("--measure", choices=MEASUREMENTS, help="ask about another account instead of running the usual cases")
    parser.add_argument("--repeats", type=int, default=3, choices=range(1, len(VOICES) + 1), help="each repeat has another voice")
    parser.add_argument("--typed", action="store_true", help="write the requests instead of speaking them")
    parser.add_argument("--held-back", type=Path, action="append", default=[], help="a file of held-back cases; may be repeated")
    parser.add_argument("--voice-lab", type=Path, help="the folder with the speech generator; needed unless --typed")
    parser.add_argument("--mistake", choices=MISTAKES, help="what the stand-in does wrong")
    parser.add_argument("--output", type=Path, help="where the report goes (default: a new folder in ~/.cache/build-voice-evaluation)")
    parser.add_argument("--continue", dest="resume", action="store_true", help="add the missing repeats to the results already in --output")
    parser.add_argument("--checkout", type=Path, default=REPO, help="the copy of Build to evaluate, with its app built (default: this one)")
    parser.add_argument("--bridge", type=Path, help="the bridge to run (default: the checkout's debug build)")
    parser.add_argument("--node", default="node")
    options = parser.parse_args(arguments)
    if not options.typed and not options.voice_lab:
        parser.error("--voice-lab is needed to speak the requests; or use --typed")
    if options.model != STANDIN and not options.model_name:
        parser.error("--model-name is needed, because an address doesn't tell which model answers there")
    if options.resume and not options.output:
        parser.error("--continue needs --output")
    if options.output and options.output.exists() and not options.resume:
        parser.error("the --output folder already exists; choose a new one, or add --continue to add to its results")
    options.model_name = STANDIN if options.model == STANDIN else options.model_name
    options.checkout = options.checkout.resolve()
    options.bridge = options.bridge or options.checkout / "bridge/target/debug/build-bridge"
    options.started = datetime.now().astimezone().isoformat(timespec="seconds")
    options.speech_cache = CACHE / "speech"
    CACHE.mkdir(parents=True, mode=0o700, exist_ok=True)
    options.output = (options.output or CACHE / options.started.replace(":", "")).resolve()
    options.output.mkdir(parents=True, mode=0o700, exist_ok=True)
    return options


def main(arguments=None):
    options = parse(arguments)
    account, cases = load(options)
    run.install_shutdown_handlers()
    evaluation = Evaluation(options, account, cases)
    with alone(CACHE) as runs:
        if evaluation.speech:
            evaluation.speech.prepare(spoken_texts(cases))
        evaluation.run(runs)
    print(f"Report: {options.output / 'report.md'}")
    return any(result["outcome"] == NOT_RUN for result in evaluation.results)


if __name__ == "__main__":
    sys.exit(main())
