"""Another status for one task or for all that fit: "Close this task", "Move everything in Pear's backlog to done".

The user's own words say which tasks, never Dory's: it leaves out an "in review", and then tasks are closed that nobody meant. If the words
have one meaning by `status_grammar`, that is done at once. If they lack something or have more than one, voice asks, and the answer completes
it. Words that were put right, because they may have been misheard, are only good for a question. Anything else changes nothing.
"""
import asyncio, re
from typing import NamedTuple

import status_grammar as G
import status_told as T
import status_words as S
import whom
from build_side import COUNTED, UNFINISHED, folded, identity
from dory_calls import written
from dory_memory import plain
from withdrawal import in_a_sentence

TOOL = "change_status"
NAMES_WAIT = 3.0   # Seconds.
WHICH_TASK = "Which task do you mean?"
SEVERAL = "I haven't changed anything, because that could mean more than one thing. Which task do you mean?"
NO_NAMES = "I haven't changed anything, because I can't see the agents right now."
NOT_ASKED = "Nothing was changed, because the user didn't ask for another status in these words. If they want an agent to do it, send that agent a message."
NOT_CLEAR = "Nothing was changed, because these words don't say clearly enough which tasks. Tell the user that nothing was changed, and ask them to say only that, such as \"Close task 12 in Pear\"."
ONCE = "This was already done for this request. Don't do it again."
NO_VERDICT = "Nothing was approved or rejected, because the user asked for another status of tasks and not for a verdict. "
SAME_LIST = "You have looked this up already. The answer is above. Use it, or tell the user what is missing."
NUMBER = re.compile(r"#(\d+)\b")
THE_ONE = re.compile(r"(?:(?:the|that) one )?(?:(?:on|in|called) )?(.+?)(?: please)?[.!]?", re.I)   # An answer to "Do you mean the one on Laptop or on Tower?"
VERDICT = re.compile(r"\b(?:approv\w+|reject\w*|accept\w*|declin\w+|verdict|sign\w* off|request changes)\b", re.I)


def numbered(call):
    """The number and the project of each task that a call listed, read, filed or changed."""
    answer = call.outcome or {}
    place = (answer.get("filed_in") or {}).get("project") or answer.get("project")
    rows = [*(answer.get("rows") or [answer]), *(answer.get("choices") or [])]
    found = [(str(row["number"]), row.get("project") or place) for row in rows if row.get("number")]
    titles = [NUMBER.match(str(task.get("task", ""))) for task in answer.get("tasks") or []] if call.name == TOOL else []
    return [(number, project) for number, project in [*found, *((title[1], place) for title in titles if title)] if project]


def only(found): return next(iter(found)) if len(found) == 1 else None


def in_common(found):
    """What all of the meanings say."""
    first, *others = found
    return first._replace(**{key: type(value)() for key, value in first._asdict().items() if any(getattr(one, key) != value for one in others)})


class Asked(NamedTuple):
    """A question before a change. `lacks`: the part of `meaning` that the answer has to name. `offered`: what a "yes" stands for. `choices`: those to pick one of."""
    sentence: str
    meaning: G.Meaning
    lacks: str = ""
    offered: G.Meaning = None
    choices: tuple = ()

    def answered(self, words, names):
        """The meaning with this answer; None if it answers something else."""
        if self.offered and G.agrees(words): return self.offered
        if self.choices: return self.chosen(words)
        named = self.lacks and only(G.answers(words, self.lacks, *names))
        if not named: return None
        said = {key: value for key, value in named._asdict().items() if value}
        clash = any(getattr(self.meaning, key) not in (value, "", ()) for key, value in said.items())
        return None if clash else self.meaning._replace(**said)

    def chosen(self, words):
        """With the only choice that the whole answer names, by its name, by its place or by both."""
        named = THE_ONE.fullmatch(words)
        called = lambda row: {folded(name) for where in ("device", "project") for name in (row["name"], row.get(where), f"{row['name']} on {row.get(where)}", f"{row['name']} in {row.get(where)}") if name}
        found = only([row for row in self.choices if named and folded(named[1]) in called(row)])
        return found and self.meaning.of(self.lacks, found["id"])


