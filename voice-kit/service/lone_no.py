"""A "don't" of which the rest may still come. What comes after it alone would be the opposite of what the user wants."""
import re

from cut_off import ANEW

AROUND = r"okay|ok|please|no|oh|um+|uh+|er+|erm|hmm*"
NO = r"don['’]?t|do not|never(?! mind)"
LONE = re.compile(rf"(?:(?:{AROUND})\W+)*(?:{NO})(?:\W+(?:{AROUND}|{NO}))*", re.I)
ENDS = re.compile(rf"(?P<no>{LONE.pattern})[.!?…,]* (?P<rest>.+)", re.I | re.S)
MARK = re.compile(rf"\b({NO})[.!?…,]+", re.I)
OTHERWISE = re.compile(r"(?:i|you|he|she|it|we|they|that|this)\b", re.I)   # "Don't. I'll do it."


def is_lone(words): return bool(LONE.fullmatch(words.strip(" .,!?…")))


def joined(words, names=()):
    """The recogniser ends a text when it has been quiet for a while, also in the middle of a sentence."""
    m = ENDS.fullmatch(words)
    if not m or is_lone(m["rest"]) or ANEW.match(re.sub(r"[^\w' ]", "", m["rest"].lower())) or OTHERWISE.match(m["rest"]): return words
    rest = m["rest"] if m["rest"].startswith(tuple(names)) else m["rest"][0].lower() + m["rest"][1:]
    return f"{MARK.sub(r'\1', m['no'])} {rest}"
