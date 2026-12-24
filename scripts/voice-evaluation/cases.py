"""The made-up account and the cases asked about it, read from YAML and checked."""

import re

import yaml

from words import plain

ACTIONS = ("send", "file", "answer", "open")
OUTCOMES = ("facts", *ACTIONS, "asks", "declines", "nothing")
TURN_KEYS = {"say", "only", "needs", "show", "show_after_speech", "interrupt", *OUTCOMES}
CASE_KEYS = {"id", "turns", "show", "permissions"}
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
        agents = {space["agent"] for space in project.get("workspaces", ()) if "agent" in space}
        if project.get("project_agent"):
            agents.add("Project agent")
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
    return Account(yaml.safe_load(path.read_text())["devices"])


def load_cases(paths, account, held_back=()):
    """Every case, one per wording. Cases from `held_back` files are marked so reports can leave them out."""
    cases = []
    for path in [*paths, *held_back]:
        for document in yaml.safe_load_all(path.read_text()):
            for case in document["cases"]:
                _check_shape(case)
                account.check(case)
                cases += _wordings({**case, "group": document["group"], "held_back": path in held_back})
    ids = [case["id"] for case in cases]
    repeated = {name for name in ids if ids.count(name) > 1}
    if repeated:
        raise ValueError(f"case names used twice: {sorted(repeated)}")
    return cases


def _check_shape(case):
    unknown = [set(case) - CASE_KEYS, set(case.get("permissions", ())) - PERMISSIONS,
               *(set(turn) - TURN_KEYS for turn in case["turns"])]
    if any(unknown):
        raise ValueError(f"{case.get('id')}: unknown settings {sorted(set().union(*unknown))}")
    for turn in case["turns"]:
        if sum(key in turn for key in OUTCOMES) != 1:
            raise ValueError(f"{case['id']}: a turn needs exactly one of {', '.join(OUTCOMES)}")


def _wordings(case):
    first, *rest = case["turns"]
    wordings = first["say"] if isinstance(first["say"], list) else [first["say"]]
    for number, say in enumerate(wordings, start=1):
        name = case["id"] if len(wordings) == 1 else f"{case['id']}/{number}"
        yield {**case, "id": name, "turns": [{**first, "say": say}, *rest]}
