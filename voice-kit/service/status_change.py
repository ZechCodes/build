"""Another status for one task or for all that fit: "Close this task", "Move everything in Pear's backlog to done".

The user's own words say which tasks, never Dory's: it leaves out an "in review", and then tasks are closed that nobody meant. If the words
have one meaning by `status_grammar`, that is done at once. If they lack something or have more than one, voice asks, and the answer completes
it. Words that were put right, because they may have been misheard, are only good for a question. Anything else changes nothing.

The meaning has to be the same with and without the words that may have been voice's own, and a name only counts once Build has said all the
names there are. In such a request code writes everything that voice says (`for_status`).
"""
import asyncio, re
from typing import NamedTuple

import dory_words as D
import status_grammar as G
import status_told as T
import status_words as S
import whom
from build_side import COUNTED, UNFINISHED, by_number, folded
from dory_calls import written
from dory_memory import plain
from withdrawal import in_a_sentence

TOOL = "change_status"
NAMES_WAIT = 3.0   # Seconds.
WHICH_TASK = "Which task do you mean?"
SEVERAL = "I haven't changed anything, because that could mean more than one thing. Which task do you mean?"
NO_NAMES = "I haven't changed anything, because I can't check the names right now. You can still say a task's number."
SAY_AGAIN = "I was still talking, so I may have got that wrong and haven't changed anything. Please say it again."
NOT_SURE_WHICH = "I haven't changed anything, because I'm not sure which tasks you mean. You can say a task's number, or all tasks of an agent or a project."
NO_STATUS = "I haven't changed the status of any task."
NOT_THIS = "I haven't done that."
NOT_ASKED = "Nothing was changed, because the user didn't ask for another status in these words. If they want an agent to do it, send that agent a message."
NOT_CLEAR = "Nothing was changed, because these words don't say clearly enough which tasks. Tell the user that nothing was changed, and ask them to say only that, such as \"Close task 12 in Pear\"."
ONCE = "This was already done for this request. Don't do it again."
NO_VERDICT = "Nothing was approved or rejected, because the user asked for another status of tasks and not for a verdict. "
SAME_LIST = "You have looked this up already. The answer is above. Use it, or tell the user what is missing."
NUMBER = re.compile(r"#(\d+)\b")
THE_ONE = re.compile(r"(?:(?:the|that) one )?(?:(?:on|in|called) )?(.+?)(?: please)?[.!]?", re.I)   # An answer to "Do you mean the one on Laptop or on Tower?"
FILES_ONE = re.compile(r"\b(?:create|file|add|make|write|open) (?:me |us )?(?:an?|another|one|(?:the|this) following|new) ", re.I)   # What a new task is about may sound like a change.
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


def shown(call):
    """What Dory reads of its arguments: the words that it could have written."""
    return {"task" if key == "title" else key: value for key, value in call.items() if key != "whole"}


def by_itself(meaning):
    """Do these words need no name? A status may be one too, as long as Build hasn't said what everybody is called."""
    return not (meaning.agent or meaning.status or meaning.title or meaning.unknown) and meaning.project in ("", G.HERE) and bool(meaning.task or meaning.which)


def completed(meaning, part, row):
    """The meaning with one of Build's rows; None if that is a task without a number."""
    if part != "task": return meaning.of(part, row["name" if part == "project" else "id"])
    task = by_number(row)
    return task and meaning.of("task", task["task"])._replace(project=task["project"])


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
        return found and completed(self.meaning, self.lacks, found)


