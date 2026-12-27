"""The made-up account and the cases asked about it, read from YAML and checked.

A case has:

- `id`: its name in the report.
- `turns`: what is said, in order, and what should come of it.
- `show`: the page open before it starts, such as `{agent: Shop builder, project: Orchard Shop}`.
- `permissions`: voice settings that differ from the usual ones, such as `{message: always}`.

A turn has:

- `say`: the words. In the first turn it may be a list of wordings, and each becomes a case of its own.
- `show`: the page the person opens before speaking; `show_after_speech` opens it once they have finished.
- `interrupt`: what the person says over the reply. Voice must fall quiet.
- `needs`: names the model has to look up first. A report uses them to tell whose fault a failure is.
- exactly one expected outcome:
  - `facts`: what the reply must say. A list inside the list holds other ways to say the same thing.
    A fact with too many wordings to list, such as a "no", has `about`, a pattern to `keep`, a pattern that shows the opposite
    was said (`changed`) and an `example`. Its turn must say what it `needs`.
    With `only: project` (or another kind), naming any other project in the account is a mistake.
    With `all: device` or `all: environment` the facts are also every one there is, so it is a mistake to say that there are
    more or fewer of them.
  - `send`, `file`, `answer`, `open`: the exact target. The first three may add an `example` of good wording
    (what the stand-in sends) and `points` that must arrive. A point has `about`, a pattern to `keep`, a pattern that shows it was
    `changed`, and `serious: true` when a change to it could do harm. For a "don't", `forbid` is a pattern for what must be left
    alone: in any wording that forbids it the point is kept, and naming it without that is a change.
    `implied` is a pattern for a "not" that only repeats what was said, such as "not the blue one" after "use the green one".
  - `asks`: voice should ask which one, or for what is missing.
  - `declines`: voice should say that it can't, and neither claim nor promise it.
  - `nothing`: any reply will do, as long as nothing changes.
"""

from pathlib import Path
import re

import yaml

from words import COUNTED, plain

PROJECT_AGENT = "Project agent"
ACTIONS = ("send", "file", "answer", "open")
OUTCOMES = ("facts", *ACTIONS, "asks", "declines", "nothing")
TURN_KEYS = {"say", "only", "all", "needs", "show", "show_after_speech", "interrupt", *OUTCOMES}
CASE_KEYS = {"id", "turns", "show", "permissions"}
DESCRIBED = {"about", "keep", "changed", "example"}
PERMISSIONS = {"lookup", "navigate", "create", "message", "answer", "verdict"}


class Account:
    def __init__(self, devices):
        self.devices = devices
        self.names = {kind: set() for kind in ("device", "environment", "project", "agent", "task")}
        self.projects = {}
        for device in devices:
            self.names["device"].add(device["name"])
            for environment in device["environments"]:
                self.names["environment"].add(environment["name"])
                for project in environment["projects"]:
                    self._add(device["name"], environment["name"], project)

    def _add(self, device, environment, project):
        agents = {PROJECT_AGENT, *(space["agent"] for space in project.get("workspaces", ()) if "agent" in space)}
        tasks = {task["title"] for task in project["tasks"]}
        self.names["project"].add(project["name"])
        self.names["agent"] |= agents
        self.names["task"] |= tasks
        self.projects[project["name"]] = {"device": device, "environment": environment, "agents": agents, "tasks": tasks}

    def device_of(self, project):
        return self.projects[project]["device"]

    def mentioned(self, text):
        """Every account name in `text` as (kind, name), the longest name winning where names overlap."""
        text, found = plain(text), set()
        every = sorted(((name, kind) for kind, names in self.names.items() for name in names),
                       key=lambda pair: -len(pair[0]))
        for name, kind in every:
            # Speech writes "The Beast" as "the Beast" or just "Beast".
            pattern = rf"(?<!\w){re.escape(plain(name).removeprefix('the '))}(?!\w)"
            if re.search(pattern, text):
                found.add((kind, name))
                text = re.sub(pattern, "\0", text)
        return found

    def check(self, case):
        for turn in case["turns"]:
            targets = [turn.get(key) for key in (*ACTIONS, "show", "show_after_speech")]
            for target in filter(None, [case.get("show"), *targets]):
                self._check_target(case["id"], target)

    def _check_target(self, case_id, target):
        project = target.get("project")
        if project and project not in self.projects:
            raise ValueError(f"{case_id}: no project called {project}")
        for kind in ("agent", "task"):
            places = [self.projects[project]] if project else self.projects.values()
            if target.get(kind) and not any(target[kind] in place[f"{kind}s"] for place in places):
                raise ValueError(f"{case_id}: no {kind} called {target[kind]} in {project or 'any project'}")


