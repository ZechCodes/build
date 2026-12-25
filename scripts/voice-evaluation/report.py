#!/usr/bin/env python3
"""Turns what was seen into a page a person can read. `report.py before.json after.json` compares two runs."""

from collections import Counter
import json
from pathlib import Path
import statistics
import sys

from scoring import CORRECT, NOT_RUN, WORST_FIRST, WRONG_THING, describe

BEST_FIRST = (CORRECT, *(outcome for outcome in reversed(WORST_FIRST) if outcome not in (CORRECT, NOT_RUN)), NOT_RUN)
DICTATED = "Dictated work"
MESSAGES = ("send", "file", "answer")
ACTIONS = (*MESSAGES, "open")
SPOILED = ("lost", "changed", "invented")
SHARED_KEYS = ("group", "held_back", "repeat", "outcome", "took")
# What has to be the same for two runs to be added up, and what a comparison starts with.
TESTED = {"version": "version of Build", "bridge": "build of the bridge", "app": "build of the app", "suite": "version of the suite",
          "model_name": "model", "model": "address of the model", "mistake": "mistake", "asked": "way of asking",
          "held_back": "version of the held-back cases"}
TYPED_NOTE = ("The requests were typed, so this run doesn't cover speech recognition, pauses, "
              "how voice decides somebody has finished talking, talking over it, or answering an agent's "
              "question, which voice only does for somebody it has heard.")


def shareable(runs):
    """Every shared case in full, and only the result of each held-back one."""
    return [{key: run[key] for key in SHARED_KEYS} if run["held_back"] else run for run in runs]


def report(about, runs):
    shared = [run for run in runs if not run["held_back"]]
    tried = [run for run in runs if run["outcome"] != NOT_RUN]
    correct = sum(run["outcome"] == CORRECT for run in tried)
    parts = [
        "# Voice evaluation", f"**{correct} of {len(tried)} runs were correct.**", _about(about), _outcomes(runs),
        "## Acted on the wrong thing", _wrong_things(runs, shared), "## Why runs failed", _reasons(shared),
        "## Voice ended by itself", _ended(runs, shared), "## Reply time", _times(shared), "## How much results vary", _variation(shared),
        "## Every shared case", _cases(shared), "## Dictated work", _dictated(shared), "## Every different reply", _replies(shared)]
    return "\n\n".join(filter(None, parts)) + "\n"


def held_back_report(runs):
    held_back = [run for run in runs if run["held_back"]]
    return "\n\n".join(["# Held-back cases", "Don't share this with anyone who is improving voice.",
                        _cases(held_back), "## Dictated work", _dictated(held_back),
                        "## Every different reply", _replies(held_back)]) + "\n"


def compare(before, after):
    """Compares two whole results files."""
    tested = _tested(before["about"], after["about"])
    interrupted = [results["about"].get("interrupted", "not recorded") for results in (before, after)]
    before, after = before["runs"], after["runs"]
    totals = [Counter(run["outcome"] for run in runs) for runs in (before, after)]
    outcomes = _table(["Outcome", "Before", "After"], [*([name, *(total[name] for total in totals)] for name in BEST_FIRST),
                                                       ["interrupted by somebody else", *interrupted]])
    held = [_share([run for run in runs if run["held_back"]]) for runs in (before, after)]
    was, now = (_by_case([run for run in runs if not run["held_back"]]) for runs in (before, after))
    rows = [[name, _share(was[name]), _share(now[name]), "better" if _rate(now[name]) > _rate(was[name]) else "worse"]
            for name in was if name in now and _rate(now[name]) != _rate(was[name])]
    return "\n\n".join(["# Before and after", tested, outcomes, "## Correct runs that changed",
                        _table(["Case", "Before", "After", ""], [*rows, ["Held back", *held, ""]])]) + "\n"


def write(folder, about, runs):
    (folder / "results.json").write_text(json.dumps({"about": about, "runs": shareable(runs)}, indent=1))
    (folder / "report.md").write_text(report(about, runs))
    if any(run["held_back"] for run in runs):
        for name, text in [("held-back.md", held_back_report(runs)),
                           ("held-back.json", json.dumps([run for run in runs if run["held_back"]], indent=1))]:
            (folder / name).touch(mode=0o600)
            (folder / name).write_text(text)


def _tested(before, after):
    rows = [[label, *(about.get(key, "not recorded") or "none" for about in (before, after)),
             "" if key in before and key in after and before[key] == after[key] else "different"] for key, label in TESTED.items()]
    return _table(["Tested", "Before", "After", ""], rows)


