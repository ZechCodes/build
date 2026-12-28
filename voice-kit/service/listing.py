"""Which list the user asked for: with a status or without one, and the first few or all of them.

Dory likes to add "working" to "What agents do I have?", and names eight of a long list even when they ask for all.
"""
import re

import whom
from dory_words import wants_change

STATUSES = {"working", "idle", "backlog", "in progress", "in review", "review", "done"}   # Those that Dory may add by itself.
A_STATUS = re.compile(r"\b(?:status\w*|busy|work(?:s|ing)?|runs?|running|active|inactive|idle|sleeping|free|available|doing|up to|going on|goes on|happening|(?:in )?progress|start(?:ed)?|"
                      r"reviews?|reviewed|ready|backlog|queued?|done|finish(?:ed)?|completed?|closed?|merged|open|blocked|wait(?:s|ing)?|stuck|left|remaining|to do|todo|pending|"
                      r"outstanding|unfinished|online|current|currently|needs?|attention|planned|next)\b", re.I)
WITH_STATUS = ("agent", "task")
ALL = re.compile(r"\b(?:all|every|everything|every ?one|everybody|(?:whole|full|complete|entire) (?:list|lot)|the (?:rest|others))\b", re.I)
NOT_ALL = re.compile(r"\b(?:all right|at all|(?:that's|that is|is that) all|(?:after|in|above) all|(?:on|across|in|from|over|through|at|for) (?:all|every)\b|"
                     r"all (?:day|night|week|the time|of a sudden)|every (?:day|night|week|month|hour|minute|time|now and then|so often))\b", re.I)
NO_LIST = re.compile(r"\W*(?:(?:and|so|okay|ok|but)\W+)*(?:how many|are|is|am|was|were|do|does|did|has|have|had)\b", re.I)   # A number or a yes will do.
THE_REST = re.compile(r"\b(?:rest|others?|more|remaining|next)\b", re.I)
OFFERS_ALL = re.compile(r"\b(?:all|every|the rest|the others|the (?:whole|full) list)\b[^.?!]*\?", re.I)


def names_kind(kind, words): return bool(re.search(rf"\b{re.escape(kind)}s?\b", words, re.I))


def leave_out(call, *keys): call.arguments = {key: value for key, value in call.arguments.items() if key not in keys}


def means_a_status(words): return bool(A_STATUS.search(words))


def wants_all(words):
    return bool(ALL.search(NOT_ALL.sub(" ", words))) and not NO_LIST.match(words) and not wants_change(words)


class Listing:
    """The part of a conversation that looks up the list that was asked for."""

    def as_asked(self, r, call):
        kind = call.arguments.get("kind") if call.name == "search" else None
        if kind in (None, "request"): return
        call.whole = self.wants_all_now(r) or kind == "agent" and bool(self.group(r))   # Whoever isn't in the list isn't told.
        if self.added_status(r, call): leave_out(call, "status", "offset")   # The offset was one in a shorter list.
        elif call.whole and names_kind(kind, r.text) and not THE_REST.search(r.text): leave_out(call, "offset")   # All of them: also those named before.

    def added_status(self, r, call):
        kind, status = call.arguments["kind"], call.arguments.get("status")
        return kind in WITH_STATUS and str(status).lower() in STATUSES and not self.meant_status(r, kind, status)

    def meant_status(self, r, kind, status):
        """They said one, said yes to one, or go on about a list that had one."""
        if means_a_status(self.who_for(r) if kind == "agent" else r.text) or r.answers and means_a_status(r.just_said): return True
        return not names_kind(kind, r.text) and (means_a_status(r.before) or self.last_list(r) == (kind, status))

    def last_list(self, r):
        lists = [call.arguments or {} for call in self.memory.calls if call.name == "search" and call.request is not r]
        return (lists[-1].get("kind"), lists[-1].get("status")) if lists else None

    @staticmethod
    def wants_all_now(r):
        return wants_all(r.text) or bool(r.answers and whom.YES.fullmatch(r.text) and OFFERS_ALL.search(r.just_said))
