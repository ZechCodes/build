"""A number that was heard in two halves: "task two hundred and twelve" may come in as "task two and twelve".

If Build has a task with the whole number, that is the one they mean. Otherwise nothing is opened before they have said which.
"""
import collections, re

import dory_words as D

HALVES = re.compile(r"\b(task|number|review)(\s+#?)([1-9])\s+(?:and\s+)?([1-9]\d?|one)\b", re.I)
ITS_AGENT = re.compile(r"\bagent (?:that's |who's )?(?:working )?(?:on|for|of|with) $", re.I)  # "Tell the agent on task two and twelve to stop".
Halves = collections.namedtuple("Halves", "said meant whole first second")


def halves(words):
    """The two numbers and the one they may be, if the words have such a pair."""
    found = list(HALVES.finditer(words))
    if len(found) != 1: return None
    kind, between, first, second = found[0].groups()
    second = 1 if second.lower() == "one" else int(second)
    whole = int(first) * 100 + second
    return Halves(found[0][0], f"{kind}{between}{whole}", whole, int(first), second)


class JoinsNumbers:
    async def join_number(self, r):
        """Puts the whole number in the request. Before anything is sent or changed the user is asked, and a "yes" is then about that number."""
        pair, sends = halves(r.text), self.wants_message(r)
        if not pair or sends and not ITS_AGENT.search(r.text.partition(pair.said)[0]): return  # The words of a message stay as they are.
        there = await self.is_task(pair.whole)
        self.note("split_number", there=there)
        if there:
            if sends or D.wants_change(r.text): r.which = f"Do you mean task {pair.whole}?"
            r.text = r.text.replace(pair.said, pair.meant)
            r.message["content"] = r.message["content"].replace(pair.said, pair.meant)
        elif D.OPENS.match(r.text): r.which = f"Do you mean task {pair.first} or task {pair.second}?"

    async def is_task(self, number):
        """False also when Build doesn't answer: then the user is asked."""
        answer = await self.status_of(f"#{number}")
        return bool(answer) and answer.get("error") in (None, "ambiguous")

    def which_number(self, r): return self.say_itself(r, r.which) if r.which else None