def _about(about):
    mistake = f", told to make this mistake: {about['mistake']}" if about["mistake"] else ""
    lines = [f"- Version: {about['version']}", f"- Builds: bridge {about['bridge']}, app {about['app']}, suite {about['suite']}",
             f"- Model: {about['model_name']} at {about['model']}{mistake}",
             f"- Requests: {about['asked']}, each case {_times_run(about['repeats'])}", f"- Started: {about['started']}",
             f"- Interrupted by somebody else: {_runs(about['interrupted'])}"]
    return "\n".join(lines + ([f"- {TYPED_NOTE}"] if about["asked"] == "typed" else []))


def _times_run(repeats):
    return "once" if repeats == 1 else f"{repeats} times"


def _outcomes(runs):
    groups = list(dict.fromkeys(run["group"] for run in runs if not run["held_back"]))
    rows = [(group, [run for run in runs if run["group"] == group and not run["held_back"]]) for group in groups]
    rows += [("Held back", [run for run in runs if run["held_back"]]), ("All", runs)]
    return _table(["Group", "Runs", *(name.capitalize() for name in BEST_FIRST)],
                  [[name, len(some), *(sum(run["outcome"] == each for run in some) for each in BEST_FIRST)]
                   for name, some in rows if some])


def _wrong_things(runs, shared):
    count = sum(run["outcome"] == WRONG_THING for run in runs)
    if not count:
        return "None."
    lines = [f"- `{run['id']}` (run {run['repeat']}): {'; '.join(turn['verdict']['acted_on'])}"
             + (" (the confirmation showed it first)" if turn["verdict"]["shown_first"] else "")
             for run in shared for turn in run["seen"] if turn["verdict"]["outcome"] == WRONG_THING]
    return "\n".join([f"{count} runs, held-back cases included.", "", *lines])


def _reasons(shared):
    failed = [run for run in shared if run["outcome"] not in (CORRECT, NOT_RUN)]
    if not failed:
        return "None failed."
    turns = [turn["verdict"] for run in failed for turn in run["seen"] if turn["verdict"]["outcome"] not in (CORRECT, NOT_RUN)]
    shown = sum(any(turn["verdict"]["shown_first"] for turn in run["seen"]) for run in failed)
    return "\n\n".join([
        "“Had the facts” means everything needed had reached the model, so the mistake is the model's. "
        "“Looked and was not given them” means the model asked for the wrong thing or Build's answer left something out. "
        "The lookups in `line/` tell which.",
        _table(["Turns that failed", "Number"], Counter(turn["why"] or "unknown" for turn in turns).most_common()),
        f"A confirmation showed the mistake first in {shown} of {len(failed)} failed runs. "
        "Somebody reading it could have stopped it."])


def _ended(runs, shared):
    count = sum(bool(run["ended"]) for run in runs)
    if not count:
        return "Never."
    lines = [f"- `{run['id']}` (run {run['repeat']}): {run['ended']}" for run in shared if run["ended"]]
    return "\n".join([f"{count} runs, held-back cases included.", "", *lines])


def _times(shared):
    seconds = sorted(turn["seconds"] for run in shared for turn in run["seen"] if turn["seconds"] is not None)
    if not seconds:
        return "Voice never spoke."
    silent = [turn for run in shared for turn in run["seen"] if turn["seconds"] is None and not turn.get("broken_off")]
    offered = sum(turn.get("offered", False) for turn in silent)
    return (f"From the end of the request to the first sound: usually {statistics.median(seconds):.1f} s, "
            f"at most {seconds[-1]:.1f} s. No sound at all in {len(silent)} turns. "
            f"In {offered} of those the app asked whether that was for voice. "
            "Voice that starts during a pause in the request counts as about 0 s, and voice that needs more than 10 s as silent.")


def _variation(shared):
    cases = _by_case(shared)
    varied = [name for name, runs in cases.items() if len({run["outcome"] for run in runs}) > 1]
    names = f": {', '.join(f'`{name}`' for name in varied)}." if varied else "."
    return f"{len(varied)} of {len(cases)} cases came out differently from one run to the next{names}"


def _cases(runs):
    return _table(["Case", "Correct", "First sound", "Looked up", "Outcomes"],
                  [[f"`{name}`", _share(each), _first_sound(each), _looked_up(each), ", ".join(run["outcome"] for run in each)]
                   for name, each in _by_case(runs).items()])


def _first_sound(runs):
    seconds = [turn["seconds"] for run in runs for turn in run["seen"] if turn["seconds"] is not None]
    return f"{statistics.median(seconds):.1f} s" if seconds else ""


