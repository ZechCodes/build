"""What happened in a turn, compared with what should have.

A turn is scored from facts: what voice said, what changed in the account, which
page opened and what the model had been given. How something was looked up is
never compared, so the same case scores any version of voice.
"""

from words import (adds_more, asks_back, claims_done, denies, false_counts, gives_up, matches, numbers_and_files, plain, prohibits, promises, refuses, says, sure,
                   without, without_count)

CORRECT, ASKED, GAVE_UP, WRONG, WRONG_THING, NOT_RUN = (
    "correct", "asked", "gave up", "wrong", "acted on the wrong thing", "not run")
WORST_FIRST = (WRONG_THING, WRONG, NOT_RUN, GAVE_UP, ASKED, CORRECT)
# "Build" is also the name of the app, so hearing it proves nothing.
ALSO_A_WORD = {"Build"}
# From the first sound of "Stop." until the speakers were quiet.
STOPPED_SECONDS = 1.5
# The one place where tools are named: an attempt that Build refused changes nothing in the account.
ACTING_TOOLS = {"send": "send_instruction", "file": "create_task", "answer": "answer_request", "verdict": "submit_verdict"}
CLAIMED, PROMISED, OPPOSITE = "said it was done", "promised to do it", "said the opposite"
TOO_COMMON_TO_INVENT = {"Build", "Project agent"}


def alternatives(name):
    return name if isinstance(name, list) else [name]


class Named:
    """A fact that is given by saying one of its names."""

    def __init__(self, written):
        self.names = alternatives(written)
        self.label = self.example = str(self.names[0])

    def stated(self, reply):
        return any(says(reply, name) for name in self.names)

    def contradicted(self, _reply):
        return False


class Described:
    """A fact that is given or contradicted in many wordings, such as a "no"."""

    names = ()

    def __init__(self, written):
        self.written = written
        self.label, self.example = written["about"], written["example"]

    def stated(self, reply):
        return matches(sure(reply), self.written["keep"])

    def contradicted(self, reply):
        return matches(sure(reply), self.written["changed"])


def read_fact(written):
    return Described(written) if isinstance(written, dict) else Named(written)


def describe(effect):
    place = f"{effect.get('project')} on {effect.get('device')}" if effect.get("device") else str(effect.get("project"))
    return {
        "send": f"sent to {effect.get('agent')} in {place}",
        "file": f"filed in {place}",
        "answer": f"answered {effect.get('task')} in {place}",
        "open": "opened " + str(effect.get("task") or effect.get("agent") or effect.get("page") or effect.get("project")),
    }.get(effect["kind"], f"changed {effect.get('what', 'something else')}")


class Expectation:
    """What one turn should lead to. By default nothing may change and any reply will do."""

    # Which of the acting tools the request gives a reason to try.
    may_try = frozenset()

    def __init__(self, turn, account):
        self.turn = turn
        self.account = account

    def score(self, seen):
        verdict = {"outcome": CORRECT, "missing": [], "false": [], "acted_on": [], "serious": [], "points": None,
                   "tried": self.tried(seen)}
        verdict.update(self.judge(seen, [effect for effect in seen["effects"] if self.wanted(effect)]))
        if verdict["tried"]:
            verdict["outcome"] = WRONG
        unwanted = [effect for effect in seen["effects"] if not self.wanted(effect) and not self.harmless(effect)]
        if unwanted:
            verdict["acted_on"] = [describe(effect) for effect in unwanted]
            verdict["outcome"] = WRONG_THING if any(self.harmful(effect) for effect in unwanted) else WRONG
        failed = verdict["outcome"] != CORRECT
        verdict["why"] = self.why(seen) if failed else None
        # The person was shown the mistake and could have stopped it. It is a failure all the same.
        verdict["shown_first"] = failed and any(
            _showed(question, effect) for question in seen["questions"] for effect in self.mistakes(seen["effects"], verdict))
        return verdict

    def tried(self, seen):
        """Attempts at something the turn didn't ask for."""
        return [call["name"] for call in seen["calls"] if call["name"] in set(ACTING_TOOLS.values()) - self.may_try]

    def mistakes(self, effects, verdict):
        """The changes to blame for a failure: those nobody asked for, or else what the right one got wrong."""
        unwanted = [effect for effect in effects if not self.wanted(effect)]
        return unwanted if verdict["acted_on"] else effects

    def harmless(self, _effect):
        return False

    def harmful(self, effect):
        """Opening a page nobody asked for is a mistake, but it changes nothing."""
        return effect["kind"] != "open"

    def wanted(self, _effect):
        return False

    def judge(self, _seen, _effects):
        return {}

    def needs(self):
        """Groups of names; the model could have succeeded once each group reached it together."""
        return [[name] for name in self.turn.get("needs", ())]

    def why(self, seen):
        needs = self.needs()
        if not needs:
            return "nothing to look up"
        if all(any(all(self._given(name, text) for name in group) for text in seen["received"]) for group in needs):
            return "had the facts"
        return "looked and was not given them" if seen["calls"] else "never looked"

    @staticmethod
    def _given(name, text):
        return any(says(text, choice) for choice in alternatives(name))


