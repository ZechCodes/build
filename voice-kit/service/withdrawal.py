"""Taking back what waits for the user's approval.

Only their words do that: "never mind" at any time, and whatever they say over a reply. A noise, a mute and a stopped reply leave it on the
screen. The page then says once how it ended, because the user may have pressed the button at that very moment, and voice goes by that.
So of one request there is never more than one on the screen.

With a bridge that drops the calls itself (`line.keeps` is False) none of this happens.
"""
import asyncio, re

import status_told
from build_side import COUNTED, UNSURE

ENDED = {"send_instruction": ("Your message was already sent.", "I haven't sent your message."), "create_task": ("The task was already filed.", "I haven't filed the task."),
         "answer_request": ("Your answer was already given.", "I haven't given that answer."), "submit_verdict": ("Your verdict was already given.", "I haven't given the verdict."),
         "change_task_status": ("The tasks were already changed.", "I haven't changed any task.")}
TAKEN_OFF = {"error": "interrupted", "hint": "It was not done: it is off the screen, because the user spoke before they had approved it. They know that. Call it again only if they still want it."}
AS_WELL = re.compile(r"\b(also|as well|too)\b", re.I)
INSTEAD = re.compile(r"^((oh|okay|ok|well|sorry)\W+)*(no|nope|actually|instead|i mean|i meant|wait|sorry|make (it|that)|change (it|that))\b|\binstead\b", re.I)


def is_unsure(answer): return not answer or answer.get("error") == "dropped" or answer.get("status") == "unknown"


def how_it_ended(tool, answer):
    """What Dory is told of a change that Build answered so."""
    if tool == "change_task_status" and answer and any(answer.get(key) for key in COUNTED): return answer   # It says of each task how it ended.
    if is_unsure(answer):
        what, where = UNSURE[tool]
        return {"error": "not_known", "hint": f"It is not known whether {what}. Tell the user that you're not sure, and that {where} will show it. Do not try again unless they ask."}
    return TAKEN_OFF if answer.get("error") == "interrupted" else answer


def was_done(call): return bool(call.outcome) and "error" not in call.outcome


def in_a_sentence(call):
    """How it ended, for the user."""
    done, not_done = ENDED[call.sent_as]
    if call.sent_as == "change_task_status" and (told := status_told.each({}, call.outcome or {})): return told
    if was_done(call): return done
    if (call.outcome or {}).get("error", "not_known") != "not_known": return not_done
    what, where = UNSURE[call.sent_as]
    return f"I'm not sure whether {what}. {where[0].upper()}{where[1:]} will show it."


class TakesBack:
    """The part of a conversation that takes back what the user no longer wants."""

    def begin_taking_back(self): self.over = False   # Did the user talk over the reply just now?

    def on_screen(self): return [call for call in self.memory.calls if call.change and call.sent_at and not call.done and not call.withdrawn]

    def take_back_for(self, r, old):
        """What these words take back. More words of the same request take back the same."""
        before = old if old and old.open else None
        r.over = self.over or bool(self.left_off) or bool(before and before.over)
        r.withdrawn, self.over = list(before.withdrawn) if before else [], False
        if self.line.keeps and (r.back or r.over and not r.far): r.withdrawn += self.withdraw(self.on_screen())

    def withdraw(self, calls):
        for call in calls: self.start(self.line.withdraw(call))
        return calls

    async def ended(self, calls):
        """The page has said how each of them ended, or won't."""
        if working := [call.task for call in calls if not call.task.done()]: await asyncio.wait(working)
        for call in calls: self.note("withdrawn", tool=call.name, outcome=str((call.outcome or {}).get("error", "ok")))

    async def settle(self, r):
        """Dory reads how they ended before it reads the new request, and the user hears it."""
        if not r.withdrawn: return
        await self.ended(r.withdrawn)
        self.memory.remove(r.message)
        self.memory.news()
        self.memory.messages.append(r.message)
        if not r.back: self.tell_ended(r, r.withdrawn, self.changes_mind(r))

    def tell_ended(self, r, calls, only_done):
        """`only_done`: that something wasn't done is no news to someone who has just said what to do instead."""
        if text := self.all_ended([call for call in calls if not only_done or in_a_sentence(call) != ENDED[call.sent_as][1]]): self.say(r, text)

    def all_ended(self, calls): return " ".join(dict.fromkeys(map(in_a_sentence, calls)))

    def okay(self, r):
        """What voice says to "never mind" when it took something back; None if there was nothing to take back."""
        if not r.withdrawn: return None
        not_done = all(in_a_sentence(call) == ENDED[call.sent_as][1] for call in r.withdrawn)
        return ("Okay, " if not_done else "") + self.all_ended(r.withdrawn)

    @staticmethod
    def changes_mind(r): return bool(INSTEAD.search(r.text)) and not AS_WELL.search(r.text)

    async def replace(self, r, call):
        """The one before is taken off the screen if this one is for the same request. True if there was one."""
        if not self.line.keeps: return False
        same = lambda one: one.arguments == call.arguments or self.changes_mind(r) and not r.answers
        older = self.withdraw([one for one in self.on_screen() if one is not call and one.name == call.name and same(one)])
        for one in older: one.wanted = False   # Dory needn't say more about it.
        await self.ended(older)
        self.tell_ended(r, older, only_done=True)
        return bool(older)
