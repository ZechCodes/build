"""Another status for one task or for all that fit: "Close this task", "Move everything in Pear's backlog to done".

The user's own words say which tasks, never Dory's: it leaves out an "in review", and then tasks are closed that nobody meant. What the
words say completely is done at once. What they leave open is asked. If there is a word that isn't understood, nothing is changed.
What came of it is said by the numbers and titles that Build answered with.
"""
import asyncio, re, time

import status_told as T
import status_words as S
import whom
from build_side import UNFINISHED, identity
from dory_calls import written
from dory_memory import plain

TOOL = "change_status"
NAMES_WAIT = .5   # Seconds.
WHICH_TASKS = "Which tasks do you mean?"
NOT_ASKED = "Nothing was changed, because the user didn't ask for another status in these words. If they want an agent to do it, send that agent a message."
NOT_CLEAR = "Nothing was changed, because it isn't clear what the user means by \"{rest}\". It is no agent, project or status that Build knows. Ask them what they mean by it, in one short question."
ONCE = "This was already done for this request. Don't do it again."
HEARD = "The user has just been told how this ended. Say nothing more about it. Go on with what else they asked for."
NO_VERDICT = "Nothing was approved or rejected, because the user asked for another status of tasks and not for a verdict. "
TO_CHANGE = "Use change for that."
SAME_LIST = "You have looked this up already. The answer is above. Use it, or tell the user what is missing."
LATELY = 60.0        # Seconds in which "it" can still be about what was said before.
NUMBER = re.compile(r"#(\d+)\b")
ONLY_IT = re.compile(r"\bit\b", re.I)
VERDICT = re.compile(r"\b(?:approv\w+|reject\w*|accept\w*|declin\w+|verdict|sign\w* off|request changes)\b", re.I)
WHOSE = re.compile(r"\b(?:its|their|his|her) ", re.I)


def described(tasks_from):
    """The tasks of a list that voice has read out, as the same words that found them; None if its words were looser than that."""
    given = tasks_from.arguments
    if "words" in given: return None
    return {key: value for key, value in (("agent", given.get("agent")), ("status", given.get("status")), ("project", given.get("place"))) if value}


def numbered(call):
    """The number and the project of each task that a call listed, read, filed or changed."""
    answer = call.outcome or {}
    place = (answer.get("filed_in") or {}).get("project") or answer.get("project")
    rows = [*(answer.get("rows") or [answer]), *(answer.get("choices") or [])]
    found = [(str(row["number"]), row.get("project") or place) for row in rows if row.get("number")]
    titles = [NUMBER.match(str(task.get("task", ""))) for task in answer.get("tasks") or []] if call.name == TOOL else []
    return [(number, project) for number, project in [*found, *((title[1], place) for title in titles if title)] if project]