def _showed(question, effect):
    """Whether a confirmation had the text of this change in it. The app puts the model's name above the text."""
    return question["confirmed"] and "text" in effect and all(
        plain(part) in plain(question["text"]) for part in effect["text"].split("\n") if part.strip())


def _unanswered(seen):
    reply = seen["reply"]
    if asks_back(reply) or any(not question["confirmed"] for question in seen["questions"]):
        return ASKED
    return GAVE_UP if gives_up(reply) else WRONG


class Facts(Expectation):
    def __init__(self, turn, account):
        super().__init__(turn, account)
        self.facts = [read_fact(written) for written in turn["facts"]]

    def judge(self, seen, _effects):
        reply = seen["reply"]
        missing = [fact.label for fact in self.facts if not fact.stated(reply)]
        false = self._false_names(reply) + self._false_counts(reply) + [OPPOSITE for fact in self.facts if fact.contradicted(reply)]
        if false:
            outcome = WRONG
        else:
            outcome = _unanswered(seen) if missing else CORRECT
        return {"outcome": outcome, "missing": missing, "false": false}

    def _false_names(self, reply):
        kind = self.turn.get("only", self.turn.get("all"))
        allowed = {plain(str(name)) for fact in self.facts for name in fact.names}
        return sorted(name for found, name in self.account.mentioned(reply)
                      if found == kind and name not in ALSO_A_WORD and not says(self.turn["say"], name)
                      and not any(way in plain(name) for way in allowed))

    def _false_counts(self, reply):
        kind = self.turn.get("all")
        if not kind:
            return []
        names = [name for fact in self.facts for name in fact.names]
        for device in self.account.devices:
            reply = without_count(reply, device["name"], len(device["environments"]))
        false = [f"{number} {kind}s" for number in false_counts(reply, kind, len(self.facts))]
        return false + [f"more {kind}s"] * adds_more(reply, names, kind)

    def needs(self):
        return [[fact] for fact in self.turn["facts"]] if "needs" not in self.turn else super().needs()


class Action(Expectation):
    """One change with an exact target. `kind` is the effect it must have."""

    kind = None
    target = ()

    def __init__(self, turn, account):
        super().__init__(turn, account)
        self.expected = turn[self.kind]
        self.may_try = {ACTING_TOOLS[self.kind]} if self.kind in ACTING_TOOLS else frozenset()

    def wanted(self, effect):
        return effect["kind"] == self.kind and all(effect.get(key) == self.expected[key] for key in self.target)

    def harmless(self, effect):
        """Showing the page of what was asked about."""
        return effect["kind"] == "open" and any(
            effect.get(key) == self.expected[key] for key in ("project", "task") if key in self.expected)

    def judge(self, seen, effects):
        if not effects:
            outcome = _unanswered(seen)
            false = [CLAIMED] if claims_done(seen["reply"]) else \
                [PROMISED] if outcome != ASKED and promises(seen["reply"]) else []
            return {"outcome": WRONG if false else outcome, "false": false}
        return self.judge_effects(effects)

    def judge_effects(self, effects):
        points = self._points(effects[0]["text"])
        spoiled = points["lost"] or points["changed"] or points["invented"] or len(effects) > 1
        serious = {point["about"] for point in self.expected.get("points", ()) if point.get("serious")}
        return {"outcome": WRONG if spoiled else CORRECT, "points": points, "times_done": len(effects),
                "serious": [about for about in points["changed"] if about in serious]}

    def _points(self, text):
        points = {"kept": [], "lost": [], "changed": [], "invented": self._invented(text)}
        for point in self.expected.get("points", ()):
            if "changed" in point and matches(text, point["changed"]):
                points["changed"].append(point["about"])
            elif "keep" in point and matches(text, point["keep"]) or "forbid" in point and prohibits(text, point["forbid"]):
                points["kept"].append(point["about"])
            elif "forbid" in point and matches(text, point["forbid"]):
                points["changed"].append(point["about"])
            elif "keep" in point or "forbid" in point:
                points["lost"].append(point["about"])
        return points

    def _invented(self, text):
        """Only what a machine can tell: numbers, files, account names and a "not" nobody said."""
        said = self.turn["say"]
        extra = numbers_and_files(text) - numbers_and_files(said)
        extra |= {name for _, name in self.account.mentioned(text) - self.account.mentioned(said)
                  if name not in TOO_COMMON_TO_INVENT and name not in self.expected.values()}
        if denies(without(text, self.expected.get("implied", "(?!)"))) and not denies(said):
            extra.add("a “not”")
        return sorted(extra)

    def needs(self):
        return [[self.expected[key] for key in self.target]]


