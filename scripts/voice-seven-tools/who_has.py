"""Who has a task: "the agent working on task 212", and "this agent" when only a task is open.

Dory names the right one, but would have to look it up first and then asks instead of sending. So it is looked up before Dory writes.
"""
import re

import whom
from tells import A_NOTE, LEAD, SAYING, WHAT
from build_side import letters, unknown
from doubt import I_OR_YOU
from which import in_speech

NUMBER = r"(?:(?:task|test|number|issue) )*#?\d+"    # "Test" is how "task" is heard at times.
HAS = r"(?:(?:that|who)(?:'s| is| has)? |is )?(?:(?:currently|now) )?(?:(?:working |assigned |busy )?(?:on|to|for|with)|has|have|working|doing)"
WHOEVER = r"(?:(?:the |an? )?(?:agent|one|person)|who(?:ever)?(?:'s| is| has)?)"
HOLDER = rf"{WHOEVER} (?:{HAS} )?"
TO = rf"{LEAD}(?:tell|ask|message|let|(?:send|write|leave) {A_NOTE} to) "
FOR_WHO_HAS = re.compile(rf"{TO}(?P<who>{HOLDER}{NUMBER}|(?:the )?{NUMBER}(?:'s)? agent)"
                         rf" (?:know [\w#]|{WHAT}|{SAYING})", re.I)
# What voice can say again just as they said it: "to run the tests", but not "to wait for me".
TO_DO = re.compile(rf"{LEAD}(?P<verb>ask|tell) (?P<what>(?:not )?to (?:(?!{I_OR_YOU.pattern}).)+)", re.I)
# "Task 212" after "Which agent do you mean?".
ANSWER = re.compile(rf"\W*(?:(?:yes|no|okay|ok|sorry|i mean|it's|that's)\W+)*(?:to )?(?P<who>{HOLDER}{NUMBER}|(?:the )?(?:(?:task|number|issue) *#?|#)\d+(?:'s)?(?: agent)?|\d{{3,}})(?:,? please)?\W*", re.I)
WHICH = "Which agent do you mean?"
NO_TASK = "I can't find task {}. Which task do you mean?"


def number_of(words):
    """The number of the task, if a message is for whoever has it."""
    return digits(FOR_WHO_HAS.match(whom.in_line(words)))


def being_sent(words, agent, number):
    """What voice says while the message is on its way or waits for approval."""
    words = whom.in_line(words)
    found = FOR_WHO_HAS.match(words)
    doing = found and TO_DO.fullmatch(words[:found.start("who")] + words[found.end("who") + 1:])
    who = f"{in_speech(agent)}, on task {number}"
    return f"I'm {doing['verb'].lower()}ing {who}, {doing['what']}." if doing else f"I'm sending that to {who}."


def digits(found): return found and re.search(r"\d+", found["who"])[0]


class WhoHas:
    async def find_agent(self, r):
        """Finds the agent that is only named by its task."""
        if number := number_of(self.message_for(r)) or self.chosen_by_number(r): return await self.find_by_number(r, number)
        task = r.screen and self.is_missing(r, "agent") and r.screen.row("task")
        if task and not r.screen.unsure("agent") and (agent := await self.agent_of(task)): r.screen.rows["agent"] = agent

    def chosen_by_number(self, r):
        """The task they answer with, if voice had asked who a message is for."""
        if not r.answers or not whom.is_message(r.before) or whom.named(r.before, self.side) or not self.asked_which(r.earlier): return None
        return digits(ANSWER.fullmatch(r.text))

    @staticmethod
    def message_for(r):
        """What they said, or what they said before if this is only a "yes" to a question about that."""
        return r.before if r.answers and whom.YES.fullmatch(r.text) and r.earlier and not r.earlier.changed else r.text

    async def find_by_number(self, r, number):
        answer = await self.look_for(f"#{number}") or {}
        if unknown(answer): r.which = r.which or NO_TASK.format(number)
        rows = answer.get("rows") or []
        tasks = [row for row in rows if str(row.get("id")).startswith("task-")]
        if len(tasks) != 1: return
        r.has_task = await self.agent_of(tasks[0])
        if r.has_task: r.has_task = {**r.has_task, "task_number": number}
        if not r.has_task: r.which = r.which or (WHICH if tasks[0].get("assignee") else f"Nobody has task {number}. {WHICH}")

    async def agent_of(self, task):
        """The only agent that a task can be assigned to."""
        if not task.get("assignee"): return None
        place = [f"{word} {task[key]}" for word, key in (("in", "project"), ("on", "device")) if task.get(key)]
        rows = [row for row in (await self.status_of(" ".join([task["assignee"], *place])) or {}).get("rows") or [] if str(row.get("id")).startswith("agent-")]
        self.note("agent_of_task", found=len(rows))
        return rows[0] if len(rows) == 1 else None

    @staticmethod
    def has_the_task(r, name): return bool(r.has_task) and letters(name) == letters(r.has_task["name"])

    def on_its_way(self, r):
        r.named_task = bool(r.has_task)
        return r.has_task and being_sent(self.message_for(r), r.has_task["name"], r.has_task["task_number"])

    @staticmethod
    def for_task(call):
        """The number of the task, if that is how they said who the message is for."""
        agent = call.name == "send_message" and call.request.has_task
        return agent["task_number"] if agent and call.arguments["agent"] == agent["id"] else None

    def by_task(self, r, call):
        """The message goes to that agent by its ID."""
        if call.name == "send_message" and self.has_the_task(r, str(call.arguments.get("agent", ""))): call.arguments = {**call.arguments, "agent": r.has_task["id"]}
