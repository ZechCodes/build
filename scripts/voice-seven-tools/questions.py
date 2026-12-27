"""The questions that agents ask the user in Build, and whether the user's words answer one of them.

They are other people's words. Build takes an answer only for a question that voice was given, but voice is given all that are on screen,
so that no longer says that the user knows what they answer. Here it counts only if they name the question, or have just heard it.
"""
import re

from build_side import folded, letters

PLACES = {"first": 0, "second": 1, "third": 2, "fourth": 3, "fifth": 4, "last": -1, "one": 0, "two": 1, "three": 2, "four": 3, "five": 4}
ORDINAL = "first|second|third|fourth|fifth|last"
BY_PLACE = re.compile(rf"\b(?:the ({ORDINAL})(?: (?:one|option|choice|answer))?|(?:option|number|choice) (one|two|three|four|five|[1-5]))\b")
# What may stand around the option itself.
CHOOSING = r"(?:(?:um|uh|oh|okay|ok|well|then|please|yes|yeah|let's|lets|i'd|i would|i'll|i will|i|we'll|should|say|think|want|like|to|it|them|him|her|that|just|answer|reply|tell|with|go|going|use|do|take|pick|choose|for|by|is|the answer|my answer|and|so)\b\W*)*"
SPEAKS_OF_IT = re.compile(rf"\b(?:answer\w*|questions?|requests?|options?|choices?|choose|pick|reply|(?:{ORDINAL}) one)\b")
# "What about the second one?" and "The one about the logo", right after several questions were listed.
ASKS_FOR_ONE = r"(?:(?:tell me|more|read|show me|what about|how about|what's|what is|what does|start|first of all|one|ones|the|about|on|from|say|ask|asking|question|request|me|out)\b\W*)*"
YES_OR_NO = {"yes": re.compile(r"(?:(?:yes|yeah|yep|yup|sure|okay|ok|please|do|it|go ahead|of course|you may|it may|thanks|thank you)\b\W*)+"), "no": re.compile(r"(?:no|nope|nah)\b\W*(?:(?:thanks|thank you|please|don't|do not|it may not)\b\W*)*")}
AN_OPTION = re.compile(r"\b(?:option|choice)\b")
ITS = re.compile(r"\b(?:the|this|that|its|it's|their|his|her) (?:open |current )?(?:question|request)\b(?! (?:about|from|of) )")
TOPIC = re.compile(r"\b(?:question|request) (?:about|on) (.+?)(?=[,.:;!?]| (?:with|by|and|is|should)\b|$)")
# "Answer the question about the logo with green": what comes after the question is the answer.
ANSWERS_IT = re.compile(r"^(?:\W*(?:okay|ok|and|so|then|please|can you|could you)\b)*\W*(?:(?:answer|reply to|respond to) .*?\b(?:question|request)\b.*? (?:with|by saying)|(?:my|the) answer (?:to|for) .*?\b(?:question|request)\b.*? is)\b(.+)$")
OFFERS_TO_ANSWER = re.compile(r"\b(?:answer|reply|option|which|choose|pick|respond)\b", re.I)
SOMEONE = "an agent"
SMALL = set("a an and any are as at be by can do does for from has have how i in is it its of on or should that the their them there they this to was we what when which who will with would you your".split())


def short(words, most):
    """No longer than that, cut between two words."""
    return words if len(words) <= most else words[:most].rsplit(" ", 1)[0].rstrip(" ,.;:") + "…"


def telling(words): return {word for word in re.findall(r"[\w#]+", folded(words)) if word not in SMALL}


