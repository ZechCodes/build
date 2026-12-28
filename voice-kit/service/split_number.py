"""Task numbers that aren't heard as one number: "task two hundred and twelve" may come in as "task two and twelve", and "two twelve" as "twond twelve".
Some people also say it digit by digit: "task two one two". And "task" itself is often heard as "test".

If Build has a task with the whole number, that is the one they mean. Otherwise nothing is opened before they have said which.
"""
import asyncio, collections, re

import dory_words as D
from who_has import HOLDER, NO_TASK, TO

ONE, ANY = r"(?:[1-9]|one)", r"(?:\d|one|zero|oh|o)"
SURE = rf"{ONE}(?: {ANY}){{2,3}}|(?:[1-9]\d?|one) \d\d"                    # "2 one 2" and "20 20".
HALVES = r"[1-9] (?:and )?(?:[1-9]\d?|one)"
UNCLEAR = rf"{ONE} or {ANY}(?: {ANY})?|t[wou][a-z]*(?: and)? \d\d"         # "Five oh seven" is heard as "five or seven", and "two twelve" as "tune twelve".
EXACT = re.compile(rf"\b(?P<kind>task|number|review) #?(?P<number>(?P<sure>{SURE})|{HALVES})(?![\w-]| (?:and )?\d)", re.I)
MISHEARD = re.compile(rf"(?P<kind>tests?|tasks|tasked|tas|toss(?:ed)?) #?(?P<number>(?P<sure>{SURE}|\d+))(?![\w-]| (?:and |or )?\d)"
                      rf"|(?P<kind2>task|test|number|review) #?(?P<number2>{HALVES}|{UNCLEAR})(?![\w-]| (?:and )?\d)", re.I)
MEANS = {"one": 1, "zero": 0, "oh": 0, "o": 0, "or": 0}
FIRST_HALF = re.compile(r".*\b(?:task|number|review) #?(?:\d\d?|one)\W*", re.I)
WAIT = .04          # Seconds between two looks.
# Only the words about who has a task, or that ask to open it, are put right. "Run test 212" stays as it is.
ABOUT_IT = re.compile(rf"(?:{TO}|.*\b(?=who)){HOLDER}|{HOLDER}|{D.OPENS.pattern}(?:the )?", re.I)
FOR_ITS_AGENT = re.compile(TO + HOLDER, re.I)
Found = collections.namedtuple("Found", "said meant whole sure exact missing")   # `missing` is what to ask if there is no such task.


def digits(words): return [int(word) if word.isdigit() else MEANS.get(word, 2) for word in words.lower().split() if word != "and"]


def whole(parts): return parts[0] * 100 + parts[1] if len(parts) == 2 else int("".join(map(str, parts)))


def which_half(first, last): return "Which task number do you mean?" if first == last else f"Do you mean task {first} or task {last}?"


def heard_number(words):
    """The number they may mean, if the words have only one that isn't whole."""
    exact, found = True, list(EXACT.finditer(words))
    if not found: exact, found = False, [one for one in MISHEARD.finditer(words) if ABOUT_IT.fullmatch(words[:one.start()])]
    if len(found) != 1: return None
    said = found[0]
    kind, number = (said["kind"], said["number"]) if exact or said["kind"] else (said["kind2"], said["number2"])
    parts, sure = digits(number), bool(said["sure"])
    meant = whole(parts)
    kind = kind if kind.lower() in ("number", "review") else kind[0] + "ask"
    missing = NO_TASK.format(meant) if sure else which_half(parts[0], parts[-1])
    return Found(said[0], f"{kind} {'#' if '#' in said[0] else ''}{meant}", meant, sure, exact, missing)


class JoinsNumbers:
    async def join_number(self, r):
        """Puts the whole number in the request. Before anything is sent or changed the user is asked if it isn't sure, and a "yes" is then about that number."""
        await self.whole_number(r)
        number, sends = heard_number(r.text), self.wants_message(r)
        if not number or sends and not FOR_ITS_AGENT.fullmatch(r.text.partition(number.said)[0]): return  # The words of a message stay as they are.
        there = await self.is_task(number.whole)
        self.note("split_number", there=there)
        if there:
            if not number.sure and (sends or D.wants_change(r.text)): r.which = f"Do you mean task {number.whole}?"
            r.put_together = number.said, number.meant
            r.text = r.text.replace(number.said, number.meant)
            r.message["content"] = r.message["content"].replace(number.said, number.meant)
        elif number.exact and D.OPENS.match(r.text): r.which = number.missing

    async def whole_number(self, r):
        """ "Open task two" may be the beginning of "task two and twelve", so nothing is opened before it is sure that nothing follows."""
        if D.OPENS.match(r.text) and FIRST_HALF.fullmatch(r.text):
            while r.open and not (self.hearing.text == r.raw and self.hearing.sure()): await asyncio.sleep(WAIT)

    async def is_task(self, number):
        """False also when Build doesn't answer: then the user is asked."""
        answer = await self.status_of(f"#{number}")
        return bool(answer) and answer.get("error") in (None, "ambiguous")

    def which_number(self, r): return self.say_itself(r, r.which) if r.which else None