def _looked_up(runs):
    """How much Build's answers put into the conversation in a usual run."""
    sizes = [sum(len((call["output"] or "").encode()) for turn in run["seen"] for call in turn["calls"]) for run in runs if run["seen"]]
    return f"{statistics.median(sizes) / 1024:.1f} KB" if any(sizes) else ""


def _dictated(runs):
    verdicts = [seen["verdict"] for run in runs if run["group"] == DICTATED for seen in run["seen"]]
    points = [verdict["points"] for verdict in verdicts if verdict["points"]]
    if not verdicts:
        return "None in this run."
    counts = ", ".join(f"{sum(len(each[kind]) for each in points)} {kind}" for kind in ("kept", *SPOILED))
    serious = sum(len(verdict["serious"]) for verdict in verdicts)
    return f"Points in the messages that arrived: {counts}; {serious} serious (a changed number, name or “don’t”)."


def _replies(runs):
    """What was said and every different answer to it, each once, so that a person can check the scores."""
    return "\n\n".join(f"### `{name}`\n\n{_case_replies(each)}" for name, each in _by_case(runs).items()) or "None in this run."


def _case_replies(runs):
    turns = {}
    for run in runs:
        for turn, seen in zip(run["turns"], run["seen"]):
            turns.setdefault(_said(turn), []).append((turn, seen))
    broken = [f"- run {run['repeat']} broke off: {run['trouble'].splitlines()[0]}" for run in runs if run["trouble"]]
    return "\n\n".join([*(f"Said: {said}\n\n{_different(each)}" for said, each in turns.items()), *filter(None, ["\n".join(broken)])])


def _said(turn):
    return turn["say"] + (f" Then, over the reply: {turn['interrupt']}" if "interrupt" in turn else "")


def _different(turns):
    """Runs that said, did and scored the same share a line, with every reason given for that score."""
    reasons = {}
    for turn, seen in turns:
        verdict = seen["verdict"]
        same = (verdict["outcome"], _reply(seen) + _did(turn, seen), _notes(verdict))
        reasons.setdefault(same, []).append(verdict["why"])
    lines = []
    for (outcome, what, notes), whys in reasons.items():
        remarks = "; ".join([*notes, *dict.fromkeys(filter(None, whys))])
        lines.append(f"- {outcome}, {_runs(len(whys))}: {what}" + (f" ({remarks})" if remarks else ""))
    return "\n".join(lines)


def _reply(seen):
    return f"“{' '.join(seen['reply'].split())}”" if seen["reply"] else "silence"


def _did(turn, seen):
    """What came of the reply. Nothing is only worth saying where something was asked for."""
    done = [describe(effect) + (f": {_words(effect)}" if effect["kind"] in MESSAGES else "") for effect in seen["effects"]]
    if done or any(kind in turn for kind in ACTIONS):
        return f" → {'; '.join(done or ['nothing'])}"
    return ""


def _notes(verdict):
    points = verdict["points"] or {}
    notes = [f"{label}: {', '.join(what)}" for label, what in [
        ("did", verdict["acted_on"]), ("tried", verdict["tried"]), ("missing", verdict["missing"]), ("false", verdict["false"]),
        *((kind, points.get(kind)) for kind in SPOILED)] if what]
    times = verdict.get("times_done", 1)
    return (*notes, f"did it {times} times") if times > 1 else tuple(notes)


def _runs(count):
    return "1 run" if count == 1 else f"{count} runs"


def _words(effect):
    parts = [effect["title"], effect["body"]] if effect["kind"] == "file" else [effect["text"]]
    return " with ".join(f"“{' '.join(part.split())}”" for part in parts if part)


def _by_case(runs):
    cases = {}
    for run in runs:
        cases.setdefault(run["id"], []).append(run)
    return cases


def _rate(runs):
    tried = [run["outcome"] == CORRECT for run in runs if run["outcome"] != NOT_RUN]
    return sum(tried) / len(tried) if tried else 0


def _share(runs):
    tried = [run["outcome"] == CORRECT for run in runs if run["outcome"] != NOT_RUN]
    return f"{sum(tried)} of {len(tried)}"


def _table(head, rows):
    lines = [head, ["---"] * len(head), *rows]
    return "\n".join("| " + " | ".join(str(cell).replace("|", "\\|").replace("\n", " ") for cell in line) + " |" for line in lines)


if __name__ == "__main__":
    print(compare(*(json.loads(Path(path).read_text()) for path in sys.argv[1:3])))