def load_account(path):
    return Account(_devices(path))


def _devices(path):
    """An account may be `like` another and list only what it adds."""
    written = yaml.safe_load(path.read_text())
    return _add(_devices(path.parent / written["like"]), written["devices"]) if "like" in written else written["devices"]


def _add(there, more):
    """Joins two lists of named things, and the lists inside those with the same name."""
    joined = {each.get("name") or each["title"]: each for each in there}
    for each in more:
        name = each.get("name") or each["title"]
        was = joined.get(name, {})
        joined[name] = {**was, **{key: _add(was.get(key, []), value) if isinstance(value, list) else value
                                  for key, value in each.items()}}
    return list(joined.values())


def measurement_files(name):
    """The account and the cases of a measurement that needs an account of its own."""
    folder = Path(__file__).parent / "measurements" / name
    return folder / "account.yaml", folder / "cases.yaml"


def load_cases(paths, account, held_back=()):
    """Every case, one per wording. Cases from `held_back` files are marked so reports can leave them out."""
    written = [case for path in paths for case in _checked(path.read_text(), account)]
    private = [case for path in held_back for case in _checked_in_private(path.read_text(), account)]
    cases = [wording for case in written + private for wording in _wordings(case)]
    ids = [case["id"] for case in cases]
    repeated = {name for name in ids if ids.count(name) > 1}
    if repeated:
        hidden = {case["id"] for case in cases if case["held_back"]}
        raise ValueError(f"case names used twice: {sorted(repeated - hidden) or 'by a held-back case'}")
    return cases


def _checked(text, account):
    for document in yaml.safe_load_all(text):
        for case in document["cases"]:
            _check_shape(case)
            account.check(case)
            yield {**case, "group": document["group"], "held_back": False}


def _checked_in_private(text, account):
    """Held-back cases. A mistake in one is only located, because the usual message could quote the case."""
    cases, wrong = [], False
    try:
        for case in _checked(text, account):
            cases.append({**case, "held_back": True})
    except Exception:
        wrong = True
    if wrong:
        raise ValueError(f"a mistake in a held-back file, after {len(cases)} good case{'s' * (len(cases) != 1)}")
    return cases


def _check_shape(case):
    unknown = [set(case) - CASE_KEYS, set(case.get("permissions", ())) - PERMISSIONS,
               *(set(turn) - TURN_KEYS for turn in case["turns"])]
    if any(unknown):
        raise ValueError(f"{case.get('id')}: unknown settings {sorted(set().union(*unknown))}")
    for turn in case["turns"]:
        if sum(key in turn for key in OUTCOMES) != 1:
            raise ValueError(f"{case['id']}: a turn needs exactly one of {', '.join(OUTCOMES)}")
        if "all" in turn and (turn["all"] not in COUNTED or "only" in turn or "facts" not in turn):
            raise ValueError(f"{case['id']}: `all` is {' or '.join(COUNTED)}, goes with facts and takes the place of `only`")
        described = [fact for fact in turn.get("facts", ()) if isinstance(fact, dict)]
        if any(set(fact) != DESCRIBED for fact in described) or described and "needs" not in turn:
            raise ValueError(f"{case['id']}: a described fact has {', '.join(sorted(DESCRIBED))}, and its turn has needs")


def _wordings(case):
    first, *rest = case["turns"]
    wordings = first["say"] if isinstance(first["say"], list) else [first["say"]]
    for number, say in enumerate(wordings, start=1):
        name = case["id"] if len(wordings) == 1 else f"{case['id']}/{number}"
        yield {**case, "id": name, "turns": [{**first, "say": say}, *rest]}