class StatusChange:
    """The part of a conversation that changes the status of tasks."""
    awaited = None    # The request that voice has asked about, the question, and what was open.

    async def know_names(self, r):
        """A name only counts once Build has said all of them, because the same words may name something else as well."""
        found, asked = self.understood(r) or self.nearly(r), self.open_question(r)
        if not found and not asked and not S.asks(r.text) or found and all(map(by_itself, found)): return
        words = {way(text) for text in (r.heard, r.cleaned, r.text) for way in (str, G.with_tasks)}
        said = {name.lower() for text in words for rule in ("said", *(["answer"] if asked else [])) for name in G.names_in(text, *self.names_known(), rule)}
        try:
            async with asyncio.timeout(NAMES_WAIT):
                if self.screen.fetching: await asyncio.wait([self.screen.fetching])   # Only the screen shows whether voice may look names up.
                if not self.sees_names(): return
                await self.known.fetch(again=True)
                r.checked = self.known.whole and await self.known.finished(said)
        except TimeoutError: self.note("names_late")

    def sees_names(self): return bool(self.screen.now) and {"list_agents", "list_projects"} <= set(self.offered)

    def names_known(self):
        """The names of the agents and of the projects."""
        return {row["name"] for row in self.known.seen.values()}, {place["name"] for place in self.projects()} | self.known.projects

    def projects(self): return [place for place in self.side.places if place["kind"] == "project"]

    def understood(self, r): return G.readings(r.heard, *self.names_known())

    def nearly(self, r):
        """What it may mean if some words were misheard or were voice's own, or with a name that Build doesn't have."""
        names = self.names_known()
        return next(filter(None, (G.readings(r.text, *names), G.readings(r.cleaned, *names), G.tests_for_tasks(r.heard, *names), G.unknown_names(r.heard, *names))), set())

    def in_doubt(self, r, found):
        """What to say if these words aren't certainly the user's, or if someone else may be called that."""
        ways = [G.readings(words, *self.names_known()) for words in (r.whole, r.heard, r.cleaned)]
        if any(way != ways[0] for way in ways): return SAY_AGAIN
        return None if r.checked or all(map(by_itself, found)) else NO_NAMES

    def change_statuses(self, r):
        """What the words say is done or asked about, without asking Dory."""
        if r.which: return self.whole_number_first(r)
        found = self.understood(r)
        if doubt := self.in_doubt(r, found or self.nearly(r)): return self.say_itself(r, doubt)
        return self.decide(r, found) if found else self.ask(r, self.may_mean(r))

    def for_status(self, r):
        """Does it ask for another status? Then code writes everything that is said."""
        if r.by_app: return any(self.for_status(call.request) for call in r.news)
        if r.wants or self.awaited and self.awaited[0] is r: return True
        if S.asks(r.text) and not FILES_ONE.search(r.text) or self.understood(r) or G.readings(r.cleaned, *self.names_known()): return True
        other = r.text.endswith("?") or S.QUESTION.match(r.text) or D.OPENS.match(r.text) or self.wants_message(r) or D.wants_change(r.text)
        return bool(self.open_question(r)) and not other

    def decide(self, r, found):
        if asked := self.unclear_in(r, found): return self.ask(r, asked)
        r.wants = only(found)
        given = r.wants.given()
        return self.call_for(r, written(TOOL, shown(given)), given)

    def ask(self, r, asked):
        if not asked: return None
        self.wait_for_answer(r, asked)
        return self.say_itself(r, asked.sentence)

    def wait_for_answer(self, r, asked): self.awaited = r, asked, self.what_is_open(r)

    @staticmethod
    def what_is_open(r):
        """The names of the project and of the task on the screen."""
        return tuple(((r.screen and r.screen.row(kind)) or {}).get("name") for kind in ("project", "task"))

    def open_question(self, r):
        """What voice asked about a change right before these words, if the same is still open."""
        if not self.awaited or not r.answers: return None
        before, asked, opened = self.awaited
        return asked if before.message in self.memory.requests[-2:-1] and opened == self.what_is_open(r) and asked.sentence in r.just_said else None

    def answer_for_status(self, r):
        """ "Orchard", "task 4" or "yes" right after voice asked about a change. A new request that is whole counts by itself."""
        asked = self.open_question(r)
        if not asked or r.which or self.understood(r): return None
        meaning, without_ours = (asked.answered(words, self.names_known()) for words in (r.heard, r.cleaned))
        if meaning != without_ours: return self.ask(r, asked._replace(sentence=SAY_AGAIN))
        if not meaning: return None
        named = not asked.choices and not G.agrees(r.heard) and any(getattr(meaning, part) not in (getattr(asked.meaning, part), G.HERE) for part in ("agent", "status", "title", "project"))
        return self.ask(r, asked._replace(sentence=NO_NAMES)) if named and not r.checked else self.decide(r, {meaning})

    def whole_number_first(self, r):
        """ "Do you mean task 212?" is asked elsewhere. A "yes" is for the words with that number."""
        ways = [G.readings(words.replace(*r.put_together) if r.put_together else words, *self.names_known()) for words in (r.text, r.whole, r.heard, r.cleaned)]
        meaning = only(ways[0])
        if not meaning or any(way != ways[0] for way in ways) or not r.checked and not by_itself(meaning): return
        if not self.unclear_in(r, {meaning}): self.wait_for_answer(r, Asked(r.which, meaning.without("task"), "task", meaning))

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
        elif doubt := self.in_doubt(r, found): self.refuse(call, "not_clear", doubt)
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
        choices = [row for row in choices if part != "task" or by_number(row)]
        if T.lacks_project(result) and not meaning.project: asked = self.asks_project(meaning, T.projects_of(result))
        elif error == "missing_target": asked = Asked("", meaning.without("task"), "task")
        elif error == "ambiguous" and choices: asked = Asked("", meaning, part, choices=tuple(choices))
        elif error == "no_exact_match": asked = Asked("", meaning.without(part), part, completed(meaning, part, choices[0]) if len(choices) == 1 else None)
        else: return
        self.wait_for_answer(call.request, asked._replace(sentence=sentence))

    def end_for_status(self, r):
        """What came of a request for another status, if code hasn't said that yet. Dory's own sentences about it aren't said."""
        if r.told_by_code or not self.for_status(r): return
        if self.awaited and self.awaited[0] is r: return self.say_itself(r, self.awaited[1].sentence)
        news = [*r.news, *self.memory.news()]   # Or Dory would get a turn of its own for it.
        calls = [call for call in self.memory.calls if call.change and call.outcome and (call.request is r or call in news)]
        if r.by_app and not calls: return
        unclear = NOT_SURE_WHICH if r.checked else NO_NAMES
        said = [self.confirmation(call) or (in_a_sentence(call) if call.sent_as else NOT_THIS) for call in calls]
        self.say_itself(r, " ".join([*said, *([] if any(call.name == TOOL for call in calls) else [NO_STATUS if calls else unclear])]))

    def statuses_before(self):
        """What to say to "never mind" right after a change of status: what came of each task."""
        last = next((call for call in reversed(self.memory.calls) if call.name == TOOL), None)
        if not last or not last.sent_as or not last.outcome or not self.just_before(last): return None
        only_changed = "error" not in last.outcome and not any(last.outcome.get(key) for key in COUNTED if key != "changed") and not last.outcome.get("repeated")
        return None if only_changed else in_a_sentence(last)
