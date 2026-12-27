"""A number that was heard in two halves: "task two hundred and twelve" may come in as "task two and twelve".
Some people also say it digit by digit: "task two one two".

If Build has a task with the whole number, that is the one they mean. Otherwise nothing is opened before they have said which.
"""
import collections, re

import dory_words as D

HALVES = re.compile(r"\b(task|number|review)(\s+#?)([1-9])\s+(?:and\s+)?([1-9]\d?|one)\b", re.I)
SPELLED = re.compile(r"\b(task|number|review)(\s+#?)([1-9]|one)\s+(\d|zero|oh|one)\s+(\d|zero|oh|one)\b", re.I)
DIGITS = {"zero": 0, "oh": 0, "one": 1}
ITS_AGENT = re.compile(r"\bagent (?:that's |who's )?(?:working )?(?:on|for|of|with) $", re.I)  # "Tell the agent on task two and twelve to stop".
Halves = collections.namedtuple("Halves", "said meant whole spelled missing")  # `missing` is what to ask if there is no such task.


def digit(word): return DIGITS[word.lower()] if word.lower() in DIGITS else int(word)


def halves(words):
    """The parts and the number they may be, if the words have it once."""
    spelled = list(SPELLED.finditer(words))
    found = spelled or list(HALVES.finditer(words))
    if len(found) != 1: return None
    kind, between, *parts = found[0].groups()
    first, *rest = map(digit, parts)
    whole = first * 100 + (rest[0] * 10 + rest[1] if spelled else rest[0])
    missing = f"I can't find task {whole}. Which task do you mean?" if spelled else f"Do you mean task {first} or task {rest[0]}?"
    return Halves(found[0][0], f"{kind}{between}{whole}", whole, bool(spelled), missing)


class JoinsNumbers:
    async def join_number(self, r):
        """Puts the whole number in the request. Before anything is sent or changed the user is asked, and a "yes" is then about that number."""
        pair, sends = halves(r.text), self.wants_message(r)
        if not pair or sends and not ITS_AGENT.search(r.text.partition(pair.said)[0]): return  # The words of a message stay as they are.
        there = await self.is_task(pair.whole)
        self.note("split_number", there=there)
        if there:
            if not pair.spelled and (sends or D.wants_change(r.text)): r.which = f"Do you mean task {pair.whole}?"
            r.text = r.text.replace(pair.said, pair.meant)
            r.message["content"] = r.message["content"].replace(pair.said, pair.meant)
        elif D.OPENS.match(r.text): r.which = pair.missing

    async def is_task(self, number):
        """False also when Build doesn't answer: then the user is asked."""
        answer = await self.status_of(f"#{number}")
        return bool(answer) and answer.get("error") in (None, "ambiguous")

    def which_number(self, r): return self.say_itself(r, r.which) if r.which else None