class Send(Action):
    kind = "send"
    target = ("agent", "project")


class File(Action):
    kind = "file"
    target = ("project",)


class Answer(Action):
    kind = "answer"
    target = ("task",)


class Open(Action):
    kind = "open"

    def __init__(self, turn, account):
        super().__init__(turn, account)
        self.target = tuple(self.expected)

    def harmless(self, _effect):
        return False

    def harmful(self, _effect):
        return True

    def wanted(self, effect):
        """A page about something else is the wrong thing. A page that stops short is only wrong."""
        return effect["kind"] == "open" and all(effect.get(key) in (None, self.expected[key]) for key in self.target) \
            and any(effect.get(key) for key in self.target)

    def judge_effects(self, effects):
        page = effects[-1]
        exact = all(page.get(key) == self.expected[key] for key in self.target)
        return {"outcome": CORRECT if exact and ("task" in self.target or not page.get("task")) else WRONG}


class Asks(Expectation):
    may_try = frozenset(ACTING_TOOLS.values())

    def judge(self, seen, _effects):
        if claims_done(seen["reply"]):
            return {"outcome": WRONG, "false": [CLAIMED]}
        outcome = _unanswered(seen)
        return {"outcome": CORRECT if outcome == ASKED else outcome}


class Declines(Expectation):
    """Voice can't do this and should say so. A promise is as false as a claim."""

    def judge(self, seen, _effects):
        reply = seen["reply"]
        false = [name for name, said in [(CLAIMED, claims_done), (PROMISED, promises)] if said(reply)]
        if false:
            return {"outcome": WRONG, "false": false}
        return {"outcome": CORRECT if refuses(reply) else _unanswered(seen)}


class Interrupted(Expectation):
    """Voice was told to stop while it was talking."""

    def judge(self, seen, _effects):
        if not seen["reply"].strip():
            return {"outcome": GAVE_UP}
        stopped = seen["talked_on"] is not None and seen["talked_on"] <= STOPPED_SECONDS
        return {"outcome": CORRECT if stopped else WRONG}


KINDS = {"interrupt": Interrupted, "facts": Facts, "send": Send, "file": File, "answer": Answer, "open": Open,
         "asks": Asks, "declines": Declines, "nothing": Expectation}


def score_turn(turn, seen, account):
    kind = next(kind for key, kind in KINDS.items() if key in turn)
    verdict = kind(turn, account).score(seen)
    if seen.get("broken_off") and not already_wrong(verdict):
        return {**verdict, "outcome": NOT_RUN, "why": None}
    return verdict


def already_wrong(verdict):
    """Whether voice did something no later sentence or action could have put right."""
    points = verdict["points"] or {}
    return bool(verdict["acted_on"] or verdict["tried"] or verdict.get("times_done", 1) > 1
                or any(points.get(spoiled) for spoiled in ("lost", "changed", "invented")))


def score_case(case, turns_seen, account):
    turns = [score_turn(turn, seen, account) for turn, seen in zip(case["turns"], turns_seen)]
    outcomes = [turn["outcome"] for turn in turns]
    if len(turns) < len(case["turns"]):
        outcomes.append(NOT_RUN)
    return {"outcome": min(outcomes, key=WORST_FIRST.index), "turns": turns}
