"""Words that more than one part goes by: figures, and what Build calls a change."""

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


# What Build's word for a change that was made means to the user.
DONE = {"queued": "The message was sent.", "delivered": "The message was sent.", "filed": "The task was filed.", "answered": "The answer was given."}
