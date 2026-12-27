"""Who has a task: "the agent working on task 212", and "this agent" when only a task is open.

Dory names the right one, but would have to look it up first and then asks instead of sending. So it is looked up before Dory writes.
"""
import re

import whom
from build_side import letters

NUMBER = r"(?:(?:task|number|issue) )*#?\d+"
HAS = r"(?:(?:that|who)(?:'s| is| has)? |is )?(?:(?:currently|now) )?(?:(?:working |assigned |busy )?(?:on|to|for|with)|has|have|working|doing)"
WHOEVER = r"(?:(?:the |an? )?(?:agent|one|person)|who(?:ever)?(?:'s| is| has)?)"
FOR_WHO_HAS = re.compile(rf"{whom.LEAD}(?:tell|ask|message|let|(?:send|write|leave) {whom.A_NOTE} to) (?P<who>{WHOEVER} (?:{HAS} )?{NUMBER}|(?:the )?{NUMBER}(?:'s)? agent)"
                         rf" (?:know [\w#]|{whom.WHAT}|{whom.SAYING})", re.I)
WHICH = "Which agent do you mean?"


def number_of(words):
    """The number of the task, if a message is for whoever has it."""
    found = FOR_WHO_HAS.match(whom.in_line(words))
    return found and re.search(r"\d+", found["who"])[0]


class WhoHas:
    async def find_agent(self, r):
        """Finds the agent that is only named by its task."""
        if number := number_of(self.message_for(r)): return await self.find_by_number(r, number)
        task = r.screen and self.is_missing(r, "agent") and r.screen.row("task")
        if task and not r.screen.unsure("agent") and (agent := await self.agent_of(task)): r.screen.rows["agent"] = agent

    @staticmethod
    def message_for(r):
        """What they said, or what they said before if this is only a "yes" to a question about that."""
        return r.before if r.answers and whom.YES.fullmatch(r.text) and r.earlier and not r.earlier.changed else r.text

    async def find_by_number(self, r, number):
        rows = (await self.status_of(f"#{number}") or {}).get("rows") or []
        tasks = [row for row in rows if str(row.get("id")).startswith("task-")]
        if len(tasks) != 1: return
        r.has_task = await self.agent_of(tasks[0])
        if not r.has_task: r.which = r.which or (WHICH if tasks[0].get("assignee") else f"Nobody has task {number}. {WHICH}")

    async def agent_of(self, task):
        """The only agent that a task can be assigned to."""
        if not task.get("assignee"): return None
        place = [f"{word} {task[key]}" for word, key in (("in", "project"), ("on", "device")) if task.get(key)]
        rows = [row for row in (await self.status_of(" ".join([task["assignee"], *place])) or {}).get("rows") or [] if str(row.get("id")).startswith("agent-")]
        self.note("agent_of_task", found=len(rows))
        return rows[0] if len(rows) == 1 else None

    @staticmethod
    def by_task(r, call):
        """The message goes to that agent by its ID."""
        if call.name == "send_message" and r.has_task and letters(str(call.arguments.get("agent", ""))) == letters(r.has_task["name"]): call.arguments = {**call.arguments, "agent": r.has_task["id"]}