class StatusChange:
    """The part of a conversation that changes the status of tasks."""
    awaited = None    # The request that voice has asked about, the question, and what was open.

    async def know_names(self, r):
        """The names of the agents decide what the words mean. In a new conversation they come later than the user's first words."""
        found = self.understood(r)
        if any(one.task for one in found) or not self.sees_agents() or not found and not S.asks(r.text) and not G.unknown_names(r.heard, *self.names_known()): return
        try: await asyncio.wait_for(self.known.asked.wait(), NAMES_WAIT)
        except TimeoutError: self.note("names_late")
        for one in () if self.understood(r) else G.unknown_names(r.heard, *self.names_known()):
            if one.unknown[0] == "agent": await self.find_by_name(one.agent)

    async def find_by_name(self, name):
        """Build's list leaves out agents that have finished, but they still have tasks."""
        found = await self.look_for(name) or {}
        if identity(str(found.get("id", ""))) == "agent" and folded(str(found.get("name", ""))) == folded(name): self.known.agents = [*self.known.agents, {"id": found["id"], "name": found["name"]}]

    def sees_agents(self): return bool(self.screen.now) and "list_agents" in self.offered

    def names_known(self):
        """The names of the agents and of the projects."""
        return {row["name"] for row in self.known.agents}, {place["name"] for place in self.projects()}

    def projects(self): return [place for place in self.side.places if place["kind"] == "project"]

    def understood(self, r): return G.readings(getattr(r, "heard", r.text), *self.names_known())

    def change_statuses(self, r):
        """What the words say is done or asked about, without asking Dory."""
        found = self.understood(r)
        if r.which: return self.whole_number_first(r)
        if not found and not self.sees_agents(): found = {one._replace(unknown=()) for one in G.unknown_names(r.heard, *self.names_known()) if one.unknown[0] == "agent"}   # Build only takes the name if it has it.
        return self.decide(r, found) if found else self.ask(r, self.may_mean(r))

    def decide(self, r, found):
        if asked := self.unclear_in(r, found): return self.ask(r, asked)
        r.wants = only(found)
        given = r.wants.given()
        return self.call_for(r, written(TOOL, {key: value for key, value in given.items() if key != "whole"}), given)

    def ask(self, r, asked):
        if not asked: return None
        self.wait_for_answer(r, asked)
        return self.say_itself(r, asked.sentence)

    def wait_for_answer(self, r, asked): self.awaited = r, asked, self.what_is_open(r)

    @staticmethod
    def what_is_open(r):
        """The names of the project and of the task on the screen."""
        return tuple(((r.screen and r.screen.row(kind)) or {}).get("name") for kind in ("project", "task"))

    def answer_for_status(self, r):
        """ "Orchard", "task 4" or "yes" right after voice asked about a change. A new request that is whole counts by itself."""
        if not self.awaited or not r.answers or r.which or self.understood(r): return None
        before, asked, opened = self.awaited
        if before.message not in self.memory.requests[-2:-1] or opened != self.what_is_open(r) or asked.sentence not in r.just_said: return None
        meaning = asked.answered(r.heard, self.names_known())
        return self.decide(r, {meaning}) if meaning else None

    def whole_number_first(self, r):
        """ "Do you mean task 212?" is asked elsewhere. A "yes" is for the words with that number."""
        meaning = only(G.readings(r.text, *self.names_known()))
        if meaning and not self.unclear_in(r, {meaning}): self.wait_for_answer(r, Asked(r.which, meaning.without("task"), "task", meaning))

    def unclear_in(self, r, found):
        """What has to be asked first; None if the words have one meaning that lacks nothing."""
        meaning = in_common(found)
        if any(one.which for one in found): return Asked(WHICH_TASK, meaning.without("which").without("task"), "task")
        if len(found) > 1: return Asked(SEVERAL, meaning.without("task"), "task")
        elsewhere = self.heard_elsewhere(r, meaning)
        return self.asks_project(meaning, elsewhere) if meaning.lacks_project or elsewhere else None

    @staticmethod
    def asks_project(meaning, projects):
        return Asked(T.in_that_project(projects, several=len(meaning.task) > 1), meaning, "project", meaning.of("project", projects[0]) if len(projects) == 1 else None)

    def may_mean(self, r):
        """What to ask about words that mean nothing as they were heard: whether they were misheard, or who has a name that Build doesn't know."""
        names = self.names_known()
        for found in (G.readings(r.text, *names), G.tests_for_tasks(r.heard, *names)):
            if (meaning := only(found)) and not meaning.which: return Asked(f"Did you say {T.in_words(meaning)}?", meaning, "", meaning)
        unknown = min(G.unknown_names(r.heard, *names), key=lambda one: (len(one.unknown[1]), one), default=None)
        return self.asks_name(unknown) if unknown else None

    def asks_name(self, unknown):
        """Who or what they mean by a name that Build doesn't have."""
        kind, name = unknown.unknown
        meaning = unknown.without("unknown").without(kind)
        if kind == "agent" and not (self.known.asked.is_set() and self.known.agents): return Asked(NO_NAMES, meaning)
        alike = kind == "agent" and self.known.meant(name) or list(filter(None, [whom.offer(name, self.known.agents if kind == "agent" else self.projects())]))
        return Asked(T.not_found({kind: name}, {"hint": kind, "choices": alike}), meaning, kind, meaning.of(kind, alike[0]["name"]) if len(alike) == 1 else None)

    def heard_elsewhere(self, r, meaning):
        """The other projects that these numbers were last spoken of in. For Build, a number means a task of the project that is open."""
        numbers = [task[1:] for task in meaning.task if NUMBER.fullmatch(task)]
        if meaning.project or not numbers: return []
        here, _ = self.what_is_open(r)
        last = {project for number in numbers for project in self.last_places(number) or [here]}
        return sorted(filter(None, last)) if last - {here} else []

    def last_places(self, number):
        """The projects of the tasks with this number that the last call to speak of any had."""
        return next(filter(None, ([project for one, project in numbered(call) if one == number] for call in reversed(self.memory.calls))), [])

    def by_status(self, r, call):
        """Dory's call becomes what the user said, or nothing."""
        if call.name != TOOL: return
        found = self.understood(r)
        if any(one.name == TOOL and one.request is r and one.outcome for one in self.memory.calls): self.refuse(call, "already_done", ONCE)
        elif not found: self.refuse(call, *(("not_clear", NOT_CLEAR) if S.asks(r.text) else ("not_asked", NOT_ASKED)))
        elif asked := self.unclear_in(r, found):
            self.wait_for_answer(r, asked)
            self.refuse(call, "not_clear", f"Nothing was changed. Ask the user: {asked.sentence}")
        else:
            r.wants = only(found)
            call.arguments = r.wants.given()

    def refuse(self, call, why, hint):
        self.note("status_refused", why=why)
        call.instead = plain({"error": why, "hint": hint})

    def by_verdict(self, r, call):
        """ "They're fine. Please close them." is no approval of a review."""
        if call.name == "submit_verdict" and not VERDICT.search(r.text) and S.asks(r.text): self.refuse(call, "not_asked", NO_VERDICT + NOT_CLEAR)

    def by_list(self, r, call):
        """An agent's tasks are looked up for that agent, and "still open" is every status before done. Dory leaves out the one and takes the other for "in progress"."""
        given = call.arguments
        if call.name != "search" or given.get("kind") != "task": return
        agent = not given.get("agent") and S.whose_list(r.text, *self.names_known())
        if agent: given = {**given, "agent": agent}
        if not given.get("words") and S.asks_for_open(r.text): given = {**given, "status": UNFINISHED}
        if given != call.arguments: self.note("put_right", what="list", refused=False)
        call.arguments = given

    def by_same_search(self, r, call):
        """The same list isn't looked up twice for one request."""
        if call.name == "search" and any(one.name == "search" and one.request is r and one.arguments == call.arguments and not one.instead for one in self.memory.calls):
            call.instead = plain({"error": "already_done", "hint": SAME_LIST})

    def ask_for_more(self, call, result):
        """Build may need to know more before it changes anything. The answer completes the request."""
        meaning, error, choices = call.request.wants, result.get("error"), result.get("choices") or []
        sentence = meaning and call.name == TOOL and T.told(call.arguments, result)
        if not sentence: return
        part = T.part_of(result)
        if T.lacks_project(result) and not meaning.project: asked = self.asks_project(meaning, T.projects_of(result))
        elif error == "missing_target": asked = Asked("", meaning.without("task"), "task")
        elif error == "ambiguous" and choices: asked = Asked("", meaning, part, choices=tuple(choices))
        elif error == "no_exact_match": asked = Asked("", meaning.without(part), part, meaning.of(part, choices[0]["name" if part == "project" else "id"]) if len(choices) == 1 else None)
        else: return
        self.wait_for_answer(call.request, asked._replace(sentence=sentence))

    def statuses_before(self):
        """What to say to "never mind" right after a change of status: what came of each task."""
        last = next((call for call in reversed(self.memory.calls) if call.name == TOOL), None)
        if not last or not last.sent_as or not last.outcome or not self.just_before(last): return None
        only_changed = "error" not in last.outcome and not any(last.outcome.get(key) for key in COUNTED if key != "changed") and not last.outcome.get("repeated")
        return None if only_changed else in_a_sentence(last)
