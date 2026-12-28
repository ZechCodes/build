"""Plain rules about words that more than one part goes by: figures, filler, taking something back, and what Build calls a change."""
import re

UNITS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
TENS = {w: 10 * i for i, w in enumerate("twenty thirty forty fifty sixty seventy eighty ninety".split(), 2)}


def figures(text):
    """Number words as figures: "two hundred and twelve" becomes "212"."""
    words, out, i = text.split(), [], 0
    while i < len(words):
        total = part = 0
        j, last = i, None  # `last` says what may follow.
        while j < len(words):
            w = words[j]
            if w in UNITS and last in (None, "hundred", "and", "thousand") or w in UNITS and 0 < UNITS[w] < 10 and last == "tens": part += UNITS[w]; last = "unit"
            elif w in TENS and last in (None, "hundred", "and", "thousand"): part += TENS[w]; last = "tens"
            elif w == "hundred" and last == "unit" and part < 10: part *= 100; last = "hundred"
            elif w == "thousand" and last in ("unit", "tens", "hundred"): total += part * 1000; part = 0; last = "thousand"
            elif w == "and" and last in ("hundred", "thousand") and j + 1 < len(words) and (words[j + 1] in UNITS or words[j + 1] in TENS): last = "and"
            else: break
            j += 1
        if j > i and not (j == i + 1 and words[i] in ("one", "zero")): out.append(str(total + part)); i = j  # "the one in" stays as it is.
        else: out.append(words[i]); i += 1
    return " ".join(out)


def spelled(text):
    """The figures below a hundred as words, as they may be in a title: "tunnel 9" becomes "tunnel nine"."""
    units, tens = list(UNITS), list(TENS)
    def word(n): return units[n] if n < 20 else " ".join([tens[n // 10 - 2], *([units[n % 10]] if n % 10 else [])])
    return re.sub(r"\b[1-9]?\d\b", lambda found: word(int(found[0])), text)


ASKS = re.compile(r"^(what|which|who|where|when|why|how|is|are|does|do(?! not)|did|has|can|any|have (?:i|we|you|they|the|all|any\w*|those|these|there|my|our))\b", re.I)   # "Have Mira run the tests" is a request.


def tidy(text, names=()):
    """Figures, the capitals of known names that were heard exactly, a capital in front and an end mark. Nothing is guessed."""
    t = figures(text.strip())
    if not t: return t
    for n in sorted(names, key=len, reverse=True):
        p = r"\W+".join(map(re.escape, re.findall(r"[\w']+", n)))
        if p: t = re.sub(rf"\b{p}\b", lambda _: n, t, flags=re.I)
    t = t[0].upper() + t[1:]
    return t if t[-1] in ".?!" else t + ("?" if ASKS.match(t) and len(t.split()) < 15 else ".")


FILLER = re.compile(r"\b(um|uh|er|erm)\b,?\s*", re.I)
# Parakeet often hears "test 212" and "which tests are in review".
MISHEARD = re.compile(r"\btest(?:()(?= \d)|(s)(?= (?:are |is )?(?:in (?:review|progress|the backlog)|waiting|done)\b))", re.I)
# The user takes it back.
TAKEN_BACK = re.compile(r"(\bnever ?mind|\bforget (it|that|about (it|that))|\bscratch that|\bcancel (it|that)|\b(don't|do not) (send|do|file|open|create) (it|that)|\b(no|wait|actually)\W+(don't|do not)|\bno wait|\bactually no|\bhold on|^(okay |ok |please )?stop( it| that)?)( please| thanks| thank you)?\W*$", re.I)
# It said that it would look something up.
DOING = "opening|sending|telling|asking|creating|filing|adding|getting|finding|fetching|searching|approving|rejecting|answering|pulling up"
PROMISED = re.compile(rf"(?:^|[.!?] )(?:{DOING})\b|\b(?:let me|i'll|i will|i'm going to|checking|looking|one (?:moment|second|sec)|just a|hang on|hold on|on it|i(?:'m| am) (?:{DOING}))\b", re.I)
# A change is up to the user. Build doesn't tell voice whether a dialog is open, so voice can't know that.
UP_TO_USER = re.compile(r"\bapprov(?!ing)|\bconfirm|\bpermission|\bwait(?:ing)?\b", re.I)
# What Build's word for a change that was made means to the user.
DONE = {"queued": "The message was sent.", "delivered": "The message was sent.", "filed": "The task was filed.", "answered": "The answer was given."}