class Question:
    """One of them. `cut`: not all of it is known, so it can't be answered yet. `long`: Dory is only given its beginning."""
    SHOWN = 400   # Characters of it that Dory is given, and of each option.
    OPTION = 80

    def __init__(self, row):
        self.row = row
        self.id, self.text = row["id"], str(row.get("request", ""))
        by_task = row.get("number") and "about" not in row   # The older app gives a task's question the task's name.
        self.by = str(row.get("asked_by") or row.get("assignee" if by_task else "name") or SOMEONE)
        self.about = f"#{row['number']} {row.get('name', '')}" if by_task else str(row.get("about") or row.get("task") or "")
        self.options, self.choose = [str(option) for option in row.get("options") or []], row.get("choose", "one")
        self.cut = bool(row.get("request_cut"))
        self.long = len(self.text) > self.SHOWN or any(len(option) > self.OPTION for option in self.options)

    @property
    def names(self):
        """What it can be called by."""
        number = re.match(r"#\d+", self.about)
        return [*filter(None, (letters(self.by if self.by != SOMEONE else ""), letters(self.about), letters(re.sub(r"^#\d+\s*", "", self.about)))), *([number[0]] if number else [])]

    def is_called(self, name):
        """Dory may also call it by its own words."""
        number = name.strip().strip("#")
        return name == self.id or letters(name) in self.names or number.isdigit() and f"#{number}" in self.names or self.was_read(name)

    def is_named(self, words):
        number, topic = re.search(r"(?:#|\b(?:number|task) )(\d+)", folded(words)), TOPIC.search(folded(words))
        if topic and telling(topic[1]) and telling(topic[1]) <= telling(f"{self.text} {self.about}"): return True
        return any(len(name) > 3 and not name.startswith("#") and name in letters(words) for name in self.names) or bool(number) and f"#{number[1]}" in self.names

    def may_be_answered(self, said):
        """Is all of it known to Dory, or has it just been read out?"""
        return not self.cut and (not self.long or self.was_read(said))

    def aloud(self):
        """As it is read out, with the options that it doesn't name itself."""
        options = "" if telling(" ".join(self.options)) <= telling(f"{self.text} yes no") else f" The options are: {'; '.join(self.options)}."
        return f"{self.by[0].upper()}{self.by[1:]} asks: {self.text}{options} What should I answer?"

    def was_read(self, said):
        words = telling(self.text)
        return bool(words) and len(words & telling(said)) * 2 >= len(words)

    def was_asked_last(self, said):
        """Did voice ask nothing else after it?"""
        asked = re.findall(r"[^.?!]+\?", said)
        if not asked or OFFERS_TO_ANSWER.search(asked[-1]): return True
        last = telling(asked[-1])
        return len(last & telling(" ".join([self.text, *self.options]))) * 2 >= len(last)

    def chosen(self, words):
        """The option in "The second one" or "Answer the question about the logo with green"."""
        answer = ANSWERS_IT.search(folded(words))
        return self.option(answer[1] if answer else words)

    def option(self, words):
        """The option that the user's words are, as it is written; None if they say anything else."""
        said = folded(words).strip(" .!")
        if not self.options: return next((answer.capitalize() for answer, form in YES_OR_NO.items() if form.fullmatch(said)), None)
        at = place(said, CHOOSING)
        if at is not None: return self.options[at] if at < len(self.options) else None
        chosen = telling(re.sub(rf"^{CHOOSING}", "", said)) - {"please", "then"}
        named = [option for option in self.options if re.fullmatch(rf"{CHOOSING}{re.escape(folded(option).strip(' .!'))}\W*(?:please|then)?", said)
                 ] or [option for option in self.options if chosen and chosen <= telling(option)]
        return named[0] if len(named) == 1 else None


def place(said, before):
    """Which one "The second one" is, counted from 0; None if they say anything else. `before`: what may stand before it."""
    found = BY_PLACE.search(said)
    if not found or not re.fullmatch(rf"{before}{re.escape(found[0])}\W*(?:please|then|about|say|ask)?", said): return None
    at = PLACES.get(found[1] or found[2])
    return int(found[2]) - 1 if at is None else at


def picked(words, listed):
    """The question that the user means of several that voice has just told them of. That is not an answer yet."""
    said, before = folded(words).strip(" .!"), f"(?:{CHOOSING}{ASKS_FOR_ONE})"
    if len(listed) < 2: return None
    at = place(said, before)
    if at is not None: return listed[at] if at < len(listed) else None
    rest = telling(re.sub(r"'s\b", "", re.sub(rf"^{before}", "", said))) - {"one", "question", "request", "please", "then"}
    found = [one for one in listed if rest and rest <= telling(" ".join([one.text, one.about, one.by, *one.options]))]
    return found[0] if len(found) == 1 else None


class Questions:
    """Those that Build has told of in this conversation."""

    def __init__(self): self.known, self.shown = {}, []

    def learn(self, rows):
        """From what a tool found. What was read in full isn't replaced by a shortened one."""
        for row in rows:
            if not isinstance(row, dict) or not row.get("id") or not row.get("request"): continue
            before = self.known.get(row["id"])
            question = Question({**{key: value for key, value in (before.row if before else {}).items() if key != "request_cut"}, **row})
            if not before or before.cut or not question.cut: self.known[question.id] = question

    def show(self, questions):
        """Those that are on screen now."""
        self.shown = [self.known[one.id] if one.id in self.known and one.cut and not self.known[one.id].cut else one for one in questions]
        self.known |= {one.id: one for one in self.shown}
        return self.shown

    def is_cut(self, question): return question.cut and (question.id not in self.known or self.known[question.id].cut)

    def called(self, name):
        """The one that Dory means; None if Build has to say which it is."""
        found = [one for one in self.known.values() if one.is_called(name)]
        on_screen = [one for one in found if one in self.shown]
        return found[0] if len(found) == 1 else on_screen[0] if len(on_screen) == 1 else None

    def meant(self, words, said):
        """The question that the user's words are an answer to. `said`: what voice has just said, or nothing if that was a while ago."""
        speaks_of_it = SPEAKS_OF_IT.search(folded(words))
        named = [one for one in self.known.values() if one.is_named(words)] if speaks_of_it else []
        if named: return named[0] if len(named) == 1 else None
        read = [one for one in self.known.values() if one.was_read(said)]
        if read: return read[0] if len(read) == 1 and read[0].was_asked_last(said) else None
        return self.shown[0] if len(self.shown) == 1 and ITS.search(folded(words)) else None

    def may_be_meant(self, words, said):
        """The only one on screen, when "the first option" can be one of its options but they haven't heard it."""
        likely = len(self.shown) == 1 and "?" not in said and AN_OPTION.search(folded(words)) and self.shown[0].may_be_answered(said) and self.shown[0].option(words)
        return self.shown[0] if likely else None
