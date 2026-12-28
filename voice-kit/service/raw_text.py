"""What Dory writes that is for no one's ears: marks such as <tool_call>, a call in the form it was trained with, and results of calls that it
makes up while the real ones are still on their way.
"""
import re

# These stand around words or a call, which still count.
MARK = re.compile(r"<\|[^|>\n]*\|>|</?\s*(?:think|tool_?calls?|tool_?responses?)\b[^>\n]*>", re.I)
AT_END = re.compile(rf"(?:\s*(?:{MARK.pattern}))+\s*$", re.I)
# From here on it isn't for the user: to the end of a call that is written in tags, otherwise to the end of the line.
IN_TAGS = re.compile(r"</?\s*(?:function|parameter)\b", re.I)
ENDS = re.compile(r"</\s*function\s*>", re.I)
BEGINS = re.compile(IN_TAGS.pattern + r"""|\[\s*Results?\s+of\b|[{\[]\s*["'][^"'\n]*["']\s*[:,\]}]|\[\s*\{""", re.I)
IN_BRACKETS = re.compile(r"\[.*\]\W*|\{.*", re.S)   # A whole line like the notes that Dory is given.


def unmarked(text): return MARK.sub(" ", text)


def unmarked_at_end(call): return AT_END.sub("", call).rstrip()


def begins(text):
    """Where the first of it is; None if there is none."""
    found = BEGINS.search(text)
    return found and found.start()


def is_raw(line): return begins(line) == 0 or bool(IN_BRACKETS.fullmatch(line))


def waits(text):
    """Can't be told before the line has ended?"""
    return text[:1] in ("{", "[", "<")


def split(text):
    """The raw part that a text begins with, and what follows it; None while more of it may come."""
    end = ENDS.search(text) if IN_TAGS.match(text) else re.search(r"\n", text)
    return end and (text[:end.end()], text[end.end():])


def readable(text):
    """What is left of a text for the user; nothing if it is raw from the start."""
    lines = (unmarked(line).strip() for line in text.split("\n"))
    kept = (line if (at := begins(line)) is None else line[:at] for line in lines if not is_raw(line))
    return " ".join(" ".join(kept).split())
