#!/usr/bin/env python3
"""Asks voice every case and reports how useful it was. See README.md."""

import argparse
import asyncio
from datetime import datetime
import json
from pathlib import Path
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
# Short, because the bridge puts sockets below it and their paths may have about a hundred characters.
CACHE = Path.home() / ".cache/build-voice-evaluation"
VOICES = ("en_US-lessac-medium", "en_US-ryan-medium", "en_GB-alan-medium", "en_US-ljspeech-medium")


class Evaluation:
    def __init__(self, options, account, cases, servers, seeders):
        self.options = options
        self.account = account
        self.cases = cases
        self.world = World(servers, seeders, account)
        self.app = App(servers, options.node)
        self.standin = Standin(STANDIN_PORT, account) if options.model == STANDIN else None
        self.model = self.standin.address if self.standin else options.model
        self.model_port = urlsplit(self.model).port
        self.line = ModelLine(self.model, servers.model_port)
        self.speech = None if options.typed else Speech(options.voice_lab, VOICES[:options.repeats], options.speech_cache)
        self.about = about(options)
        self.results = earlier_results(options.output, self.about) if options.resume else []

    async def run(self):
        if self.speech:
            await asyncio.to_thread(self.speech.prepare, spoken_texts(self.cases))
        if self.standin:
            await self.standin.open()
        await self.line.open()
        await self.app.open()
        try:
            await self.app.do("connect")
            await self.open_questions(self.world.asked())
            for case, repeat in self.missing():
                await self.run_case(case, repeat)
        finally:
            await self.app.close()
            await self.line.close()
            if self.standin:
                await self.standin.close()

    def missing(self):
        done = {(result["id"], result["repeat"]) for result in self.results}
        return [(case, repeat) for repeat in range(self.options.repeats) for case in self.cases if (case["id"], repeat + 1) not in done]

    async def open_questions(self, targets):
        """Voice only knows about a question once its task has been opened, as it is for a person who saw it arrive."""
        for target in targets:
            await self.app.do("open", **await asyncio.to_thread(self.world.question_address, target))

    async def run_case(self, case, repeat):
        asking = Spoken(self.speech, VOICES[repeat % len(VOICES)]) if self.speech else Typed(self.line)
        if not asking.can(case):
            return
        wanted = False
        while True:
            await self.calm(wanted)
            self.line.events = []
            began = time.monotonic()
            try:
                seen, trouble, ended = await self.attempt(case, asking)
            except ModelWanted:
                print(f"{shown(case)}: somebody else wants the model; waiting to run this case again", flush=True)
                wanted = True
                continue
            break
        keep_line(self.options.output, case, repeat + 1, self.line.events)
        verdict = score_case(case, seen, self.account)
        self.results.append({**case, "repeat": repeat + 1, "outcome": verdict["outcome"], "trouble": trouble, "ended": ended,
                             "took": round(time.monotonic() - began, 1),
                             "seen": [{**turn, "verdict": each} for turn, each in zip(seen, verdict["turns"])]})
        self.save()
        print(f"{len(self.results)}. {shown(case)}: {verdict['outcome']}"
              + (f" ({trouble.splitlines()[0]})" if trouble and not case["held_back"] else ""), flush=True)

    async def attempt(self, case, asking):
        known = set(others(self.model_port))
        talk = Talk(self.app, self.line, self.world, asking,
                    wanted_elsewhere=lambda: bool(set(others(self.model_port)) - known), prepare_turn=self.tell_standin)
        usual = await self.app.do("permissions", choices=case["permissions"]) if "permissions" in case else None
        try:
            await self.app.do("home")
            seen, trouble = await talk.run(case), None
        except (AppError, TimeoutError) as error:
            await self.app.do("screenshot", file=str(self.options.output / "trouble.png"))
            seen, trouble = [], str(error)
        finally:
            ended = await self.app.do("stop")
            if usual:
                await self.app.do("permissions", choices=usual)
            await self.open_questions(await self.world.undo(talk.effects))
        return seen, trouble, ended

    def tell_standin(self, turn):
        if self.standin:
            self.standin.turn, self.standin.mistake = turn, self.options.mistake

    async def calm(self, wanted):
        """Leaves the model alone while somebody else uses it or has just tried to, and a little longer."""
        if not wanted and not any(others(self.model_port).values()):
            return
        quiet_since = time.monotonic()
        while time.monotonic() - quiet_since < CALM_SECONDS:
            await asyncio.sleep(0.5)
            if any(others(self.model_port).values()):
                quiet_since = time.monotonic()

    def save(self):
        report.write(self.options.output, self.about, self.results)


def shown(case):
    return "held back" if case["held_back"] else case["id"]


def keep_line(output, case, repeat, events):
    """Everything that passed between the bridge and the model, to find out later who dropped what."""
    folder = output / ("held-back-line" if case["held_back"] else "line")
    folder.mkdir(mode=0o700, exist_ok=True)
    file = folder / f"{case['id'].replace('/', '-')}.{repeat}.json"
    file.touch(mode=0o600)
    file.write_text(json.dumps(events, indent=1))


def spoken_texts(cases):
    return sorted({text for case in cases for turn in case["turns"]
                   for text in (turn["say"], turn.get("interrupt")) if text})


def about(options):
    def git(*command):
        return subprocess.run(["git", *command], cwd=options.checkout, capture_output=True, text=True, check=True).stdout.strip()

    changed = " with local changes" if git("status", "--porcelain", "--untracked-files=no") else ""
    return {"version": git("rev-parse", "HEAD") + changed, "model": options.model, "mistake": options.mistake,
            "asked": "typed" if options.typed else "spoken", "repeats": options.repeats, "started": options.started}


def earlier_results(folder, about):
    """The runs already in the folder, which must be of the same version and model."""
    earlier = json.loads((folder / "results.json").read_text())
    different = [name for name in ("version", "model", "mistake", "asked") if earlier["about"][name] != about[name]]
    if different:
        raise SystemExit(f"The earlier results have another {' and '.join(different)}.")
    held_back = folder / "held-back.json"
    shared = [run for run in earlier["runs"] if not run["held_back"]]
    return shared + (json.loads(held_back.read_text()) if held_back.exists() else [])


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
    if options.resume and not options.output:
        parser.error("--continue needs --output")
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
    run.ensure_free_ports([*PORTS, STANDIN_PORT])
    with tempfile.TemporaryDirectory(prefix="r-", dir=CACHE) as folder, \
            Servers(options.checkout, Path(folder), options.bridge, [device["name"] for device in account.devices], PORTS) as servers:
        evaluation = Evaluation(options, account, cases, servers, seed(servers, account.devices))
        asyncio.run(evaluation.run())
    print(f"Report: {options.output / 'report.md'}")
    return any(result["outcome"] == NOT_RUN for result in evaluation.results)


if __name__ == "__main__":
    sys.exit(main())
