"""Another status for one task or for all that fit: "Close this task", "Move everything in Pear's backlog to done".

The user's own words say which tasks, never Dory's: it leaves out an "in review", and then tasks are closed that nobody meant. What the
words say completely is done at once. What they leave open is asked. If there is a word that isn't understood, nothing is changed.
What came of it is said by the numbers and titles that Build answered with.
"""
import asyncio, re, time

import status_told as T
import status_words as S
import whom
from build_side import identity
from dory_calls import written
from dory_memory import plain

TOOL = "change_status"
NAMES_WAIT = .5   # Seconds.
WHICH_PROJECT, WHICH_TASKS = "In which project?", "Which tasks do you mean?"
NOT_ASKED = "Nothing was changed, because the user didn't ask for another status in these words. If they want an agent to do it, send that agent a message."
NOT_CLEAR = "Nothing was changed, because it isn't clear what the user means by \"{rest}\". It is no agent, project or status that Build knows. Ask them what they mean by it, in one short question."
ONCE = "This was already done for this request. Don't do it again."
HEARD = "The user has just been told how this ended. Say nothing more about it. Go on with what else they asked for."
SAME_LIST = "You have looked this up already. The answer is above. Use it, or tell the user what is missing."
LATELY = 60.0        # Seconds in which "it" can still be about what was said before.
ONLY_IT = re.compile(r"\bit\b", re.I)
WHOSE = re.compile(r"\b(?:its|their|his|her) ", re.I)


def described(tasks_from):
    """The tasks of a list that voice has read out, as the same words that found them; None if its words were looser than that."""
    given = tasks_from.arguments
    if "words" in given: return None
    return {key: value for key, value in (("agent", given.get("agent")), ("status", given.get("status")), ("project", given.get("place"))) if value}


class StatusChange:
    """The part of a conversation that changes the status of tasks."""
    unplaced = None    # The request that lacked only a project, and what it asked for.

    async def know_names(self, r):
        """The first words of a conversation come before the names of the agents, and "whatever Mira still has" needs them."""
        if not self.screen.now or "list_agents" not in self.offered or not S.may_ask(r.text): return
        try: await asyncio.wait_for(self.known.asked.wait(), NAMES_WAIT)
        except TimeoutError: self.note("names_late")

    def change_statuses(self, r):
        """What is clear from the words is done without asking Dory."""
        change = self.placed(r) or self.status_asked(r, r.text)
        if not change or change.rest or S.asks_more(r.text): return None
        if change.spoken_of:
            meant = self.spoken_of(r, change)
            return self.call_for(r, written(TOOL, self.for_aloud(meant)), meant) if meant else None
        if change.lacks_project:
            self.unplaced = r, change
            return self.say_itself(r, WHICH_PROJECT)
        return self.call_for(r, written(TOOL, change.given()), change.given())

    def status_asked(self, r, words):
        """The change in the words, by the names known here."""
        projects = {place["name"] for place in self.side.places if place["kind"] == "project"}
        return S.understood(words, {row["name"] for row in self.known.agents}, projects)

    def placed(self, r):
        """ "Orchard" or "this one" after voice asked in which project."""
        if not self.unplaced or not r.answers or self.unplaced[0].message not in self.memory.requests[-2:-1]: return None
        project = S.project_in(r.text, {place["name"] for place in self.side.places if place["kind"] == "project"})
        return self.unplaced[1]._replace(project=project) if project else None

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
        return {"to": change.to, "task": task, **said} if task and not S.MANY.search(r.text) else None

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
        """The task that was read, opened, filed or changed."""
        if last.name == "create_task": return f"#{last.outcome['number']}" if last.outcome.get("number") else None
        if last.name == TOOL: return last.arguments.get("task") or last.outcome["tasks"][0]["task"] if len(last.outcome.get("tasks") or []) == 1 else None
        ids = [last.outcome.get("id"), last.arguments.get("name")]
        return next((one for one in ids if one and identity(one) == "task"), None)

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
        elif change.lacks_project:
            self.unplaced = r, change
            self.refuse(call, "not_clear", f"Nothing was changed. Ask the user: {WHICH_PROJECT}")
        else: call.arguments = change.given()

    def refuse(self, call, why, hint):
        self.note("status_refused", why=why)
        call.instead = plain({"error": why, "hint": hint})

    def by_same_search(self, r, call):
        """The same list isn't looked up twice for one request."""
        if call.name == "search" and any(one.name == "search" and one.request is r and one.arguments == call.arguments and not one.instead for one in self.memory.calls):
            call.instead = plain({"error": "already_done", "hint": SAME_LIST})

    def tell_with_more(self, call, result):
        """If something else is still to be done, the user hears how this one ended, and Dory is told that they did."""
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