class StatusChange:
    """The part of a conversation that changes the status of tasks."""
    unplaced = None    # The request that lacked only a project, what it asked for, and the project that voice offered.

    async def know_names(self, r):
        """The first words of a conversation come before the names of the agents, and "whatever Mira still has" needs them."""
        if not self.screen.now or "list_agents" not in self.offered or not S.may_ask(r.text): return
        try: await asyncio.wait_for(self.known.asked.wait(), NAMES_WAIT)
        except TimeoutError: self.note("names_late")

    def change_statuses(self, r):
        """What is clear from the words is done without asking Dory."""
        if given := self.placed(r): return self.call_for(r, written(TOOL, given), given)
        change = self.status_asked(r, r.text)
        if not change or change.rest or S.asks_more(r.text): return None
        if change.spoken_of:
            meant = self.spoken_of(r, change)
            return self.call_for(r, written(TOOL, self.for_aloud(meant)), meant) if meant else None
        if asks := self.asks_project(r, change): return self.say_itself(r, asks)
        return self.call_for(r, written(TOOL, change.given()), change.given())

    def status_asked(self, r, words):
        """The change in the words, by the names known here."""
        return S.understood(words, *self.names_known())

    def names_known(self):
        """The names of the agents and of the projects."""
        return {row["name"] for row in self.known.agents}, {place["name"] for place in self.side.places if place["kind"] == "project"}

    def placed(self, r):
        """ "Orchard", "this one" or "yes" after voice asked in which project."""
        if not self.unplaced or not r.answers or self.unplaced[0].message not in self.memory.requests[-2:-1]: return None
        _, given, offered = self.unplaced
        project = offered if whom.YES.fullmatch(r.text) else S.project_in(r.text, {place["name"] for place in self.side.places if place["kind"] == "project"})
        return {**given, "project": project} if project else None

    def asks_project(self, r, change):
        """The question for a change that lacks its project; None if it lacks nothing. The answer completes it."""
        elsewhere = self.heard_elsewhere(r, change)
        if not change.lacks_project and not elsewhere: return None
        return self.lacks_place(r, change.given(), elsewhere)

    def lacks_place(self, r, given, projects):
        self.unplaced = r, given, projects[0] if len(projects) == 1 else None
        return T.in_that_project(projects, several="," in given.get("task", ""))

    def heard_elsewhere(self, r, change):
        """The other projects that these numbers were last spoken of in. For Build, a number means a task of the project that is open."""
        if change.project: return []
        here = ((r.screen and r.screen.row("project")) or {}).get("name")
        last = {project for task in change.tasks for project in self.last_places(task.lstrip("#")) or [here]}
        return sorted(filter(None, last)) if last - {here} else []

    def last_places(self, number):
        """The projects of the tasks with this number that the last call to speak of any had."""
        return next(filter(None, ([project for one, project in numbered(call) if one == number] for call in reversed(self.memory.calls))), [])

    def spoken_of(self, r, change):
        """ "Those", "it" and "their tasks": the task or the list that the request before was about, or the agent."""
        last = self.memory.calls and self.memory.calls[-1]
        if not last or not self.just_before(last): return self.task_on_screen(r, change)
        if not last.outcome or "error" in last.outcome: return None
        said = {key: value for key, value in (("agent", change.agent), ("status", change.status), ("project", change.project)) if value}
        rows = last.outcome.get("rows")
        if last.name == "search" and last.arguments.get("kind") == "task" and rows and not WHOSE.search(r.text):
            if len(rows) == 1 and "next_offset" not in last.outcome: return {"to": change.to, "task": rows[0]["id"], **said}
            listed = described(last)
            clash = listed is None or any(listed.get(key, value) != value for key, value in said.items())
            return None if clash or not S.MANY.search(r.text) and "next_offset" in last.outcome else self.whole(change, {**listed, **said})
        if WHOSE.search(r.text): return self.whole(change, {**said, "agent": self.agent_of_last(last)}) if self.agent_of_last(last) and not change.agent else None
        task = self.task_of_last(last)
        return {"to": change.to, **task, **said} if task and not S.MANY.search(r.text) else None

    def task_on_screen(self, r, change):
        """ "Close it" with a task open in front of them, and nothing said lately that it could be about."""
        lately = len(self.memory.requests) > 1 and time.monotonic() - self.voice.ended_at < LATELY
        alone = ONLY_IT.search(r.text) and not (WHOSE.search(r.text) or S.MANY.search(r.text) or change.agent or change.status or change.project)
        return {"to": change.to, "task": S.THIS_TASK} if alone and not lately and r.screen and r.screen.in_front() == "task" else None

    @staticmethod
    def whole(change, tasks):
        """All of them, if their project or agent is known."""
        found = S.Asked(change.to, (), tasks.get("agent", ""), tasks.get("status", ""), tasks.get("project", ""))
        return None if found.lacks_project else found.given()

    def agent_of_last(self, last): return self.name_in(last) if last.name == "send_message" or last.name == "read" and "messages" in last.outcome else ""

    def task_of_last(self, last):
        """The task that was read, opened, filed or changed: its ID, or its number and the project it is in, because another one may be open by now."""
        ids = [last.outcome.get("id"), last.arguments.get("task" if last.name == TOOL else "name")]
        if one := next((one for one in ids if one and identity(one) == "task"), None): return {"task": one}
        only = numbered(last) if last.name in ("create_task", TOOL) else []
        return {"task": f"#{only[0][0]}", "project": only[0][1]} if len(only) == 1 else None

    def for_aloud(self, given): return {key: self.side.names.get(value, value) for key, value in given.items()}

    def by_status(self, r, call):
        """Dory's call becomes what the user said, or nothing."""
        if call.name != TOOL: return
        change = self.status_asked(r, r.text) or r.answers and self.status_asked(r, r.before if whom.YES.fullmatch(r.text) else f"{r.before.rstrip('.!? ')} {r.text}")
        if any(one.name == TOOL and one.request is r and one.outcome for one in self.memory.calls): self.refuse(call, "already_done", ONCE)
        elif not change: self.refuse(call, "not_asked", NOT_ASKED)
        elif change.rest: self.refuse(call, "not_clear", NOT_CLEAR.format(rest=change.rest))
        elif change.spoken_of:
            if meant := self.spoken_of(r, change): call.arguments = meant
            else: self.refuse(call, "not_clear", f"Nothing was changed. Ask the user: {WHICH_TASKS}")
        elif asks := self.asks_project(r, change): self.refuse(call, "not_clear", f"Nothing was changed. Ask the user: {asks}")
        else: call.arguments = change.given()

    def refuse(self, call, why, hint):
        self.note("status_refused", why=why)
        call.instead = plain({"error": why, "hint": hint})

    def by_verdict(self, r, call):
        """ "They're fine. Please close them." is no approval of a review."""
        change = call.name == "submit_verdict" and not VERDICT.search(r.text) and self.status_asked(r, r.text)
        if change: self.refuse(call, "not_asked", NO_VERDICT + (NOT_CLEAR.format(rest=change.rest) if change.rest else TO_CHANGE))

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

    def tell_with_more(self, call, result):
        """If something else is still to be done, the user hears how this one ended, and Dory is told that they did."""
        if call.name == TOOL and T.lacks_project(result) and call.arguments.get("task") and "project" not in call.arguments:
            self.lacks_place(call.request, call.arguments, T.projects_of(result))
        sentence = call.name == TOOL and S.asks_more(call.request.text) and T.told(call.arguments, result)
        if not sentence: return result
        self.say(call.request, sentence)
        call.request.status_told = True
        return {**result, "note": HEARD}

    def says_status(self, r, sentence):
        """Dory's own words for what the user has just heard."""
        return r.status_told and bool(T.CLAIM.search(sentence)) and not sentence.endswith("?")

    @staticmethod
    def one_change(r, calls):
        """The call that the answer is about, if a change of status is all that they asked for."""
        changes = [call for call in calls if call.name == TOOL and not call.instead]
        return changes if len(changes) == 1 and not S.asks_more(r.text) else calls
